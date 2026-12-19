/**
 * The MCP server for coding agents (Claude Code, Codex): POST /api/v1/mcp, JSON-RPC 2.0 over
 * Streamable HTTP (JSON responses, no SSE). Sign in with an API key (read + write) of the person the
 * agent works for: `Authorization: Bearer syn_…`.
 *
 *   claude mcp add --transport http sanchalan https://www.sanchalan.hrpai.in/api/v1/mcp --header "Authorization: Bearer syn_…"
 */
import { type Context, Hono } from 'hono';
import { ZodError, z } from 'zod';
import type { AppEnv } from '../env';
import { ApiError } from '../lib/errors';
import { scope } from '../middleware';
import * as ag from '../services/coding-agent';
import * as sd from '../services/sdlc';
import * as pd from '../services/project-docs';
import * as rd from '../services/release-dist';
import * as stores from '../services/stores';
import * as cs from '../services/code-submit';
import * as csearch from '../services/code-search';
import { aiAllowed, chatProvidersGrant } from '../services/system';
import { appOrigin } from '../services/mailer';
import { DIAGRAM_TYPES, type DiagramType, specGuide } from '@synapse/shared/diagrams';
import type { RecordCtx } from '../services/records';

const PROTOCOL = '2025-06-18';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = z.number().int().min(0).max(25).optional();

type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; run: (c: Context<AppEnv>, a: Record<string, any>) => Promise<unknown> };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });

/** The project this agent session is tied to: the key's project, or the repository's X-Sanchalan-Project. */
const pinRef = (c: Context<AppEnv>) => c.var.principal.apiKey?.projectId ?? (c.req.header('x-sanchalan-project')?.trim() || null);

function run<T>(c: Context<AppEnv>, fn: (ctx: RecordCtx) => Promise<T>, readOnly = false) {
  return c.var.db.tx(scope(c, readOnly), async (tx) => {
    const base: RecordCtx = { tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id };
    const keyProject = c.var.principal.apiKey?.projectId ?? null;
    const header = c.req.header('x-sanchalan-project')?.trim() || null;
    const agentProject = keyProject ? await ag.resolveAgentProject(base, keyProject) : header ? await ag.resolveAgentProject(base, header) : null;
    if (keyProject && header && (await ag.resolveAgentProject(base, header)).id !== keyProject) throw new ApiError(403, 'forbidden', `This key is for the project “${agentProject!.name}”, not “${header}”`);
    return fn({ ...base, agentProject } as ag.AgentCtx);
  });
}

const codeCtx = (c: Context<AppEnv>): cs.CodeCtx => ({ env: c.env, db: c.var.db, tenantId: c.var.tenant.id, userId: c.var.principal.user.id, requestId: c.var.requestId, meta: c.var.meta, builtinAi: aiAllowed(c.var.principal), builtinAiProviders: chatProvidersGrant(c.var.principal), sessionId: c.var.principal.sessionId, principal: c.var.principal });
const resolveProjectId = (c: Context<AppEnv>, projectArg: unknown) => run(c, (ctx) => ag.resolveAgentProject(ctx, String(projectArg ?? '') || pinRef(c) || '').then((p) => p.id), true);

const TOOLS: Tool[] = [
  {
    name: 'list_projects',
    description: 'Projects you can work on, with their linked repositories, where the project lives locally, build/test instructions, and how many items wait for the agent.',
    inputSchema: obj({}),
    run: (c) => run(c, (ctx) => ag.agentProjects(ctx), true),
  },
  {
    name: 'setup_project',
    description: 'How to get a project onto this machine: the repositories to clone (or to create when none is linked), the local folder, build/test instructions, the release command and the project rules (follow every rule). Call it once per session, and before working on a project you do not have locally.',
    inputSchema: obj({ project: str('Project id, work key (e.g. FLEET) or name') }, []),
    run: (c, a) => run(c, (ctx) => ag.projectSetup(ctx, String(a.project ?? '')), true),
  },
  {
    name: 'queue_board',
    description:
      'Queues the open items of a project\'s board (not done or cancelled) for the coding agent: every bug, task and story by default (the project\'s agent item types), or only some types, a priority or given keys (e.g. ["FLEET-12"]). Bugs first. Then call next_work in a loop to work them one by one.',
    inputSchema: obj(
      {
        project: str('Project id, key or name (leave out when this repository is linked to one project)'),
        workTypes: { type: 'array', items: { type: 'string', enum: ['story', 'task', 'bug', 'subtask', 'spike', 'improvement', 'epic', 'feature'] } },
        keys: { type: 'array', items: { type: 'string' }, description: 'Only these items, e.g. ["FLEET-12", "FLEET-15"]' },
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      [],
    ),
    run: (c, a) => run(c, (ctx) => ag.queueOpen(ctx, String(a.project ?? ''), ag.queueOpenSchema.parse({ workTypes: a.workTypes, keys: a.keys, priority: a.priority, limit: a.limit }))),
  },
  {
    name: 'next_work',
    description:
      'Claims work queued for the coding agent — requested changes first — with everything needed to implement it. One item ({job}) by default; with all: true, or when the project is set to "all at once" (setup.workMode = batch), every waiting item of one project ({jobs: [...]}) to implement together and then send for one review round. Waits up to waitSeconds (max 25) for work to arrive; returns {job: null} when there is none.',
    inputSchema: obj(
      {
        agent: str('Who is working, e.g. "claude-code@my-laptop"'),
        project: str('Only this project (id, key or name)'),
        all: { type: 'boolean', description: 'Take every waiting item at once (then request_review for each and wait with review_status_all)' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: 25 },
      },
      ['agent'],
    ),
    run: async (c, a) => {
      const until = Date.now() + (wait.parse(a.waitSeconds) ?? 0) * 1000;
      const project = a.project ? String(a.project) : null;
      for (;;) {
        // batch when asked, or when the project works that way
        const batch = a.all === true || (await run(c, async (ctx) => (await ag.agentProjects(ctx)).some((p) => p.workMode === 'batch' && (!project || p.project.id === project || p.project.key?.toLowerCase() === project.toLowerCase()))));
        if (batch) {
          const b = await run(c, (ctx) => ag.claimBatch(ctx, String(a.agent ?? 'agent'), project));
          if (b.jobs.length || Date.now() >= until) return b.jobs.length ? b : { job: null, jobs: [] };
        } else {
          const job = await run(c, (ctx) => ag.claimNext(ctx, String(a.agent ?? 'agent'), project));
          if (job || Date.now() >= until) return { job };
        }
        await sleep(3000);
      }
    },
  },
  {
    name: 'review_status_all',
    description: 'The verdicts on every open item (after a batch): awaiting_review, approved (commit, push and complete it), changes_requested (redo it: the note says what). Waits up to waitSeconds (max 25) while any is still awaiting review.',
    inputSchema: obj({ project: str('Only this project (id, key or name)'), waitSeconds: { type: 'integer', minimum: 0, maximum: 25 } }, []),
    run: async (c, a) => {
      const until = Date.now() + (wait.parse(a.waitSeconds) ?? 0) * 1000;
      for (;;) {
        const s = await run(c, (ctx) => ag.reviewStatusAll(ctx, a.project ? String(a.project) : null));
        if (!s.awaiting || Date.now() >= until) return s;
        await sleep(3000);
      }
    },
  },
  {
    name: 'get_work_item',
    description: 'A work item by key (e.g. FLEET-12): description, acceptance criteria, parent / epic, children, comments, links and test cases.',
    inputSchema: obj({ key: str('Item key, e.g. FLEET-12') }, ['key']),
    run: (c, a) => run(c, async (ctx) => (await ag.itemByKey(ctx, String(a.key))).item, true),
  },
  {
    name: 'report_progress',
    description: 'Tells the people on the project what you are doing (shown on the item and the job): working, testing, tests_passed, tests_failed or a note. Also keeps the job yours (call at least every 30 minutes).',
    inputSchema: obj(
      { jobId: str('From next_work'), stage: { type: 'string', enum: ['working', 'testing', 'tests_passed', 'tests_failed', 'note'] }, message: str('What happened, in a sentence or two (test output summary for tests_*)'), branch: str('The branch you work on') },
      ['jobId', 'stage', 'message'],
    ),
    run: (c, a) => run(c, (ctx) => ag.reportProgress(ctx, ag.progressSchema.parse(a))),
  },
  {
    name: 'request_review',
    description: 'Asks a person to verify the work before anything is committed or pushed: what you changed, the branch, the test results and how to check it.',
    inputSchema: obj(
      {
        jobId: str('From next_work'),
        summary: str('What was implemented and why, for the reviewer (markdown)'),
        branch: str('The branch with the work (not yet pushed is fine)'),
        testReport: str('Tests run and their results'),
        howToVerify: str('Steps for the person to verify it'),
        changedFiles: { type: 'array', items: { type: 'string' } },
      },
      ['jobId', 'summary', 'branch'],
    ),
    run: (c, a) => run(c, (ctx) => ag.requestReview(ctx, ag.reviewRequestSchema.parse(a))),
  },
  {
    name: 'review_status',
    description: 'The person’s verdict: awaiting_review, approved (now commit, push and complete) or changes_requested (the note says what to change). Waits up to waitSeconds (max 25) for a verdict.',
    inputSchema: obj({ jobId: str('From next_work'), waitSeconds: { type: 'integer', minimum: 0, maximum: 25 } }, ['jobId']),
    run: async (c, a) => {
      const until = Date.now() + (wait.parse(a.waitSeconds) ?? 0) * 1000;
      for (;;) {
        const s = await run(c, (ctx) => ag.reviewStatus(ctx, String(a.jobId)));
        if (s.status !== 'awaiting_review' || Date.now() >= until) return s;
        await sleep(3000);
      }
    },
  },
  {
    name: 'complete',
    description: 'After approval: record that the work was committed, pushed (with the pull request URL) or released. "released" closes the item.',
    inputSchema: obj(
      { jobId: str('From next_work'), stage: { type: 'string', enum: ['committed', 'pushed', 'released'] }, message: str('Anything the people should know'), commitSha: str('The commit'), prUrl: str('Pull request URL'), branch: str('Branch') },
      ['jobId', 'stage'],
    ),
    run: (c, a) => run(c, (ctx) => ag.complete(ctx, ag.completeSchema.parse(a))),
  },
  {
    name: 'fail',
    description: 'Gives the job up with the reason (blocked, unclear, cannot build): the item gets a comment and a person decides.',
    inputSchema: obj({ jobId: str('From next_work'), message: str('Why') }, ['jobId', 'message']),
    run: (c, a) => run(c, (ctx) => ag.fail(ctx, String(a.jobId), String(a.message ?? '').slice(0, 8000))),
  },
  {
    name: 'add_comment',
    description: 'Comments on a work item (questions for the team, notes). Mention people with @Full Name.',
    inputSchema: obj({ key: str('Item key, e.g. FLEET-12'), body: str('The comment (markdown)') }, ['key', 'body']),
    run: (c, a) => run(c, (ctx) => ag.agentComment(ctx, String(a.key), String(a.body ?? '').slice(0, 20000))),
  },
  {
    name: 'submit_changes',
    description:
      'Submit your changes to SanchalanOS for review INSTEAD of pushing to GitHub. Send the changed files (full new text content, or deleted: true) and the work item key. SanchalanOS stores them with an audit trail, AI-reviews them against the item, and a reviewer approves before SanchalanOS itself pushes/merges to GitHub. Returns the submission id and the AI verdict + any gaps to fix; then poll submission_status.',
    inputSchema: obj(
      {
        project: str('Project id, key or name (leave out when this repository is linked to one project)'),
        itemKey: str('The work item key this implements, e.g. FLEET-12'),
        title: str('Short title of the change'),
        message: str('What changed and how to verify it'),
        baseRef: str('Base branch (defaults to the repo default branch)'),
        branch: str('Proposed branch name (optional)'),
        files: { type: 'array', description: 'The changed files', items: { type: 'object', properties: { path: str('Repository-relative path'), content: str('Full new file contents (omit when deleting)'), deleted: { type: 'boolean', description: 'true to delete this path' } }, required: ['path'] } },
      },
      ['title', 'files'],
    ),
    run: async (c, a) => {
      const pid = await resolveProjectId(c, a.project);
      return cs.submitChanges(codeCtx(c), pid, cs.submitSchema.parse({ itemKey: a.itemKey, title: a.title, message: a.message, baseRef: a.baseRef, branch: a.branch, files: a.files }));
    },
  },
  {
    name: 'submission_status',
    description: 'The review verdict on a submission from submit_changes: in_review (awaiting a reviewer), changes_requested (aiReview/reviewNote say what to fix — resubmit with submit_changes), applied (pushed; prUrl), rejected. Waits up to waitSeconds (max 25) while it is still in_review.',
    inputSchema: obj({ project: str('Project id, key or name'), submissionId: str('The id returned by submit_changes'), waitSeconds: wait }, ['submissionId']),
    run: async (c, a) => {
      const pid = await resolveProjectId(c, a.project);
      const until = Date.now() + Math.min(25, Number(a.waitSeconds ?? 0)) * 1000;
      for (;;) {
        const s = await cs.submissionStatus(codeCtx(c), pid, String(a.submissionId));
        if (s.status !== 'in_review' || Date.now() >= until) return s;
        await sleep(2000);
      }
    },
  },
  {
    name: 'search_code',
    description: 'Semantic search over the project repository\'s source code. Returns the most relevant file passages (path + snippet) for a natural-language query, e.g. "where are webhooks verified". Index the repo first if results are empty (reindexRepo).',
    inputSchema: obj({ project: str('Project id, key or name'), query: str('What to look for, in plain language'), topK: { type: 'number', description: 'Max results (default 12)' } }, ['query']),
    run: async (c, a) => {
      const pid = await resolveProjectId(c, a.project);
      await cs.assertRepoView(codeCtx(c), pid);
      return { results: await csearch.searchCode(codeCtx(c), pid, String(a.query), codeCtx(c), Math.min(25, Number(a.topK ?? 12) || 12)) };
    },
  },
  {
    name: 'reindexRepo',
    description: 'Index (or refresh) the project repository so search_code can find code by meaning. Run once per repo, and again after large changes.',
    inputSchema: obj({ project: str('Project id, key or name') }, []),
    run: async (c, a) => {
      const pid = await resolveProjectId(c, a.project);
      await cs.assertRepoView(codeCtx(c), pid);
      return csearch.indexRepoCode(codeCtx(c), pid);
    },
  },
  {
    name: 'create_work_item',
    description: 'Files a new story, task, bug, sub-task, spike or improvement (e.g. a bug found while working). It is not sent back to the agent automatically.',
    inputSchema: obj(
      { project: str('Project id, key or name (leave out when this repository is linked to one project)'), type: { type: 'string', enum: ['story', 'task', 'bug', 'subtask', 'spike', 'improvement'] }, title: str('Title'), description: str('Description'), parentKey: str('Parent item key, for a sub-task') },
      ['type', 'title'],
    ),
    run: (c, a) => run(c, (ctx) => ag.agentCreateItem(ctx, ag.newItemSchema.parse(a))),
  },
  {
    name: 'project_documents',
    description: 'The project\'s documents: clientDocuments (what the client shared — BRD, requirement notes, screenshots of their current system, sample data and formats, process documents; read with read_document) and documents (BRD, SRS, HLD, LLD, API spec, test plan, runbook … and diagrams made by the AI delivery agents or people, approved ones first). Read the relevant ones before implementing.',
    inputSchema: obj({ project: str('Project id, key or name (leave out when this repository is linked to one project)') }, []),
    run: (c, a) =>
      run(
        c,
        async (ctx) => {
          const pid = (await ag.projectSetup(ctx, String(a.project ?? ''))).project.id;
          return { clientDocuments: await pd.docsList(ctx, pid), documents: await sd.projectDocs(ctx, pid) };
        },
        true,
      ),
  },
  {
    name: 'read_document',
    description: 'A document (markdown) or diagram (Mermaid and its spec) by id, from project_documents.',
    inputSchema: obj({ id: str('Document or diagram id') }, ['id']),
    run: (c, a) =>
      run(
        c,
        async (ctx) => {
          // a document the client shared, or one the team / the AI wrote
          const cd = /^[0-9a-f-]{36}$/i.test(String(a.id)) ? await pd.docForAgent(ctx, String(a.id)) : null;
          if (cd) {
            ag.assertAgentProject(ctx, cd.projectId);
            return cd;
          }
          const d = await sd.readDoc(ctx, String(a.id));
          const at = await ctx.tx.one<{ project_id: string }>(`select project_id from sdlc_artifacts where tenant_id = $1 and id = $2`, [ctx.tenantId, d.id]);
          if (at) ag.assertAgentProject(ctx, at.project_id);
          return d;
        },
        true,
      ),
  },
  {
    name: 'diagram_format',
    description: 'The JSON format for a diagram of one kind, to use with render_diagram / save_diagram. Kinds: flowchart, architecture, data_flow, block, network, deployment, c4_context, c4_container, use_case, mindmap, org_chart, swimlane, state, class, er, sequence, user_journey, and Mermaid-only gantt, timeline, pie, quadrant, gitgraph, sankey, requirement, kanban, mermaid.',
    inputSchema: obj({ type: str('Diagram kind, e.g. er, sequence, architecture') }, ['type']),
    run: async (_c, a) => ({ format: specGuide((DIAGRAM_TYPES as readonly string[]).includes(String(a.type)) ? (String(a.type) as DiagramType) : 'architecture') }),
  },
  {
    name: 'render_diagram',
    description: 'Turns a diagram spec (see diagram_format) into Mermaid source and a draw.io (.drawio) file with laid-out, editable shapes. Write the results into the repository (docs/diagrams/*.mmd, *.drawio) when useful.',
    inputSchema: obj({ spec: { type: 'object', description: 'The diagram spec' } }, ['spec']),
    run: async (_c, a) => sd.renderDiagram(a.spec),
  },
  {
    name: 'save_diagram',
    description: 'Saves a diagram to the project\'s documents (e.g. the architecture you implemented), from a spec or Mermaid source. People see it under AI delivery, with PNG / JPG / SVG / draw.io downloads.',
    inputSchema: obj({ project: str('Project id, key or name (leave out when this repository is linked to one project)'), title: str('Title'), spec: { type: 'object', description: 'Diagram spec (see diagram_format)' }, mermaid: str('Or: Mermaid source') }, ['title']),
    run: (c, a) =>
      run(c, async (ctx) => sd.createArtifact(ctx, { kind: 'diagram', projectId: (await ag.projectSetup(ctx, String(a.project ?? ''))).project.id, title: String(a.title).slice(0, 200), subtype: 'custom', spec: a.spec, mermaid: a.mermaid ? String(a.mermaid) : null })),
  },
  {
    name: 'release_channels',
    description: 'The Google Drive release channels for this project: their channelId, version, status, whether they are ready (account + recipient set), and whether the build carries client data. Use before a release to find the channelId to publish.',
    inputSchema: obj({}),
    run: (c) => run(c, (ctx) => rd.agentReleaseChannels(ctx as ag.AgentCtx)),
  },
  {
    name: 'release_upload_url',
    description: 'Start uploading a built installer to the channel’s Google Drive account/folder. Returns an uploadUrl — PUT the installer bytes straight to it (any size; it goes direct to Google), then read the file id from Google’s response and call release_publish. Use this from the build machine after compiling.',
    inputSchema: obj({ channelId: str('From release_channels'), fileName: str('The installer file name, e.g. CPFSlipsApp-1.1.0-setup.exe'), contentType: str('Optional MIME type (default application/octet-stream)') }, ['channelId', 'fileName']),
    run: (c, a) => run(c, (ctx) => rd.agentUploadUrl(ctx as ag.AgentCtx, c.env, String(a.channelId), String(a.fileName), a.contentType ? String(a.contentType) : undefined)),
  },
  {
    name: 'store_submit',
    description: 'Record that a build was uploaded to an app store (Google Play / App Store) and submitted, so SanchalanOS tracks the release. Call this from CI after Fastlane uploads the AAB/IPA. channelId is the release channel; status is uploaded | in_review | approved | rejected | live | halted.',
    inputSchema: obj({ channelId: str('The release channel id'), track: str('internal | closed | open | production (Play), or testflight | appstore'), version: str('versionName, e.g. 1.2.0'), versionCode: str('Android versionCode / iOS build number'), status: str('uploaded | in_review | approved | rejected | live | halted') }, ['channelId', 'track']),
    run: (c, a) =>
      run(c, (ctx) => {
        const pin = (ctx as ag.AgentCtx).agentProject;
        if (!pin) throw new Error('This key is not tied to a project');
        return stores.recordSubmission(ctx, pin.id, stores.submitSchema.parse({ channelId: a.channelId, track: a.track, version: a.version ?? null, versionCode: a.versionCode ?? null, status: a.status ?? 'in_review' }));
      }),
  },
  {
    name: 'release_publish',
    description: 'Share a build that is now in Drive (from release_upload_url) with the channel’s recipient — restricted to them, or public only for a data-free build — and send them the link on WhatsApp. Finishes the release.',
    inputSchema: obj({ channelId: str('From release_channels'), driveFileId: str('The Drive file id returned after the upload') }, ['channelId', 'driveFileId']),
    run: (c, a) => run(c, (ctx) => rd.agentPublish(ctx as ag.AgentCtx, c.env, appOrigin(c.env, c.req.url), String(a.channelId), String(a.driveFileId))),
  },
  {
    name: 'save_document',
    description: 'Saves a markdown document to the project\'s documents (design notes, ADRs, API docs, release notes). Mermaid in ```mermaid blocks is drawn.',
    inputSchema: obj({ project: str('Project id, key or name (leave out when this repository is linked to one project)'), title: str('Title'), markdown: str('The document'), type: str('Kind: hld, lld, api_spec, adr, release_notes, runbook, user_manual, custom') }, ['title', 'markdown']),
    run: (c, a) =>
      run(c, async (ctx) => sd.createArtifact(ctx, { kind: 'document', projectId: (await ag.projectSetup(ctx, String(a.project ?? ''))).project.id, title: String(a.title).slice(0, 200), subtype: String(a.type ?? 'custom'), body: String(a.markdown ?? '').slice(0, 400000) })),
  },
];

type RpcReq = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, any> };

async function handle(c: Context<AppEnv>, m: RpcReq) {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id ?? null, result });
  const error = (code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message, ...(data ? { data } : {}) } });
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'sanchalanos', title: 'SanchalanOS', version: '1.0.0' },
        instructions:
          'SanchalanOS work items for coding agents. When this repository is linked to a project (its key or X-Sanchalan-Project), every tool works on that project only. Loop: next_work → (setup_project if the folder is missing) → implement on a branch, run tests, report_progress → request_review → review_status until approved → commit, push, complete(pushed) → run the release command if any → complete(released). All at once (next_work with all: true, or a project set to batch): next_work returns jobs[] → implement them all → request_review for each → review_status_all until none awaits → commit/push/complete the approved ones, redo the changes_requested ones. Never commit or push before approval. Call setup_project once per session and follow its rules (the project\'s rules) and the project documents (project_documents / read_document) in everything you build.',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const t = TOOLS.find((x) => x.name === m.params?.name);
      if (!t) return error(-32602, `Unknown tool ${String(m.params?.name)}`);
      try {
        const args = { ...((m.params?.arguments ?? {}) as Record<string, any>) };
        // a repository tied to a project: its tools work on that project without naming it
        const pin = pinRef(c);
        if (pin && (args.project === undefined || args.project === null || args.project === '') && 'project' in ((t.inputSchema.properties as object) ?? {})) args.project = pin;
        const out = await t.run(c, args);
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out && typeof out === 'object' && !Array.isArray(out) ? out : { result: out } });
      } catch (e) {
        const msg = e instanceof ZodError ? `Invalid arguments: ${e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` : e instanceof ApiError ? e.message : `Failed: ${(e as Error).message}`;
        if (!(e instanceof ApiError) && !(e instanceof ZodError)) console.error(JSON.stringify({ level: 'error', msg: 'mcp tool failed', tool: t.name, error: (e as Error).message }));
        return reply({ content: [{ type: 'text', text: msg }], isError: true });
      }
    }
    default:
      if (m.method?.startsWith('notifications/')) return null;
      return error(-32601, `Method not found: ${m.method}`);
  }
}

export const mcpRoutes = new Hono<AppEnv>()
  .get('/mcp', (c) => c.json({ error: { code: 'method_not_allowed', message: 'This MCP server answers POST requests (JSON responses, no event stream)' } }, 405))
  .post('/mcp', async (c) => {
    const body = (await c.req.json().catch(() => null)) as RpcReq | RpcReq[] | null;
    if (!body) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    const list = Array.isArray(body) ? body : [body];
    const out = (await Promise.all(list.map((m) => handle(c, m)))).filter((x) => x !== null);
    if (!out.length) return c.body(null, 202);
    return c.json(Array.isArray(body) ? out : out[0]);
  });

/* ───────────────────────── the people's side: settings, queue, review ───────────────────────── */

const uuid = z.string().uuid();
export const agentRoutes = new Hono<AppEnv>()
  .get('/projects/:id/agent', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    return c.json(await run(c, async (ctx) => ({ settings: await ag.getSettings(ctx, pid), jobs: await ag.listJobs(ctx, pid) }), true));
  })
  .put('/projects/:id/agent/settings', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    const b = ag.settingsSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => ag.saveSettings(ctx, pid, b)));
  })
  .post('/projects/:id/agent/queue', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    const b = z.object({ taskId: uuid, note: z.string().max(2000).nullish() }).parse(await c.req.json());
    return c.json(await run(c, (ctx) => ag.queueItem(ctx, pid, b.taskId, b.note)));
  })
  .get('/projects/:id/agent/keys', async (c) => c.json({ items: await run(c, (ctx) => ag.projectKeys(ctx, uuid.parse(c.req.param('id'))), true) }))
  .post('/projects/:id/agent/keys', async (c) => {
    if (c.var.principal.apiKey) throw new ApiError(403, 'forbidden', 'Make repository keys signed in, not with another key');
    const b = z.object({ name: z.string().trim().min(1).max(80) }).parse(await c.req.json());
    return c.json(await run(c, (ctx) => ag.createProjectKey(ctx, uuid.parse(c.req.param('id')), c.var.tenant.slug, b.name)), 201);
  })
  .delete('/projects/:id/agent/keys/:kid', async (c) => c.json(await run(c, (ctx) => ag.revokeProjectKey(ctx, uuid.parse(c.req.param('id')), uuid.parse(c.req.param('kid'))))))
  .post('/projects/:id/agent/queue-open', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    const b = ag.queueOpenSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await run(c, (ctx) => ag.queueOpen(ctx, pid, b)));
  })
  .get('/agent/jobs/:id', async (c) => c.json(await run(c, (ctx) => ag.jobDetail(ctx, uuid.parse(c.req.param('id'))), true)))
  .post('/projects/:id/agent/approve-all', async (c) => {
    const b = z.object({ note: z.string().max(8000).nullish() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await run(c, (ctx) => ag.approveAll(ctx, uuid.parse(c.req.param('id')), b.note)));
  })
  .post('/agent/jobs/:id/review', async (c) => {
    const b = ag.reviewSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => ag.review(ctx, uuid.parse(c.req.param('id')), b)));
  });
