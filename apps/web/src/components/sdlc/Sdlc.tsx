/**
 * AI delivery: a goal is planned into steps done by specialist agents (business analyst, architect,
 * UX, security, QA, DevOps, writer, project manager, developer); people review what matters. The
 * results — documents, diagrams, backlog, test cases, code — land in the project.
 */
import { poll, autoRefreshOn } from '../../lib/autorefresh';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { hasAdmin } from '@synapse/shared';
import { del, get, patch, post, put } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { progress } from '../../lib/progress';
import { assistSignal, useSuggest } from '../../lib/assist';
import { relative } from '../../lib/format';

const REVIEW_MODE_LABEL: Record<string, string> = { key: 'Key steps', each: 'Every step', none: 'Only before changing the project' };
import { Guide } from '../admin/ConnectionKeys';
import { Empty, Modal, Spinner, useToast } from '../ui';
import { ArtifactModal, ArtifactPanel, DiagramView } from './Viewers';
import { drawioFromSvg, fileName, rasterize, renderMermaid, saveBlob, saveText, standaloneSvg } from '../../lib/diagrams';
import { printPdf, toDocx } from '../../lib/docexport';
import { strToU8, zipSync } from 'fflate';

type Json = Record<string, any>;
type Catalogue = { agents: Json[]; agentGroups: string[]; docTypes: Json[]; diagramTypes: Json[]; templates: Json[]; testLevels: Json[]; reviewModes: Json[] };

const RUN_STATUS: Record<string, [string, string]> = {
  planning: ['planning…', 'info'],
  awaiting_plan: ['plan ready — check it', 'warn'],
  running: ['working…', 'info'],
  awaiting_input: ['needs your input', 'warn'],
  awaiting_review: ['needs your review', 'warn'],
  paused: ['paused — your call', 'warn'],
  done: ['done', 'good'],
  failed: ['failed', 'bad'],
  cancelled: ['cancelled', ''],
};
const STEP_STATUS: Record<string, [string, string]> = {
  pending: ['to do', ''],
  running: ['working…', 'info'],
  awaiting_input: ['your input', 'warn'],
  awaiting_review: ['review', 'warn'],
  approved: ['approved', 'good'],
  skipped: ['skipped', ''],
  failed: ['failed', 'bad'],
};
const KIND_LABEL: Record<string, string> = { document: 'Document', diagram: 'Diagram', backlog: 'Backlog', test_cases: 'Test cases', review: 'Review gate', code: 'Code' };
const KIND_ICON: Record<string, string> = { document: '📄', diagram: '🔀', backlog: '🗂️', test_cases: '✅', review: '🔎', code: '💻', provision: '☁️' };

const useCatalogue = () => useQuery({ queryKey: ['sdlc-catalogue'], queryFn: () => get<Catalogue>('/api/v1/sdlc/catalogue'), staleTime: Infinity });
const useProjects = () => useQuery({ queryKey: ['projects', 'all-list'], queryFn: () => get<Json[]>('/api/v1/projects?status=active') });

function useAct() {
  const toast = useToast();
  const qc = useQueryClient();
  return async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | null> => {
    try {
      const r = await fn();
      if (ok) toast(ok);
      qc.invalidateQueries({ queryKey: ['sdlc-run'] });
      qc.invalidateQueries({ queryKey: ['sdlc-runs'] });
      qc.invalidateQueries({ queryKey: ['sdlc-artifacts'] });
      return r;
    } catch (e) {
      toast((e as Error).message, true);
      return null;
    }
  };
}

type Section = 'runs' | 'library' | 'studio' | 'agents';

export function SdlcPage() {
  return (
    <div>
      <div className="page-head">
        <div>
          <h1>AI delivery</h1>
          <p>Specialist agents write the documents and diagrams, build the backlog and tests, and hand stories to the coding agent — you review what matters.</p>
        </div>
      </div>
      <SdlcPanel />
    </div>
  );
}

/** The whole thing, for every project (page) or one (project tab). */
export function SdlcPanel({ projectId }: { projectId?: string }) {
  const [params, setParams] = useSearchParams();
  const runId = params.get('run');
  const [section, setSection] = useState<Section>('runs');
  const setRun = (id: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (id) n.set('run', id);
        else n.delete('run');
        return n;
      },
      { preventScrollReset: true },
    );
  if (runId && /^[0-9a-f-]{36}$/i.test(runId)) return <RunView id={runId} onBack={() => setRun(null)} />;
  return (
    <div className={projectId ? '' : 'panel'}>
      <div className="tabs" role="tablist">
        {(
          [
            ['runs', 'Runs'],
            ['library', 'Documents & diagrams'],
            ['studio', 'Diagram studio'],
            ['agents', 'Agents & formats'],
          ] as [Section, string][]
        ).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={section === k} onClick={() => setSection(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className={projectId ? '' : 'panel-body'} style={{ paddingTop: 14 }}>
        {section === 'runs' && <RunList projectId={projectId} onOpen={setRun} />}
        {section === 'library' && <Library projectId={projectId} onOpenRun={setRun} />}
        {section === 'studio' && <Studio projectId={projectId} />}
        {section === 'agents' && <AgentsInfo />}
      </div>
    </div>
  );
}

/* ───────────────────────── runs ───────────────────────── */

function RunList({ projectId, onOpen }: { projectId?: string; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ['sdlc-runs', projectId ?? null],
    queryFn: () => get<{ items: Json[] }>(`/api/v1/sdlc/runs${projectId ? `?projectId=${projectId}` : ''}`),
    refetchInterval: (q) => (autoRefreshOn() ? (((q.state.data?.items ?? []).some((r) => r.status === 'running' || r.status === 'planning') ? 5000 : false)) : false),
  });
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <p className="small muted" style={{ margin: 0 }}>
          Describe what you want built; the agents plan it, write it and wait for you on the steps that matter.
        </p>
        <button type="button" className="btn primary" onClick={() => setOpen(true)}>
          New run
        </button>
      </div>
      {isLoading ? (
        <Spinner />
      ) : !data?.items.length ? (
        <Empty title="No runs yet" action={<button type="button" className="btn primary" onClick={() => setOpen(true)}>Start one</button>}>
          For example: “Fleet tracking for our transport clients — drivers start trips on a phone, managers see vehicles live, monthly GST invoices per client.”
        </Empty>
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Run</th>
              {!projectId && <th>Project</th>}
              <th>Progress</th>
              <th>Status</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((r) => {
              const [label, tone] = RUN_STATUS[r.status] ?? [r.status, ''];
              return (
                <tr key={r.id} className="clickable" onClick={() => onOpen(r.id)}>
                  <td>
                    <b>{r.title}</b>
                    <div className="small muted">{r.artifacts} documents & diagrams</div>
                  </td>
                  {!projectId && <td>{r.project ?? <span className="muted">—</span>}</td>}
                  <td style={{ minWidth: 120 }}>
                    <div className="sd-bar">
                      <span style={{ width: `${r.steps ? (100 * r.done) / r.steps : 0}%` }} />
                    </div>
                    <span className="small muted">
                      {r.done} of {r.steps} steps
                    </span>
                  </td>
                  <td>
                    <span className={`chip ${tone}`}>{label}</span>
                  </td>
                  <td className="small muted">
                    {relative(r.created_at)}
                    {r.created_by_name ? ` · ${r.created_by_name}` : ''}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {open && <NewRun projectId={projectId} onClose={() => setOpen(false)} onCreated={onOpen} />}
    </div>
  );
}

function NewRun({ projectId, onClose, onCreated }: { projectId?: string; onClose: () => void; onCreated: (id: string) => void }) {
  const cat = useCatalogue();
  const projects = useProjects();
  const act = useAct();
  const [goal, setGoal] = useState('');
  const [project, setProject] = useState(projectId ?? '');
  const [template, setTemplate] = useState('ai');
  const [mode, setMode] = useState<'each' | 'key' | 'none'>('key');
  const [busy, setBusy] = useState(false);
  const tpl = cat.data?.templates.find((t) => t.key === template);
  const needsProject = !!tpl?.steps.some((s: Json) => ['backlog', 'test_cases', 'code'].includes(s.kind));
  // learned "usual approval setting" for this person
  const modeSug = useSuggest('sdlc_run', 'fields').data?.fields?.find((s) => s.field === 'review_mode' && REVIEW_MODE_LABEL[s.value]);
  const go = async () => {
    setBusy(true);
    const r = await act(() => post<{ id: string }>('/api/v1/sdlc/runs', { goal, projectId: project || null, template, reviewMode: mode }));
    setBusy(false);
    if (r) {
      assistSignal({ kind: 'accept', object: 'sdlc_run', field: 'review_mode', value: mode });
      onClose();
      onCreated(r.id);
    }
  };
  return (
    <Modal
      title="New AI delivery run"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || goal.trim().length < 5 || (needsProject && !project)} onClick={go}>
            {busy ? 'Starting…' : template === 'ai' ? 'Plan it' : 'Show the plan'}
          </button>
        </>
      }
    >
      <div className="modal-body stack">
        <label className="field">
          <span>What should be built or documented?</span>
          <textarea rows={6} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="The business problem, who uses it, must-haves, constraints (budget, dates, integrations: Tally, GST portal, Razorpay, WhatsApp…)" autoFocus />
        </label>
        {!projectId && (
          <label className="field">
            <span>Project</span>
            <select value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">No project (documents and diagrams only)</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>Plan</span>
          <select value={template} onChange={(e) => setTemplate(e.target.value)}>
            <option value="ai">Let the AI plan it for this goal</option>
            {(cat.data?.templates ?? []).map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
          {tpl && <small className="muted">{tpl.description} {tpl.steps.length} steps — you can change them before starting.</small>}
          {needsProject && !project && <small style={{ color: 'var(--bad)' }}>This plan creates backlog items, test cases and code: choose a project.</small>}
        </label>
        <div className="field">
          <span>When should the agents stop for you?</span>
          <div className="seg">
            {(
              [
                ['key', 'Key steps'],
                ['each', 'Every step'],
                ['none', 'Only before changing the project'],
              ] as const
            ).map(([k, l]) => (
              <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)}>
                {l}
              </button>
            ))}
          </div>
          {modeSug && modeSug.value !== mode && (
            <button type="button" className="assist-chip" style={{ marginTop: 6 }} title={`You usually pick this (${Math.round(modeSug.confidence * 100)}% of the time)`} onClick={() => setMode(modeSug.value as 'each' | 'key' | 'none')}>
              ✨ You usually pick “{REVIEW_MODE_LABEL[modeSug.value]}”
            </button>
          )}
          <small className="muted">Creating backlog items and test cases, and sending stories to the coding agent, always waits for your approval.</small>
        </div>
      </div>
    </Modal>
  );
}

/** The banner shown when a run is paused: Continue (accept the current version), or tick specific
 *  sent-back documents to rework while accepting the rest, or Stop. */
function PausedBanner({ id, run, steps, canAct }: { id: string; run: Json; steps: Json[]; canAct: boolean }) {
  const act = useAct();
  const flagged = steps.filter((s) => s.status === 'pending' && s.feedback && ['document', 'diagram'].includes(s.kind));
  const [redo, setRedo] = useState<Set<string>>(() => new Set());
  const toggle = (sid: string) =>
    setRedo((p) => {
      const n = new Set(p);
      if (n.has(sid)) n.delete(sid);
      else n.add(sid);
      return n;
    });
  return (
    <div className="notice" style={{ borderColor: 'var(--warn, var(--accent))' }}>
      <div className="pre-wrap">{run.error || 'This run is paused — it would keep looping on reviews. Continue to accept the current version and carry on, or stop.'}</div>
      {flagged.length > 0 && (
        <div className="stack" style={{ gap: 4, marginTop: 10 }}>
          <span className="small muted">The reviewer sent these back. Tick any you'd rather have reworked — the rest are accepted as they are:</span>
          {flagged.map((s) => (
            <label key={s.id} className="row" style={{ gap: 8, alignItems: 'baseline' }}>
              <input type="checkbox" checked={redo.has(s.id)} disabled={!canAct} onChange={() => toggle(s.id)} />
              <span>{s.title}</span>
              {s.feedback ? <span className="small muted">— {String(s.feedback).slice(0, 140)}</span> : null}
            </label>
          ))}
        </div>
      )}
      {canAct && (
        <div className="row" style={{ gap: 6, marginTop: 10 }}>
          <button
            type="button"
            className="btn primary"
            onClick={() => act(() => post(`/api/v1/sdlc/runs/${id}/resume`, { action: 'continue', redo: [...redo] }), redo.size ? `Reworking ${redo.size}, accepting the rest` : 'Continuing with the current version')}
          >
            {redo.size ? `Rework ${redo.size}, accept the rest` : 'Continue with the current version'}
          </button>
          <button type="button" className="btn ghost" onClick={() => confirm('Stop this run? Finished documents stay.') && act(() => post(`/api/v1/sdlc/runs/${id}/resume`, { action: 'stop' }), 'Stopped')}>
            Stop
          </button>
        </div>
      )}
    </div>
  );
}

function RunView({ id, onBack }: { id: string; onBack: () => void }) {
  const { me } = useAuth();
  const isProjAdmin = !!me && hasAdmin(me.permissions, 'projects');
  const act = useAct();
  const { data, isLoading } = useQuery({
    queryKey: ['sdlc-run', id],
    queryFn: () => get<Json>(`/api/v1/sdlc/runs/${id}`),
    refetchInterval: (q) => (autoRefreshOn() ? ((['planning', 'running'].includes(q.state.data?.run?.status) ? 3000 : false)) : false),
  });
  const [sel, setSel] = useState<string | null>(null);
  const [editPlan, setEditPlan] = useState(false);
  const [manage, setManage] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const steps: Json[] = data?.steps ?? [];
  const pending = steps.filter((s) => s.status === 'pending');

  // show AI-delivery progress in the global bar while the run is working (step N of M)
  const runTask = useRef<ReturnType<typeof progress.task> | null>(null);
  const runStatus: string | undefined = data?.run?.status;
  const stepSig = steps.map((s) => s.status).join(',');
  useEffect(() => {
    const working = runStatus === 'running' || runStatus === 'planning';
    if (!working) {
      runTask.current?.end();
      runTask.current = null;
      return;
    }
    const total = steps.length || 1;
    const doneN = steps.filter((s) => ['approved', 'skipped'].includes(s.status)).length;
    const current = steps.find((s) => s.status === 'running') ?? steps.find((s) => s.status === 'pending');
    const lbl = `AI delivery — ${current?.title ?? 'working'} (${Math.min(doneN + 1, total)} of ${total})`;
    if (!runTask.current) runTask.current = progress.task(lbl, total);
    runTask.current.update(doneN, lbl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runStatus, stepSig]);
  useEffect(
    () => () => {
      runTask.current?.end();
      runTask.current = null;
    },
    [],
  );
  const togglePick = (sid: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(sid)) n.delete(sid);
      else n.add(sid);
      return n;
    });
  const bulk = (action: 'auto' | 'review' | 'remove') =>
    act(async () => {
      await post(`/api/v1/sdlc/runs/${id}/steps/bulk`, { action, stepIds: [...picked] });
      setPicked(new Set());
      return true;
    }, action === 'auto' ? 'These steps will complete without your approval' : action === 'review' ? 'These steps will wait for your review' : 'Removed from the plan');
  // follow the work: the step waiting for review, else the running one, else the last done
  const auto = steps.find((s) => s.status === 'awaiting_input') ?? steps.find((s) => s.status === 'awaiting_review') ?? steps.find((s) => s.status === 'running' || s.status === 'failed') ?? [...steps].reverse().find((s) => s.status === 'approved') ?? steps[0];
  const current = steps.find((s) => s.id === sel) ?? auto;
  if (isLoading || !data) return <Spinner />;
  const run = data.run;
  const [label, tone] = RUN_STATUS[run.status] ?? [run.status, ''];
  const planning = run.status === 'awaiting_plan' || editPlan;
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <button type="button" className="link-btn small" onClick={onBack}>
            ← All runs
          </button>
          <h2 style={{ margin: '4px 0' }}>{run.title}</h2>
          <div className="row small" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span className={`chip ${tone}`}>{label}</span>
            {run.project && <Link to={`/projects/${run.project_id}`}>{run.project}</Link>}
            {data.canAct && !['done', 'cancelled'].includes(run.status) ? (
              <label className="row small" style={{ gap: 4 }}>
                <span className="muted">Stops for you:</span>
                <select value={run.review_mode} onChange={(e) => act(() => patch(`/api/v1/sdlc/runs/${id}/review-mode`, { reviewMode: e.target.value }), 'Approval setting updated')} style={{ width: 'auto' }} aria-label="How often to stop for review">
                  <option value="each">Every step</option>
                  <option value="key">Key steps only</option>
                  <option value="none">Auto-approve all (except backlog &amp; code)</option>
                </select>
              </label>
            ) : (
              <span className="muted">stops for you: {run.review_mode === 'each' ? 'every step' : run.review_mode === 'key' ? 'key steps' : 'auto-approve all but backlog & code'}</span>
            )}
          </div>
        </div>
        {data.canAct && (
          <div className="row" style={{ gap: 6 }}>
            {run.status === 'failed' && (
              <button type="button" className="btn primary" onClick={() => act(() => post(`/api/v1/sdlc/runs/${id}/start`), 'Trying again')}>
                Try again
              </button>
            )}
            {['awaiting_review', 'done', 'failed'].includes(run.status) && !editPlan && (
              <button type="button" className="btn" onClick={() => setEditPlan(true)}>
                Add / change steps
              </button>
            )}
            {!['done', 'cancelled'].includes(run.status) && (
              <button type="button" className="btn ghost" onClick={() => confirm('Stop this run? Finished documents stay.') && act(() => post(`/api/v1/sdlc/runs/${id}/cancel`), 'Stopped')}>
                Stop
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              onClick={async () => {
                if (!confirm('Delete this run with its documents and diagrams? Backlog items and test cases it created stay.')) return;
                if (await act(() => del(`/api/v1/sdlc/runs/${id}`), 'Deleted')) onBack();
              }}
            >
              Delete
            </button>
          </div>
        )}
      </div>
      <details className="sd-goal">
        <summary>Goal</summary>
        <div className="pre-wrap small">{run.goal}</div>
      </details>
      {run.error && run.status === 'failed' && <div className="notice" style={{ borderColor: 'var(--bad)' }}>{run.error}</div>}
      {(run.status === 'paused' || (run.status === 'cancelled' && /^(Auto-stopped|Paused):/.test(run.error ?? ''))) && <PausedBanner id={id} run={run} steps={steps} canAct={!!data.canAct} />}
      {(data.artifacts as Json[]).length > 0 && ['running', 'awaiting_review', 'awaiting_input', 'paused', 'done', 'failed'].includes(run.status) && <Deliverables run={run} artifacts={data.artifacts as Json[]} steps={steps} live={run.status !== 'done'} />}
      {run.status === 'planning' && (
        <div className="panel panel-body row" style={{ gap: 10 }}>
          <Spinner /> The delivery lead is planning the steps…
        </div>
      )}
      {planning && data.canAct ? (
        <PlanEditor run={run} steps={steps} onDone={() => setEditPlan(false)} />
      ) : (
        steps.length > 0 && (
          <>
            {['planning', 'running', 'awaiting_review', 'awaiting_input', 'paused', 'done', 'failed'].includes(run.status) && <PipelineFlow steps={steps} status={run.status} current={current?.id} />}
            {run.project_id && <LivePreview run={run} steps={steps} canAct={!!data.canAct} />}
            {run.project_id && isProjAdmin && <AiCoderPanel projectId={run.project_id} canAct={!!data.canAct} />}
            {run.project_id && ['running', 'awaiting_review', 'awaiting_input', 'paused', 'done', 'planning'].includes(run.status) && <CloudTarget run={run} canAct={!!data.canAct} />}
            {run.project_id && isProjAdmin && <DeployPanel projectId={run.project_id} canAct={!!data.canAct} />}
          <div className="sd-run">
            <div className="sd-steps-wrap">
              {data.canAct && pending.length > 0 && (
                <div className="sd-manage">
                  <button type="button" className={`btn sm ${manage ? '' : 'ghost'}`} onClick={() => { setManage((m) => !m); setPicked(new Set()); }}>
                    {manage ? 'Done' : 'Select steps'}
                  </button>
                  {manage && (
                    <>
                      <button type="button" className="link-btn small" onClick={() => setPicked(new Set(pending.map((s) => s.id)))}>All to-do</button>
                      <button type="button" className="link-btn small" onClick={() => setPicked(new Set())}>Clear</button>
                      <span className="muted small">{picked.size} selected</span>
                      <button type="button" className="btn sm" disabled={!picked.size} onClick={() => bulk('auto')} title="Complete these without waiting for your approval">Auto-approve</button>
                      <button type="button" className="btn sm" disabled={!picked.size} onClick={() => bulk('review')}>Need my review</button>
                      <button type="button" className="btn sm danger" disabled={!picked.size} onClick={() => confirm(`Remove ${picked.size} step(s) from the plan?`) && bulk('remove')}>Remove</button>
                    </>
                  )}
                </div>
              )}
              <ol className="sd-steps">
                {steps.map((s) => {
                  const [sl, st] = STEP_STATUS[s.status] ?? [s.status, ''];
                  const canPick = manage && s.status === 'pending';
                  const autoBadge = s.status === 'pending' && !s.needs_review && !['backlog', 'test_cases', 'code'].includes(s.kind);
                  return (
                    <li key={s.id} className={current?.id === s.id ? 'active' : ''}>
                      <button type="button" onClick={() => (canPick ? togglePick(s.id) : setSel(s.id))}>
                        {canPick ? <input type="checkbox" checked={picked.has(s.id)} readOnly aria-label={`Select ${s.title}`} /> : <span className={`sd-dot ${s.status}`} aria-hidden />}
                        <span className="sd-step-text">
                          <b>{s.title}</b>
                          <span className="small muted">
                            {agentLabel(s.agent)} · {KIND_LABEL[s.kind]}
                            {autoBadge ? ' · auto-approve' : ''}
                          </span>
                        </span>
                        <span className={`chip ${st}`}>{sl}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
            <div className="sd-detail">{current && <StepDetail key={`${current.id}-${current.status}-${current.attempts}`} step={current} data={data} />}</div>
          </div>
          </>
        )
      )}
    </div>
  );
}

const AGENT_ICON: Record<string, string> = {
  ba: '📊', po: '📋', architect: '🏛️', ux: '🎨', security: '🛡️', qa: '🧪', devops: '⚙️', writer: '📝', pm: '📅',
  developer: '💻', data_engineer: '🗄️', evaluator: '🔍', validator: '✔️', code_reviewer: '🔬', code_quality: '📐', system_tester: '🧩',
};
const STATUS_LABEL: Record<string, string> = {
  pending: 'Queued', running: 'Working now', awaiting_review: 'Needs your review', awaiting_input: 'Needs your input',
  approved: 'Approved', skipped: 'Skipped', failed: 'Failed', paused: 'Paused',
};
const stepVerb = (s: Json): string =>
  s.kind === 'diagram' ? 'drawing the diagram' : s.kind === 'document' ? `writing the ${String(KIND_LABEL[s.kind] ?? 'document').toLowerCase()}`
  : s.kind === 'backlog' ? 'building the backlog' : s.kind === 'test_cases' ? 'writing the test cases'
  : s.kind === 'review' ? 'reviewing the work' : s.kind === 'code' ? 'writing the code' : 'working on it';
const stepDoing = (s: Json): string =>
  s.status === 'running' ? `Working on this now — ${stepVerb(s)}.`
  : s.status === 'approved' ? 'Done and approved.'
  : s.status === 'awaiting_review' ? 'Finished — waiting for your review.'
  : s.status === 'awaiting_input' ? 'Paused — waiting for your answers.'
  : s.status === 'failed' ? 'Hit a problem — you can reassign or retry it.'
  : s.status === 'skipped' ? 'Skipped.' : 'Queued — will start when earlier steps finish.';

function PipelineFlow({ steps, status, current }: { steps: Json[]; status: string; current?: string }) {
  const done = steps.filter((s) => ['approved', 'skipped'].includes(s.status)).length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const live = status === 'running' || status === 'planning';
  const activeStep = steps.find((s) => s.id === current || s.status === 'running') ?? null;
  const [hoverId, setHoverId] = useState<string | null>(null);
  const shown = steps.find((s) => s.id === hoverId) ?? activeStep ?? null;
  return (
    <div className={`sd-space ${live ? 'live' : ''}`} aria-label={`Delivery pipeline: ${done} of ${steps.length} steps complete`}>
      <div className="sd-space-head">
        <span className="sd-flow-title">{live ? 'Delivery in motion' : status === 'done' ? 'Delivered' : 'Delivery pipeline'}</span>
        <span className="sd-space-bar"><i style={{ width: `${pct}%` }} /></span>
        <span className="muted small">{done}/{steps.length}</span>
      </div>
      <div className="sd-scene">
        <div className="sd-floor" aria-hidden />
        <div className="sd-rail">
          {steps.map((s, i) => {
            const prevDone = i > 0 && ['approved', 'skipped'].includes(steps[i - 1]!.status);
            const isCur = s.id === current || s.status === 'running';
            return (
              <div key={s.id} className="sd-cell" style={{ ['--d' as string]: `${i * 60}ms` }}>
                {i > 0 && <span className={`sd-wire ${prevDone ? 'done' : ''} ${isCur ? 'active' : ''}`} aria-hidden />}
                <button
                  type="button"
                  className={`sd-pod ${s.status} ${isCur ? 'cur' : ''} ${hoverId === s.id ? 'hov' : ''}`}
                  title={`${s.title} — ${agentLabel(s.agent)} · ${KIND_LABEL[s.kind] ?? s.kind}`}
                  onMouseEnter={() => setHoverId(s.id)}
                  onFocus={() => setHoverId(s.id)}
                  onMouseLeave={() => setHoverId((h) => (h === s.id ? null : h))}
                  onBlur={() => setHoverId((h) => (h === s.id ? null : h))}
                  aria-label={`${s.title} — ${agentLabel(s.agent)}, ${KIND_LABEL[s.kind] ?? s.kind}, ${STATUS_LABEL[s.status] ?? s.status}`}
                >
                  <span className="sd-pod-ico" aria-hidden>{s.status === 'approved' ? '✓' : s.status === 'failed' ? '!' : AGENT_ICON[s.agent] ?? KIND_ICON[s.kind] ?? '•'}</span>
                  {isCur && <span className="sd-pod-halo" aria-hidden />}
                </button>
                <span className="sd-pod-cap">{agentLabel(s.agent).split(' ')[0]}</span>
              </div>
            );
          })}
        </div>
      </div>
      {shown && (
        <div className="sd-inspect" role="status" aria-live="polite">
          <span className="sd-inspect-ico" aria-hidden>{AGENT_ICON[shown.agent] ?? KIND_ICON[shown.kind] ?? '•'}</span>
          <div className="sd-inspect-body">
            <div className="sd-inspect-top">
              <b>{shown.title}</b>
              <span className={`sd-chip ${shown.status}`}>{STATUS_LABEL[shown.status] ?? shown.status}</span>
            </div>
            <div className="small muted">{agentLabel(shown.agent)} · {KIND_LABEL[shown.kind] ?? shown.kind}</div>
            <div className="sd-inspect-doing">{stepDoing(shown)}</div>
            {shown.instructions ? <div className="sd-inspect-focus">{String(shown.instructions).slice(0, 260)}</div> : null}
          </div>
          <span className="small muted sd-inspect-hint">Hover a step to inspect it</span>
        </div>
      )}
    </div>
  );
}

/** Build & publish: choose the pipeline, scaffold CI, and trigger web preview / store / local builds. */
function DeployPanel({ projectId, canAct }: { projectId: string; canAct: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const settings = useQuery({ queryKey: ['deploy', projectId], queryFn: () => get<{ pipeline: string; previewUrl: string | null; pagesProject: string | null }>(`/api/v1/projects/${projectId}/deploy/settings`) });
  const status = useQuery({ queryKey: ['deploy-status', projectId], queryFn: () => get<{ status: string | null; conclusion?: string | null; url?: string }>(`/api/v1/projects/${projectId}/deploy/status`), refetchInterval: poll(20000), enabled: canAct });
  const [pipeline, setPipeline] = useState('github_actions');
  const [pages, setPages] = useState('');
  useEffect(() => { if (settings.data) { setPipeline(settings.data.pipeline); setPages(settings.data.pagesProject ?? ''); } }, [settings.data]);
  const save = async () => { setBusy(true); try { await put(`/api/v1/projects/${projectId}/deploy/settings`, { pipeline, pagesProject: pages.trim() || null }); toast('Saved'); qc.invalidateQueries({ queryKey: ['deploy', projectId] }); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };
  const ci = async () => { setBusy(true); try { const r = await post<{ prUrl: string | null; files: string[] }>(`/api/v1/projects/${projectId}/deploy/ci`, {}); toast(r.prUrl ? 'CI files committed — review the PR' : 'CI files committed'); if (r.prUrl) window.open(r.prUrl, '_blank', 'noopener'); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };
  const deploy = async (target: string) => { setBusy(true); try { const r = await post<{ link?: string }>(`/api/v1/projects/${projectId}/deploy/run`, { target }); toast('Build started'); if (r.link) window.open(r.link, '_blank', 'noopener'); qc.invalidateQueries({ queryKey: ['deploy', projectId] }); qc.invalidateQueries({ queryKey: ['deploy-status', projectId] }); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } };
  const st = status.data;
  return (
    <div className="panel sd-deploy">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ margin: 0 }}>Build &amp; publish</h3>
        {st?.status && <span className={`sd-chip ${st.conclusion === 'success' ? 'approved' : st.conclusion === 'failure' ? 'failed' : 'running'}`}>{st.status === 'completed' ? (st.conclusion ?? 'done') : st.status}{st.url ? '' : ''}</span>}
      </div>
      {canAct ? (
        <>
          <div className="sd-deploy-row">
            <label className="small muted">Pipeline</label>
            <select value={pipeline} onChange={(e) => setPipeline(e.target.value)} disabled={busy}>
              <option value="github_actions">GitHub Actions + fastlane</option>
              <option value="codemagic">Codemagic</option>
            </select>
            <input value={pages} onChange={(e) => setPages(e.target.value)} placeholder="Cloudflare Pages project (for web preview)" style={{ flex: 1, minWidth: 160 }} disabled={busy} />
            <button type="button" className="btn sm" disabled={busy} onClick={save}>Save</button>
            <button type="button" className="btn sm" disabled={busy} onClick={ci} title="Commit the CI workflow files to the repo (opens a PR)">Set up CI</button>
          </div>
          <div className="sd-deploy-row">
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => deploy('web_preview')}>▶ Web preview</button>
            <button type="button" className="btn sm" disabled={busy} onClick={() => deploy('android')}>Deploy → Google Play</button>
            <button type="button" className="btn sm" disabled={busy} onClick={() => deploy('ios')}>Deploy → App Store</button>
            <button type="button" className="btn sm" disabled={busy} onClick={() => deploy('local')} title="Build an APK you can install on your device">Build for local device</button>
          </div>
          {settings.data?.previewUrl && <p className="small">Web preview: <a href={settings.data.previewUrl} target="_blank" rel="noreferrer">{settings.data.previewUrl} →</a></p>}
          <p className="small muted">Run “Set up CI” once and merge its PR, then add the repo secrets it lists. Store review (Apple/Google) still happens on their side.</p>
        </>
      ) : <p className="small muted">A project manager can configure builds and deploys.</p>}
    </div>
  );
}

/** A compact line diff (LCS) for the code review. */
function lineDiff(oldS: string, newS: string): { t: 'ctx' | 'add' | 'del'; s: string }[] {
  const a = (oldS ?? '').split('\n');
  const b = (newS ?? '').split('\n');
  const n = a.length, m = b.length;
  if (n * m > 400000) return b.map((s) => ({ t: 'add' as const, s })); // too big to diff — show new
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { t: 'ctx' | 'add' | 'del'; s: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ t: 'ctx', s: a[i]! }); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { out.push({ t: 'del', s: a[i]! }); i++; }
    else { out.push({ t: 'add', s: b[j]! }); j++; }
  }
  while (i < n) out.push({ t: 'del', s: a[i++]! });
  while (j < m) out.push({ t: 'add', s: b[j++]! });
  return out.slice(0, 600);
}

const CODER_STATUS: Record<string, string> = { proposed: 'Proposed', committing: 'Committing…', committed: 'Committed', failed: 'Failed', discarded: 'Discarded', proposing: 'Working…' };

/** The in-server AI coder: describe a change, review the diffs, approve to commit & open a PR. */
function AiCoderPanel({ projectId, canAct }: { projectId: string; canAct: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const list = useQuery({ queryKey: ['ai-coder', projectId], queryFn: () => get<Json[]>(`/api/v1/projects/${projectId}/ai-coder/sessions`) });
  const detail = useQuery({ queryKey: ['ai-coder-session', openId], queryFn: () => get<{ session: Json; changes: Json[] }>(`/api/v1/ai-coder/sessions/${openId}`), enabled: !!openId });
  const propose = async () => {
    if (!prompt.trim()) return;
    setBusy(true);
    try {
      const r = await post<{ session: Json; changes: Json[] }>(`/api/v1/projects/${projectId}/ai-coder/sessions`, { prompt: prompt.trim() });
      setPrompt('');
      setOpenId(r.session.id);
      qc.invalidateQueries({ queryKey: ['ai-coder', projectId] });
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const act = async (id: string, what: 'commit' | 'discard') => {
    setBusy(true);
    try {
      await post(`/api/v1/ai-coder/sessions/${id}/${what}`, {});
      toast(what === 'commit' ? 'Committed — pull request opened' : 'Discarded');
      qc.invalidateQueries({ queryKey: ['ai-coder', projectId] });
      qc.invalidateQueries({ queryKey: ['ai-coder-session', id] });
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const sess = detail.data?.session;
  const changes = detail.data?.changes ?? [];
  return (
    <div className="panel sd-coder">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 style={{ margin: 0 }}>AI coder</h3>
        <span className="small muted">Edits the linked repo, you review the diff, then it commits & opens a PR</span>
      </div>
      {canAct ? (
        <div className="sd-coder-ask">
          <textarea rows={2} value={prompt} placeholder="Describe the change — e.g. “add a dark theme toggle on the home screen”" onChange={(e) => setPrompt(e.target.value)} disabled={busy} />
          <button type="button" className="btn primary sm" disabled={busy || !prompt.trim()} onClick={propose}>{busy ? 'Working…' : 'Propose changes'}</button>
        </div>
      ) : <p className="small muted">A project manager can run the AI coder.</p>}
      {(list.data ?? []).length > 0 && (
        <div className="sd-coder-list">
          {(list.data ?? []).map((x) => (
            <button type="button" key={x.id} className={`sd-coder-item ${openId === x.id ? 'on' : ''}`} onClick={() => setOpenId(openId === x.id ? null : x.id)}>
              <span className={`sd-chip ${x.status === 'committed' ? 'approved' : x.status === 'failed' ? 'failed' : x.status === 'proposed' ? 'running' : ''}`}>{CODER_STATUS[x.status] ?? x.status}</span>
              <span className="sd-coder-prompt">{String(x.prompt)}</span>
              <span className="small muted">{x.files} file{x.files === 1 ? '' : 's'}</span>
            </button>
          ))}
        </div>
      )}
      {openId && detail.isLoading && <Spinner />}
      {openId && sess && (
        <div className="sd-coder-detail">
          {sess.summary && <p className="small">{String(sess.summary)}</p>}
          {sess.note && <p className="notice small">{String(sess.note)}</p>}
          {changes.map((c) => (
            <div key={c.id} className="sd-diff">
              <div className="sd-diff-head"><span className={`sd-chip ${c.action === 'add' ? 'approved' : c.action === 'delete' ? 'failed' : ''}`}>{c.action}</span><code>{c.path}</code></div>
              <pre className="sd-diff-body">{lineDiff(String(c.old_content ?? ''), String(c.new_content ?? '')).map((l, i) => (
                <div key={i} className={`sd-dl ${l.t}`}>{l.t === 'add' ? '+' : l.t === 'del' ? '-' : ' '} {l.s}</div>
              ))}</pre>
            </div>
          ))}
          {sess.status === 'proposed' && canAct && (
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn primary sm" disabled={busy} onClick={() => act(sess.id, 'commit')}>Approve → commit & open PR</button>
              <button type="button" className="btn ghost sm" disabled={busy} onClick={() => act(sess.id, 'discard')}>Discard</button>
            </div>
          )}
          {sess.status === 'committed' && (
            <p className="small">Committed to <code>{String(sess.work_branch)}</code>{sess.pr_url ? <> — <a href={String(sess.pr_url)} target="_blank" rel="noreferrer">view pull request →</a></> : null}</p>
          )}
        </div>
      )}
    </div>
  );
}

function LivePreview({ run, steps, canAct }: { run: Json; steps: Json[]; canAct: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  // the deploy pipeline's hosted Flutter-web preview (shared key with DeployPanel so it refreshes together)
  const deploy = useQuery({ queryKey: ['deploy', run.project_id], queryFn: () => get<{ previewUrl: string | null }>(`/api/v1/projects/${run.project_id}/deploy/settings`), enabled: !!run.project_id });
  const pipelineUrl = deploy.data?.previewUrl ?? '';
  const url: string = run.preview_url ?? pipelineUrl ?? '';
  const kind: string = run.preview_kind ?? 'web';
  const [editing, setEditing] = useState(!url);
  const [draft, setDraft] = useState(url);
  const [dk, setDk] = useState<string>(kind || 'web');
  const [device, setDevice] = useState<'desktop' | 'mobile'>(kind === 'mobile' ? 'mobile' : 'desktop');
  const [fb, setFb] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (pipelineUrl && !run.preview_url) { setEditing(false); setDraft(pipelineUrl); } }, [pipelineUrl]);

  const save = async (next?: string) => {
    const value = next !== undefined ? next : draft;
    setBusy(true);
    try {
      await put(`/api/v1/sdlc/runs/${run.id}/preview`, { url: value.trim() || null, kind: value.trim() ? dk : null });
      await qc.invalidateQueries({ queryKey: ['sdlc-run', run.id] });
      if (value.trim()) { setEditing(false); setDevice(dk === 'mobile' ? 'mobile' : 'desktop'); } else setDraft('');
    } catch {
      toast('Could not save the preview URL', true);
    } finally {
      setBusy(false);
    }
  };

  const codeStep = [...steps].reverse().find((s) => s.kind === 'code' && ['awaiting_review', 'approved'].includes(s.status));
  const sendFeedback = async () => {
    if (!fb.trim() || !codeStep) return;
    setBusy(true);
    try {
      await post(`/api/v1/sdlc/steps/${codeStep.id}/review`, { verdict: 'changes', note: fb.trim() });
      await qc.invalidateQueries({ queryKey: ['sdlc-run', run.id] });
      setFb('');
      toast('Sent to the coding agent');
    } catch {
      toast('Could not send that feedback', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel sd-preview">
      <div className="panel-body stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <span className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0 }}>Live preview</h3>
            {run.project_id && <a className="link-btn small" href={`/projects/${run.project_id}?s_project=agent`}>Code &amp; implementation →</a>}
          </span>
          {url && !editing && (
            <span className="row" style={{ gap: 6 }}>
              <button type="button" className={`btn sm ${device === 'desktop' ? '' : 'ghost'}`} onClick={() => setDevice('desktop')}>Desktop</button>
              <button type="button" className={`btn sm ${device === 'mobile' ? '' : 'ghost'}`} onClick={() => setDevice('mobile')}>Mobile</button>
              <a className="btn sm" href={url} target="_blank" rel="noreferrer">Open in new tab</a>
              {canAct && <button type="button" className="btn sm ghost" onClick={() => { setDraft(url); setEditing(true); }}>Change URL</button>}
            </span>
          )}
        </div>

        {url && !editing ? (
          <>
            <div className={`sd-pv-frame ${device}`}>
              {!run.preview_url && pipelineUrl && url === pipelineUrl && <p className="small muted" style={{ margin: '0 0 4px' }}>Live Flutter-web build from your deploy pipeline</p>}
              <iframe title="App preview" src={url} sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals" />
            </div>
            <p className="small muted">Interact with it here. If a page refuses to embed (some sites block framing), use "Open in new tab".</p>
            {codeStep ? (
              <div className="stack" style={{ gap: 6 }}>
                <label className="small muted">Tell the coding agent what's good or wrong \u2014 it reworks the code with your note</label>
                <textarea value={fb} onChange={(e) => setFb(e.target.value)} rows={2} placeholder="e.g. The invoice total doesn't update when I change the quantity; the login button is misaligned on mobile" style={{ width: '100%', boxSizing: 'border-box' }} />
                <div><button type="button" className="btn primary sm" disabled={busy || !fb.trim()} onClick={sendFeedback}>Send feedback to the coding agent</button></div>
              </div>
            ) : (
              <p className="small muted">Feedback to the coding agent opens up once there's a code step to send it to.</p>
            )}
          </>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <p className="small muted">See the app running and click through it here. Paste where it's running \u2014 a dev server (e.g. http://localhost:5173) or its deployed / preview URL. Once the provisioning &amp; deploy step is wired, this fills in automatically.</p>
            {canAct ? (
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="https://preview.example.com" style={{ flex: 1, minWidth: 220 }} />
                <select value={dk} onChange={(e) => setDk(e.target.value)} aria-label="Preview kind">
                  <option value="web">Web app</option>
                  <option value="mobile">Mobile app</option>
                  <option value="static">Static site</option>
                </select>
                <button type="button" className="btn primary sm" disabled={busy || !draft.trim()} onClick={() => save()}>Show preview</button>
                {url && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => save('')}>Clear</button>}
              </div>
            ) : (
              <p className="small muted">A project member can set the preview URL.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CloudTarget({ run, canAct }: { run: Json; canAct: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const pid: string = run.project_id;
  const [manage, setManage] = useState(false);
  const conns = useQuery({ queryKey: ['sdlc-cloud', pid], queryFn: () => get<{ items: Json[]; providers: Json[] }>(`/api/v1/sdlc/projects/${pid}/cloud`), enabled: !!pid });
  const items: Json[] = conns.data?.items ?? [];
  const providers: Json[] = conns.data?.providers ?? [];
  const current = (run.cloud as Json | null) ?? null;

  const pick = async (connectionId: string | null) => {
    try {
      await put(`/api/v1/sdlc/runs/${run.id}/cloud`, { connectionId });
      await qc.invalidateQueries({ queryKey: ['sdlc-run', run.id] });
    } catch {
      toast('Could not set the deploy target', true);
    }
  };

  return (
    <div className="panel sd-cloud">
      <div className="panel-body row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <span className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <b>Deploy target</b>
          {canAct ? (
            <select value={current?.id ?? ''} onChange={(e) => pick(e.target.value || null)} aria-label="Cloud deploy target">
              <option value="">None</option>
              {items.map((c) => (
                <option key={c.id} value={c.id}>{c.label} \u00b7 {c.provider}</option>
              ))}
            </select>
          ) : (
            <span className="muted">{current ? `${current.label} \u00b7 ${current.provider}` : 'None'}</span>
          )}
          <span className="small muted">the coding agent provisions &amp; deploys here, after you approve</span>
        </span>
        {canAct && <button type="button" className="btn sm ghost" onClick={() => setManage(true)}>Manage connections</button>}
      </div>
      {manage && <CloudManage pid={pid} providers={providers} items={items} onClose={() => setManage(false)} onChange={() => qc.invalidateQueries({ queryKey: ['sdlc-cloud', pid] })} />}
    </div>
  );
}

function CloudManage({ pid, providers, items, onClose, onChange }: { pid: string; providers: Json[]; items: Json[]; onClose: () => void; onChange: () => void }) {
  const toast = useToast();
  const [provider, setProvider] = useState<string>((providers[0]?.key as string) ?? 'aws');
  const [label, setLabel] = useState('');
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const prov = providers.find((p) => p.key === provider);
  const fields: Json[] = prov?.fields ?? [];
  const gitConns = items.filter((c) => ['github', 'gitlab'].includes(c.provider));
  const [rConn, setRConn] = useState('');
  const [rName, setRName] = useState('');
  const [rVis, setRVis] = useState<'private' | 'public' | 'internal'>('private');
  const [rBusy, setRBusy] = useState(false);
  const createRepo = async () => {
    const conn = gitConns.find((c) => c.id === (rConn || gitConns[0]?.id));
    if (!conn) {
      toast('Add a GitHub or GitLab connection first', true);
      return;
    }
    if (!rName.trim()) {
      toast('Give the repository a name', true);
      return;
    }
    if (!confirm(`Create a real ${conn.provider} repository "${rName.trim()}" (${rVis}) in the connected account?`)) return;
    setRBusy(true);
    try {
      const res = await post<{ url: string; fullName: string; linked: boolean }>(`/api/v1/sdlc/projects/${pid}/repos/create`, { connectionId: conn.id, name: rName.trim(), visibility: rVis });
      toast(`Created ${res.fullName}${res.linked ? ' and linked to this project' : ''}`);
      setRName('');
      window.open(res.url, '_blank', 'noopener');
      onChange();
    } catch (e) {
      toast((e as Error).message || 'Could not create the repository', true);
    } finally {
      setRBusy(false);
    }
  };

  const add = async () => {
    if (!label.trim()) {
      toast('Give the connection a name', true);
      return;
    }
    setBusy(true);
    try {
      await post(`/api/v1/sdlc/projects/${pid}/cloud`, { provider, label: label.trim(), credentials: vals });
      setLabel('');
      setVals({});
      onChange();
      toast('Connection added');
    } catch (e) {
      toast((e as Error).message || 'Could not add the connection', true);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (cid: string) => {
    if (!confirm('Remove this cloud connection?')) return;
    try {
      await del(`/api/v1/sdlc/cloud/${cid}`);
      onChange();
    } catch {
      toast('Could not remove it', true);
    }
  };

  return (
    <Modal title="Cloud connections" onClose={onClose} wide>
      <div className="stack" style={{ gap: 12 }}>
        {items.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            {items.map((c) => (
              <div key={c.id} className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span>{c.label} <span className="muted small">\u00b7 {c.provider} \u00b7 {c.status}</span></span>
                <button type="button" className="btn sm danger" onClick={() => remove(c.id)}>Remove</button>
              </div>
            ))}
          </div>
        )}
        <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div className="small muted">Add a connection \u2014 secret fields are encrypted and never shown again.</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <select value={provider} onChange={(e) => { setProvider(e.target.value); setVals({}); }} aria-label="Provider">
              {providers.map((p) => (
                <option key={p.key} value={p.key}>{p.label}</option>
              ))}
            </select>
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name (e.g. Production AWS)" style={{ flex: 1, minWidth: 180 }} />
          </div>
          {fields.map((f) => (
            <input key={f.name} type={f.secret ? 'password' : 'text'} value={vals[f.name] ?? ''} onChange={(e) => setVals((v) => ({ ...v, [f.name]: e.target.value }))} placeholder={`${f.label}${f.required ? ' *' : ''}${f.placeholder ? ` (${f.placeholder})` : ''}`} autoComplete="off" style={{ width: '100%', boxSizing: 'border-box' }} />
          ))}
          <div><button type="button" className="btn primary sm" disabled={busy} onClick={add}>Add connection</button></div>
        </div>
        <div className="stack" style={{ gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div className="small muted">Create a repository — you confirm first, then it is created in the connected GitHub / GitLab account (GitHub repos link to this project automatically).</div>
          {gitConns.length === 0 ? (
            <div className="small muted">Add a GitHub or GitLab connection above first.</div>
          ) : (
            <>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <select value={rConn || gitConns[0]!.id} onChange={(e) => setRConn(e.target.value)} aria-label="Git connection">
                  {gitConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.label} · {c.provider}</option>
                  ))}
                </select>
                <input value={rName} onChange={(e) => setRName(e.target.value)} placeholder="repository-name" style={{ flex: 1, minWidth: 160 }} />
                <select value={rVis} onChange={(e) => setRVis(e.target.value as 'private' | 'public' | 'internal')} aria-label="Visibility">
                  <option value="private">Private</option>
                  <option value="internal">Internal</option>
                  <option value="public">Public</option>
                </select>
              </div>
              <div><button type="button" className="btn primary sm" disabled={rBusy} onClick={createRepo}>Create repository</button></div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

const AGENT_LABELS: Record<string, string> = {
  ba: 'Business analyst', po: 'Product owner', architect: 'Architect', ux: 'UX designer', security: 'Security', qa: 'QA', devops: 'DevOps', writer: 'Technical writer', pm: 'Project manager', developer: 'Developer',
  backend: 'Backend engineer', frontend: 'Frontend engineer', api_designer: 'API designer', data_engineer: 'Data engineer', unit_tester: 'Unit tester', system_tester: 'System tester', perf_tester: 'Performance tester',
  evaluator: 'Evaluator', validator: 'Validation checker', code_reviewer: 'Code reviewer', code_quality: 'Code quality',
};
const agentLabel = (k: string) => AGENT_LABELS[k] ?? k;

function ReviewBar({ step, output, children }: { step: Json; output?: Json | null; children?: ReactNode }) {
  const act = useAct();
  const [note, setNote] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const changeHint =
    step.kind === 'diagram' ? 'What should change in this diagram? e.g. “fewer steps, merge the two review stages, rename the actors”'
    : step.kind === 'document' ? `What should change in “${step.title}”? e.g. “tighten the intro, add a risks section, cut a section”`
    : step.kind === 'backlog' ? 'What should change? e.g. “split epic 2, drop the mobile stories, add acceptance criteria”'
    : step.kind === 'test_cases' ? 'What should change? e.g. “add negative cases and an offline-flow test”'
    : step.kind === 'code' ? 'What should change? e.g. “handle the empty state, add input validation”'
    : 'What should change?';
  const send = async (verdict: 'approve' | 'changes' | 'skip') => {
    setBusy(true);
    await act(
      () => post(`/api/v1/sdlc/steps/${step.id}/review`, { verdict, note: note.trim() || null, output: output ?? null }),
      verdict === 'approve' ? (step.kind === 'backlog' ? 'Created in the project' : step.kind === 'code' ? 'Sent to the coding agent' : 'Approved — next step') : verdict === 'changes' ? 'Sent back to the agent' : 'Skipped',
    );
    setBusy(false);
  };
  return (
    <div className="sd-review">
      {children}
      {asking ? (
        <div className="stack">
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={changeHint} autoFocus />
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn primary" disabled={busy || !note.trim()} onClick={() => send('changes')}>Send to the agent</button>
            <button type="button" className="btn ghost" onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="btn primary" disabled={busy} onClick={() => send('approve')}>
            {step.kind === 'backlog' ? 'Approve & create in the project' : step.kind === 'test_cases' ? 'Approve & add the test cases' : step.kind === 'code' ? 'Approve & send to the coding agent' : 'Approve'}
          </button>
          {step.kind !== 'code' && (
            <button type="button" className="btn" disabled={busy} onClick={() => setAsking(true)}>
              Request changes
            </button>
          )}
          <button type="button" className="btn ghost" disabled={busy} onClick={() => send('skip')}>
            Skip
          </button>
        </div>
      )}
    </div>
  );
}

function AgentManager({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['sdlc-agents', projectId], queryFn: () => get<{ items: Json[] }>(`/api/v1/sdlc/projects/${projectId}/agents`) });
  const items: Json[] = (q.data?.items as Json[]) ?? [];
  const [edit, setEdit] = useState<Json | null>(null);
  const [name, setName] = useState('');
  const [does, setDoes] = useState('');
  const [voice, setVoice] = useState('');
  const [busy, setBusy] = useState(false);
  const start = (a: Json | null) => {
    setEdit(a);
    setName(a?.name ?? '');
    setDoes(a?.does ?? '');
    setVoice(a?.voice ?? '');
  };
  const save = async () => {
    if (!name.trim() || !voice.trim()) {
      toast('Give the agent a name and a voice', true);
      return;
    }
    setBusy(true);
    try {
      const b = { name: name.trim(), does: does.trim() || null, voice: voice.trim() };
      if (edit?.id) await put(`/api/v1/sdlc/projects/${projectId}/agents/${edit.id}`, b);
      else await post(`/api/v1/sdlc/projects/${projectId}/agents`, b);
      await qc.invalidateQueries({ queryKey: ['sdlc-agents', projectId] });
      start(null);
      toast('Saved');
    } catch {
      toast('Could not save the agent', true);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (a: Json) => {
    if (!confirm(`Delete the agent "${a.name}"?`)) return;
    try {
      await del(`/api/v1/sdlc/projects/${projectId}/agents/${a.id}`);
      await qc.invalidateQueries({ queryKey: ['sdlc-agents', projectId] });
      if (edit?.id === a.id) start(null);
    } catch {
      toast('Could not delete', true);
    }
  };
  return (
    <Modal title="Custom agents for this project" onClose={onClose} wide>
      <div className="stack" style={{ gap: 12, minWidth: 'min(560px, 88vw)' }}>
        <div className="stack" style={{ gap: 6 }}>
          {items.length === 0 && <div className="muted small">No custom agents yet. Create one below, then pick it as the agent for any step.</div>}
          {items.map((a) => (
            <div key={a.id} className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                <b>{a.name}</b>
                {a.does ? <span className="muted small"> — {a.does}</span> : null}
              </span>
              <span className="row" style={{ gap: 6 }}>
                <button type="button" className="btn sm" onClick={() => start(a)}>Edit</button>
                <button type="button" className="btn sm danger" onClick={() => remove(a)}>Delete</button>
              </span>
            </div>
          ))}
        </div>
        <div className="stack" style={{ gap: 6, borderTop: '1px solid var(--border, #ddd)', paddingTop: 10 }}>
          <div className="small muted">{edit?.id ? `Editing "${edit.name}"` : 'New agent'}</div>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. Compliance Reviewer)" style={{ width: '100%', boxSizing: 'border-box' }} />
          <input type="text" value={does} onChange={(e) => setDoes(e.target.value)} placeholder="What it does, in a few words (optional)" style={{ width: '100%', boxSizing: 'border-box' }} />
          <textarea rows={3} value={voice} onChange={(e) => setVoice(e.target.value)} placeholder="Voice — how this agent thinks and writes, e.g. 'a compliance reviewer who checks every clause against India's DPDP Act 2023 and flags gaps plainly'" style={{ width: '100%', boxSizing: 'border-box' }} />
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn primary sm" disabled={busy} onClick={save}>{edit?.id ? 'Save changes' : 'Add agent'}</button>
            {edit && <button type="button" className="btn ghost sm" onClick={() => start(null)}>New</button>}
          </div>
        </div>
      </div>
    </Modal>
  );
}

function ImproveArtifact({ artifact, projectId, onClose }: { artifact: Json; projectId: string | null; onClose: () => void }) {
  const cat = useCatalogue();
  const toast = useToast();
  const qc = useQueryClient();
  const agentsQ = useQuery({ queryKey: ['sdlc-agents', projectId], queryFn: () => get<{ items: Json[] }>(`/api/v1/sdlc/projects/${projectId}/agents`), enabled: !!projectId });
  const custom: Json[] = (agentsQ.data?.items as Json[]) ?? [];
  const [agent, setAgent] = useState(String(artifact.kind === 'diagram' ? 'architect' : 'writer'));
  const [instructions, setInstructions] = useState('');
  const [mode, setMode] = useState<'in_place' | 'new'>('in_place');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!instructions.trim()) {
      toast('Say what to improve or change', true);
      return;
    }
    setBusy(true);
    try {
      await post(`/api/v1/sdlc/artifacts/${artifact.id}/improve`, { agent, instructions: instructions.trim(), mode });
      await qc.invalidateQueries({ queryKey: ['sdlc-run'] });
      toast(mode === 'in_place' ? 'Improving this artifact…' : 'Creating a new artifact…');
      onClose();
    } catch {
      toast('Could not start the improvement', true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Improve: ${artifact.title}`} onClose={onClose} wide>
      <div className="stack" style={{ gap: 10, minWidth: 'min(560px, 88vw)' }}>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">Agent</span>
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {(cat.data?.agentGroups ?? []).map((g: string) => (
              <optgroup key={g} label={g}>
                {(cat.data?.agents ?? []).filter((a: Json) => a.group === g).map((a: Json) => (
                  <option key={a.key} value={a.key}>{a.name}</option>
                ))}
              </optgroup>
            ))}
            {custom.length > 0 && (
              <optgroup label="Custom (this project)">
                {custom.map((a) => (<option key={a.key} value={a.key}>{a.name}</option>))}
              </optgroup>
            )}
          </select>
        </label>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small muted">What should it improve or change?</span>
          <textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. tighten the summary, add a risks section, align the diagram with the component names" style={{ width: '100%', boxSizing: 'border-box' }} autoFocus />
        </label>
        <div className="stack" style={{ gap: 4 }}>
          <label className="row" style={{ gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="improve-mode" checked={mode === 'in_place'} onChange={() => setMode('in_place')} style={{ marginTop: 3 }} />
            <span style={{ flex: 1 }}>Update this artifact in place (one artifact, with version history)</span>
          </label>
          <label className="row" style={{ gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="improve-mode" checked={mode === 'new'} onChange={() => setMode('new')} style={{ marginTop: 3 }} />
            <span style={{ flex: 1 }}>Create a new artifact (keeps the original, adds a new one)</span>
          </label>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn primary sm" disabled={busy} onClick={save}>Improve</button>
          <button type="button" className="btn ghost sm" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

function Deliverables({ run, artifacts, steps, live }: { run: Json; artifacts: Json[]; steps: Json[]; live?: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [improve, setImprove] = useState<Json | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const docs = artifacts.filter((a) => a.kind === 'document');
  const diagrams = artifacts.filter((a) => a.kind === 'diagram');
  const body = async (aid: string): Promise<Json> => ((await get(`/api/v1/sdlc/artifacts/${aid}`)) as Json).artifact as Json;

  const dlDoc = async (a: Json, kind: 'md' | 'pdf' | 'docx') => {
    setBusy(a.id + kind);
    try {
      const art = await body(a.id);
      const md = String(art.body ?? '');
      const name = fileName(art.title);
      if (kind === 'md') saveText(md, `${name}.md`, 'text/markdown');
      else if (kind === 'docx') saveBlob(await toDocx(art.title, md), `${name}.docx`);
      else await printPdf(art.title, md);
    } catch {
      toast('Could not export that document', true);
    } finally {
      setBusy(null);
    }
  };
  const dlDiagram = async (a: Json, kind: 'png' | 'svg' | 'mmd' | 'drawio') => {
    setBusy(a.id + kind);
    try {
      const art = await body(a.id);
      const src = String(art.body ?? '');
      const name = fileName(art.title);
      if (kind === 'mmd') {
        saveText(src, `${name}.mmd`, 'text/plain');
        return;
      }
      const svg = await renderMermaid(src);
      if (kind === 'svg') saveText(standaloneSvg(svg).svg, `${name}.svg`, 'image/svg+xml');
      else if (kind === 'drawio') saveText((art.drawio as string) || drawioFromSvg(art.title, svg), `${name}.drawio`, 'application/xml');
      else saveBlob((await rasterize(svg, 'png')).blob, `${name}.png`);
    } catch {
      toast('Could not export that diagram', true);
    } finally {
      setBusy(null);
    }
  };
  const downloadAll = async () => {
    setBusy('all');
    try {
      const files: Record<string, Uint8Array> = {};
      let i = 0;
      for (const a of artifacts) {
        i++;
        const art = await body(a.id);
        const name = `${String(i).padStart(2, '0')} ${fileName(art.title)}`;
        if (art.kind === 'document') files[`${name}.md`] = strToU8(String(art.body ?? ''));
        else {
          files[`${name}.mmd`] = strToU8(String(art.body ?? ''));
          try {
            files[`${name}.svg`] = strToU8(standaloneSvg(await renderMermaid(String(art.body ?? ''))).svg);
          } catch {
            /* skip a diagram that will not render */
          }
        }
      }
      if (!Object.keys(files).length) {
        toast('Nothing to download', true);
        return;
      }
      saveBlob(new Blob([zipSync(files)], { type: 'application/zip' }), `${fileName(run.title)}.zip`);
    } catch {
      toast('Could not build the zip', true);
    } finally {
      setBusy(null);
    }
  };

  const createdCount = steps.filter((x) => x.kind === 'backlog' && x.status === 'approved').reduce((n, x) => n + (((x.output?.created as unknown[]) ?? []).length ?? 0), 0);
  const hasCode = steps.some((x) => x.kind === 'code' && x.status === 'approved');

  return (
    <div className="panel" style={{ borderColor: live ? 'var(--info, #2a66cc)' : 'var(--good, #2e7d32)' }}>
      <div className="panel-body stack" style={{ gap: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="link-btn" onClick={() => setOpen((o) => !o)} style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
            <span aria-hidden>{open ? '▾' : '▸'}</span>
            <h3 style={{ margin: 0 }}>{live ? 'Solution so far' : 'Deliverables'} ({artifacts.length})</h3>
            {live && <span className="chip info">building live</span>}
          </button>
          {artifacts.length > 0 && (
            <button type="button" className="btn primary sm" disabled={busy === 'all'} onClick={downloadAll}>
              {busy === 'all' ? 'Zipping…' : 'Download all (.zip)'}
            </button>
          )}
        </div>
        {open && docs.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="small muted">Documents</div>
            {docs.map((a) => (
              <div key={a.id} className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{a.title}</span>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn sm" onClick={() => setPreview(a.id)}>Preview</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDoc(a, 'pdf')}>PDF</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDoc(a, 'docx')}>Word</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDoc(a, 'md')}>.md</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => setImprove(a)}>Improve</button>
                </span>
              </div>
            ))}
          </div>
        )}
        {open && diagrams.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="small muted">Diagrams</div>
            {diagrams.map((a) => (
              <div key={a.id} className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{a.title}</span>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn sm" onClick={() => setPreview(a.id)}>Preview</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDiagram(a, 'png')}>PNG</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDiagram(a, 'svg')}>SVG</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDiagram(a, 'drawio')}>.drawio</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => dlDiagram(a, 'mmd')}>.mmd</button>
                  <button type="button" className="btn sm" disabled={!!busy} onClick={() => setImprove(a)}>Improve</button>
                </span>
              </div>
            ))}
          </div>
        )}
        {open && (createdCount > 0 || hasCode) && (
          <div className="small muted">
            {createdCount > 0 ? `${createdCount} backlog item(s) were created in the project — see Boards. ` : ''}
            {hasCode ? 'Code was sent to the coding agent — see the linked repository.' : ''}
          </div>
        )}
        {improve && <ImproveArtifact artifact={improve} projectId={run.project_id ?? null} onClose={() => setImprove(null)} />}
        {preview && <ArtifactModal id={preview} onClose={() => setPreview(null)} />}
      </div>
    </div>
  );
}

type ClarifyQ = { id: string; q: string; type?: 'single' | 'multi' | 'text'; options?: string[]; a: string | null };

function ClarifyQuestion({ q, onChange }: { q: ClarifyQ; onChange: (v: string) => void }) {
  const opts = Array.isArray(q.options) ? q.options : [];
  const type: 'single' | 'multi' | 'text' = q.type === 'multi' ? 'multi' : q.type === 'text' || opts.length === 0 ? 'text' : 'single';
  const [pick, setPick] = useState('');
  const [checks, setChecks] = useState<string[]>([]);
  const [other, setOther] = useState('');
  const emit = (p: string, c: string[], o: string) => onChange(type === 'text' ? o : type === 'multi' ? [...c, o.trim()].filter(Boolean).join('; ') : o.trim() || p);
  const toggle = (o: string) => {
    const next = checks.includes(o) ? checks.filter((x) => x !== o) : [...checks, o];
    setChecks(next);
    emit(pick, next, other);
  };
  return (
    <div className="stack" style={{ gap: 6, maxWidth: '100%' }}>
      <div className="small"><strong>{q.q}</strong></div>
      {type === 'text' ? (
        <textarea rows={2} value={other} onChange={(e) => { setOther(e.target.value); emit(pick, checks, e.target.value); }} placeholder="Your answer (optional)" style={{ width: '100%', boxSizing: 'border-box' }} />
      ) : (
        <>
          <div className="stack" style={{ gap: 4 }}>
            {opts.map((o) => (
              <label key={o} className="row" style={{ gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                <input type={type === 'multi' ? 'checkbox' : 'radio'} name={q.id} checked={type === 'multi' ? checks.includes(o) : pick === o} onChange={() => (type === 'multi' ? toggle(o) : (setPick(o), emit(o, checks, other)))} style={{ marginTop: 3, flex: '0 0 auto' }} />
                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{o}</span>
              </label>
            ))}
          </div>
          <input type="text" value={other} onChange={(e) => { setOther(e.target.value); emit(pick, checks, e.target.value); }} placeholder="Or type your own" style={{ width: '100%', boxSizing: 'border-box' }} />
        </>
      )}
    </div>
  );
}

function ClarifyBar({ step }: { step: Json }) {
  const act = useAct();
  const qs: ClarifyQ[] = Array.isArray(step.questions) ? step.questions : [];
  const [ans, setAns] = useState<Record<string, string>>(() => Object.fromEntries(qs.map((q) => [q.id, q.a ?? ''])));
  const [extra, setExtra] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    await act(() => post(`/api/v1/sdlc/steps/${step.id}/clarify`, { answers: qs.map((q) => ({ id: q.id, a: ans[q.id] ?? '' })), input: extra.trim() || null }), 'Thanks — the agent will use your answers');
    setBusy(false);
  };
  return (
    <div className="sd-review stack" style={{ maxWidth: '100%' }}>
      <div className="small muted">{agentLabel(step.agent)} has a few questions before writing this step. Answer what you can; leave the rest blank.</div>
      {qs.map((q) => (
        <ClarifyQuestion key={q.id} q={q} onChange={(v) => setAns((a) => ({ ...a, [q.id]: v }))} />
      ))}
      <div className="stack" style={{ gap: 4 }}>
        <div className="small muted">Anything else the agent should know?</div>
        <textarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Extra instructions (optional)" style={{ width: '100%', boxSizing: 'border-box' }} />
      </div>
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn primary" disabled={busy} onClick={send}>Send answers &amp; continue</button>
      </div>
    </div>
  );
}

function StepDetail({ step, data }: { step: Json; data: Json }) {
  const act = useAct();
  const arts: Json[] = (data.artifacts as Json[]).filter((a) => a.step_id === step.id);
  const main = arts.find((a) => a.kind === (step.kind === 'diagram' ? 'diagram' : 'document')) ?? arts[0];
  const figures = arts.filter((a) => a !== main);
  const [fig, setFig] = useState<string | null>(null);
  const reviewing = step.status === 'awaiting_review' && data.canAct;
  const clarifying = step.status === 'awaiting_input' && data.canAct;
  const [output, setOutput] = useState<Json | null>(step.output && Object.keys(step.output).length ? step.output : null);
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div>
          <h3 style={{ margin: 0 }}>{step.title}</h3>
          <div className="small muted">
            {agentLabel(step.agent)} · {KIND_LABEL[step.kind]}
            {step.attempts > 1 ? ` · attempt ${step.attempts}` : ''}
            {step.reviewer ? ` · reviewed by ${step.reviewer}` : ''}
          </div>
        </div>
        {data.canAct && step.status === 'pending' && (
          <button type="button" className="btn sm ghost" onClick={() => act(() => post(`/api/v1/sdlc/steps/${step.id}/review`, { verdict: 'skip' }), 'Skipped')}>
            Skip this step
          </button>
        )}
        {data.canAct && step.status === 'approved' && ['document', 'diagram', 'backlog', 'test_cases', 'code', 'review'].includes(step.kind) && <RedoButton step={step} />}
      </div>
      {step.instructions && <div className="small muted">Focus: {step.instructions}</div>}
      {step.feedback && step.status !== 'approved' && <div className="notice small">Your note: {step.feedback}</div>}
      {step.status === 'pending' && <div className="muted">Waiting for the steps before it.</div>}
      {step.status === 'running' && (
        <div className="row" style={{ gap: 10 }}>
          <Spinner /> {agentLabel(step.agent)} is working on it…
        </div>
      )}
      {step.status === 'failed' && <div className="notice" style={{ borderColor: 'var(--bad)' }}>{step.error}</div>}
      {clarifying && <ClarifyBar step={step} />}
      {step.status === 'awaiting_input' && !data.canAct && <div className="muted">Waiting for the owner to answer the agent's questions.</div>}
      {reviewing && <ReviewBar step={step} output={output} />}
      {main && <ArtifactPanel id={main.id} />}
      {figures.length > 0 && (
        <div className="small">
          Figures:{' '}
          {figures.map((f, i) => (
            <button key={f.id} type="button" className="link-btn" onClick={() => setFig(f.id)}>
              {i ? ', ' : ''}
              {f.title}
            </button>
          ))}
        </div>
      )}
      {fig && <ArtifactModal id={fig} onClose={() => setFig(null)} />}
      {step.kind === 'backlog' && output && <BacklogView output={output} editable={reviewing} onChange={setOutput} />}
      {step.kind === 'test_cases' && output && <TestsView output={output} editable={reviewing} onChange={setOutput} />}
      {step.kind === 'code' && <CodeView step={step} projectId={data.run.project_id} />}
      {step.kind === 'review' && step.output?.score !== undefined && (
        <div className="row small" style={{ gap: 8 }}>
          <span className={`chip ${step.output.verdict === 'pass' ? 'good' : 'warn'}`}>
            {step.output.score}/10 · {step.output.verdict === 'pass' ? 'pass' : 'needs revision'}
          </span>
          <span className="muted">
            round {step.output.rounds}
            {step.status === 'pending' ? ' — the agents are revising what it found; it reviews again after them' : ''}
            {step.status === 'awaiting_review' ? ' — still failing after the agents revised twice: decide, or ask for changes on the steps above' : ''}
          </span>
        </div>
      )}
    </div>
  );
}

function RedoButton({ step }: { step: Json }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  // backlog / test cases / code already put work into the project — re-running them replaces it
  const destructive = ['backlog', 'test_cases', 'code'].includes(step.kind);
  const isReview = step.kind === 'review';
  const label = destructive ? 'Regenerate & replace' : isReview ? 'Re-run review' : 'Ask for changes';
  if (!open)
    return (
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  const warn =
    step.kind === 'backlog'
      ? 'Removes the epics, stories and tasks this step created in the project, then regenerates them. Items with logged time are kept.'
      : step.kind === 'test_cases'
        ? 'Removes the test cases this step added, then regenerates them.'
        : step.kind === 'code'
          ? 'Queues the stories to the coding agent again. Work already committed is not undone.'
          : isReview
            ? 'Reviews the work again from scratch. If it still falls short, the steps it covers are sent back to their agents and redone automatically, then re-reviewed.'
            : null;
  const done = destructive ? 'Replacing — the agent will regenerate it' : isReview ? 'Re-running the review' : 'The agent will redo it (and the steps after it)';
  // a review re-run needs no instruction; everything else asks what to change
  const canSend = isReview || note.trim().length > 0;
  const send = () => act(() => post(`/api/v1/sdlc/steps/${step.id}/review`, { verdict: 'changes', note: note.trim() || 'Re-run the review' }), done).then(() => setOpen(false));
  return (
    <div className="stack" style={{ gap: 6, maxWidth: 440 }}>
      {warn && <div className="notice small" style={{ borderColor: 'var(--bad)' }}>{warn}</div>}
      <div className="row" style={{ gap: 6 }}>
        {!isReview && <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={destructive ? 'What should change when it regenerates?' : 'What should change?'} style={{ minWidth: 260 }} autoFocus />}
        <button type="button" className={`btn sm ${destructive ? 'danger' : 'primary'}`} disabled={!canSend} onClick={send}>
          {destructive ? 'Regenerate' : isReview ? 'Re-run' : 'Redo'}
        </button>
        <button type="button" className="btn sm ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

function BacklogView({ output, editable, onChange }: { output: Json; editable: boolean; onChange: (o: Json) => void }) {
  const created: Json[] = output.created ?? [];
  if (created.length)
    return (
      <div className="stack">
        <b>Created in the project</b>
        <ul className="sd-list">
          {created.map((c) => (
            <li key={c.id}>
              <span className="chip">{c.type}</span> <b>{c.key}</b> {c.name}
            </li>
          ))}
        </ul>
      </div>
    );
  const set = (ei: number, si: number | null, patch: Json) => {
    const epics = (output.epics as Json[]).map((e, i) => (i !== ei ? e : si === null ? { ...e, ...patch } : { ...e, stories: e.stories.map((s: Json, j: number) => (j === si ? { ...s, ...patch } : s)) }));
    onChange({ ...output, epics });
  };
  return (
    <div className="stack">
      {editable && <p className="small muted" style={{ margin: 0 }}>Untick anything you don't want; names and points can be changed before creating.</p>}
      {(output.epics as Json[]).map((e, ei) => (
        <div key={ei} className={`sd-epic ${e.skip ? 'off' : ''}`}>
          <div className="row" style={{ gap: 8 }}>
            {editable && <input type="checkbox" checked={!e.skip} onChange={(ev) => set(ei, null, { skip: !ev.target.checked })} aria-label="Include epic" />}
            <span className="chip info">epic</span>
            {editable ? <input className="grow" value={e.name} onChange={(ev) => set(ei, null, { name: ev.target.value })} /> : <b>{e.name}</b>}
          </div>
          {e.description && <div className="small muted">{e.description}</div>}
          <ul className="sd-list">
            {(e.stories as Json[]).map((s, si) => (
              <li key={si} className={s.skip ? 'off' : ''}>
                <div className="row" style={{ gap: 8 }}>
                  {editable && <input type="checkbox" checked={!s.skip} onChange={(ev) => set(ei, si, { skip: !ev.target.checked })} aria-label="Include story" />}
                  <span className="chip">{s.type ?? 'story'}</span>
                  {editable ? <input className="grow" value={s.name} onChange={(ev) => set(ei, si, { name: ev.target.value })} /> : <b>{s.name}</b>}
                  {editable ? (
                    <input type="number" min={0} max={100} value={s.points ?? ''} onChange={(ev) => set(ei, si, { points: ev.target.value ? Number(ev.target.value) : null })} style={{ width: 64 }} title="Story points" />
                  ) : (
                    s.points != null && <span className="small muted">{s.points} pts</span>
                  )}
                </div>
                {s.acceptance?.length > 0 && (
                  <ul className="small muted">
                    {s.acceptance.map((a: string, k: number) => (
                      <li key={k}>{a}</li>
                    ))}
                  </ul>
                )}
                {s.tasks?.length > 0 && <div className="small muted">Tasks: {s.tasks.map((t: Json) => `${t.name}${t.hours ? ` (${t.hours} h)` : ''}`).join(' · ')}</div>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function TestsView({ output, editable, onChange }: { output: Json; editable: boolean; onChange: (o: Json) => void }) {
  const cases: Json[] = output.cases ?? [];
  const created: Json[] = output.created ?? [];
  return (
    <div className="stack">
      {created.length > 0 && <b>{created.length} test cases added to the project's test plans</b>}
      <table className="data">
        <thead>
          <tr>
            {editable && <th />}
            <th>Test case</th>
            <th>Steps</th>
            <th>Covers</th>
          </tr>
        </thead>
        <tbody>
          {cases.map((c, i) => (
            <tr key={i} className={c.skip ? 'off' : ''}>
              {editable && (
                <td>
                  <input type="checkbox" checked={!c.skip} onChange={(e) => onChange({ ...output, cases: cases.map((x, j) => (j === i ? { ...x, skip: !e.target.checked } : x)) })} aria-label="Include" />
                </td>
              )}
              <td>
                <b>{c.title}</b>
                <div className="small muted">
                  {c.suite ?? ''} {c.priority ? `· ${c.priority}` : ''}
                </div>
              </td>
              <td className="small">
                <ol style={{ margin: 0, paddingLeft: 18 }}>
                  {(c.steps as Json[]).map((s, k) => (
                    <li key={k}>
                      {s.action}
                      {s.expected ? <span className="muted"> → {s.expected}</span> : null}
                    </li>
                  ))}
                </ol>
              </td>
              <td className="small">{(c.covers ?? []).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CodeView({ step, projectId }: { step: Json; projectId: string | null }) {
  const out = step.output ?? {};
  const queued: Json[] = out.queued ?? [];
  const items: Json[] = out.items ?? [];
  return (
    <div className="stack">
      {queued.length ? (
        <>
          <b>Queued for the coding agent — not committed yet</b>
          <ul className="sd-list">
            {queued.map((q) => (
              <li key={q.id}>
                <b>{q.key}</b> {q.name}
              </li>
            ))}
          </ul>
          <div className="notice" style={{ borderColor: 'var(--warn, var(--accent))' }}>
            <p className="small" style={{ margin: 0 }}>
              <b>No code is in your repository yet.</b> These stories are <b>queued</b> — a coding agent (Claude Code or Codex, connected over MCP) still has to pick them up, implement and test each, and push the result.
            </p>
            <p className="small" style={{ margin: '6px 0 0' }}>
              Run and track the agent in {projectId ? <Link to={`/projects/${projectId}?s_project=agent`}>Project → Coding agent</Link> : "the project's Coding agent tab"}. Turn on <b>Auto-push</b> there to commit &amp; push automatically, or leave it off to review each item and approve it before it's pushed.
            </p>
          </div>
        </>
      ) : items.length ? (
        <>
          <b>These will go to the coding agent</b>
          <ul className="sd-list">
            {items.map((q) => (
              <li key={q.id}>
                <b>{q.key}</b> {q.name}
              </li>
            ))}
          </ul>
        </>
      ) : (
        step.status !== 'pending' && <p className="muted">No stories yet: the backlog step creates them.</p>
      )}
    </div>
  );
}

/* ───────────────────────── plan ───────────────────────── */

function PlanEditor({ run, steps, onDone }: { run: Json; steps: Json[]; onDone: () => void }) {
  const cat = useCatalogue();
  const act = useAct();
  const locked = steps.filter((s) => s.status !== 'pending');
  const [rows, setRows] = useState<Json[]>(() =>
    steps.filter((s) => s.status === 'pending').map((s) => ({ agent: s.agent, kind: s.kind, title: s.title, docType: s.doc_type, diagramType: s.diagram_type, instructions: s.instructions ?? '', needsReview: s.needs_review })),
  );
  const [mode, setMode] = useState(run.review_mode as string);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const [mgr, setMgr] = useState(false);
  const agentsQ = useQuery({ queryKey: ['sdlc-agents', run.project_id], queryFn: () => get<{ items: Json[] }>(`/api/v1/sdlc/projects/${run.project_id}/agents`), enabled: !!run.project_id });
  const customAgents: Json[] = (agentsQ.data?.items as Json[]) ?? [];
  const set = (i: number, patch: Json) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: number) =>
    setRows((r) => {
      const n = [...r];
      const [x] = n.splice(i, 1);
      n.splice(Math.max(0, Math.min(n.length, i + d)), 0, x!);
      return n;
    });
  const docLabel = useMemo(() => Object.fromEntries((cat.data?.docTypes ?? []).map((d) => [d.key, d.label])), [cat.data]);
  const save = async (start: boolean) => {
    setBusy(true);
    const ok = await act(async () => {
      await put(`/api/v1/sdlc/runs/${run.id}/plan`, { steps: rows.map((r) => ({ ...r, instructions: r.instructions || null })), reviewMode: mode });
      if (start) await post(`/api/v1/sdlc/runs/${run.id}/start`);
      return true;
    }, start ? 'Started' : 'Plan saved');
    setBusy(false);
    if (ok) onDone();
  };
  if (!cat.data) return <Spinner />;
  return (
    <div className="panel">
      <div className="panel-head">
        <b>{run.status === 'awaiting_plan' ? 'The plan — change anything, then start' : 'Steps still to do'}</b>
        <div className="seg">
          {(
            [
              ['key', 'Stop on key steps'],
              ['each', 'Every step'],
              ['none', 'Only before changes'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="panel-body stack">
        {locked.length > 0 && <div className="small muted">Done or in review: {locked.map((s) => s.title).join(' · ')}</div>}
        <table className="data sd-plan">
          <thead>
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th>Makes</th>
              <th>Title & focus</th>
              <th title="Wait for a person after this step">Review</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="muted">{locked.length + i + 1}</td>
                <td>
                  <select value={r.agent} onChange={(e) => set(i, { agent: e.target.value })}>
                    {cat.data.agentGroups.map((g) => (
                      <optgroup key={g} label={g}>
                        {cat.data!.agents
                          .filter((a) => a.group === g)
                          .map((a) => (
                            <option key={a.key} value={a.key}>
                              {a.name}
                            </option>
                          ))}
                      </optgroup>
                    ))}
                    {customAgents.length > 0 && (
                      <optgroup label="Custom (this project)">
                        {customAgents.map((a) => (
                          <option key={a.key} value={a.key}>
                            {a.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </td>
                <td>
                  <select value={r.kind} onChange={(e) => set(i, { kind: e.target.value })}>
                    {Object.entries(KIND_LABEL).map(([k, l]) => (
                      <option key={k} value={k} disabled={!run.project_id && ['backlog', 'test_cases', 'code'].includes(k)}>
                        {l}
                      </option>
                    ))}
                  </select>
                  {r.kind === 'document' && (
                    <select value={r.docType ?? 'custom'} onChange={(e) => set(i, { docType: e.target.value, title: r.title === (docLabel[r.docType] ?? '') ? docLabel[e.target.value] : r.title })}>
                      {cat.data.docTypes.map((d) => (
                        <option key={d.key} value={d.key}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {r.kind === 'test_cases' && (
                    <select value={r.docType ?? 'functional'} onChange={(e) => set(i, { docType: e.target.value, agent: cat.data!.testLevels.find((t) => t.key === e.target.value)?.agent ?? r.agent })}>
                      {cat.data.testLevels.map((t) => (
                        <option key={t.key} value={t.key}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {r.kind === 'review' && (
                    <select value={r.docType ?? 'evaluate'} onChange={(e) => set(i, { docType: e.target.value, agent: cat.data!.reviewModes.find((t) => t.key === e.target.value)?.agent ?? r.agent })}>
                      {cat.data.reviewModes.map((t) => (
                        <option key={t.key} value={t.key}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {r.kind === 'diagram' && (
                    <select value={r.diagramType ?? 'architecture'} onChange={(e) => set(i, { diagramType: e.target.value })}>
                      {cat.data.diagramTypes.map((d) => (
                        <option key={d.key} value={d.key}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
                <td>
                  <input value={r.title} onChange={(e) => set(i, { title: e.target.value })} style={{ width: '100%' }} />
                  <input value={r.instructions ?? ''} onChange={(e) => set(i, { instructions: e.target.value })} placeholder="Focus (optional)" className="small" style={{ width: '100%', marginTop: 4 }} />
                </td>
                <td>
                  <input
                    type="checkbox"
                    checked={['backlog', 'test_cases', 'code'].includes(r.kind) || (mode === 'each' ? true : mode === 'none' ? false : !!r.needsReview)}
                    disabled={['backlog', 'test_cases', 'code'].includes(r.kind) || mode !== 'key'}
                    onChange={(e) => set(i, { needsReview: e.target.checked })}
                    aria-label="Review"
                  />
                </td>
                <td className="nowrap">
                  <button type="button" className="btn sm ghost" onClick={() => move(i, -1)} disabled={!i} aria-label="Up">↑</button>
                  <button type="button" className="btn sm ghost" onClick={() => move(i, 1)} disabled={i === rows.length - 1} aria-label="Down">↓</button>
                  <button type="button" className="btn sm ghost" onClick={() => setRows((x) => x.filter((_, j) => j !== i))} aria-label="Remove">✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn sm" onClick={() => setRows((x) => [...x, { agent: 'ba', kind: 'document', docType: 'custom', title: 'Document', instructions: '', needsReview: true }])}>
              + Document
            </button>
            <button type="button" className="btn sm" onClick={() => setRows((x) => [...x, { agent: 'architect', kind: 'diagram', diagramType: 'architecture', title: 'Diagram', instructions: '', needsReview: false }])}>
              + Diagram
            </button>
            {run.project_id && (
              <button type="button" className="btn sm" onClick={() => setRows((x) => [...x, { agent: 'unit_tester', kind: 'test_cases', docType: 'unit', title: 'Unit test cases', instructions: '', needsReview: true }])}>
                + Test cases
              </button>
            )}
            <button type="button" className="btn sm" onClick={() => setRows((x) => [...x, { agent: 'evaluator', kind: 'review', docType: 'evaluate', title: 'Evaluator', instructions: '', needsReview: false }])}>
              + Review gate
            </button>
            {run.project_id && (
              <button type="button" className="btn sm ghost" onClick={() => setMgr(true)}>
                Manage agents
              </button>
            )}
            {mgr && run.project_id && <AgentManager projectId={run.project_id} onClose={() => { setMgr(false); qc.invalidateQueries({ queryKey: ['sdlc-agents', run.project_id] }); }} />}
          </div>
          <div className="row" style={{ gap: 6 }}>
            {run.status !== 'awaiting_plan' && (
              <button type="button" className="btn ghost" onClick={onDone}>
                Cancel
              </button>
            )}
            <button type="button" className="btn" disabled={busy || !rows.length} onClick={() => save(false)}>
              Save plan
            </button>
            <button type="button" className="btn primary" disabled={busy || !rows.length} onClick={() => save(true)}>
              {run.status === 'awaiting_plan' ? 'Start' : 'Save & continue'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── library ───────────────────────── */

function Library({ projectId, onOpenRun }: { projectId?: string; onOpenRun: (id: string) => void }) {
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [write, setWrite] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ['sdlc-artifacts', projectId ?? null, kind, q],
    queryFn: () => get<{ items: Json[] }>(`/api/v1/sdlc/artifacts?${new URLSearchParams({ ...(projectId ? { projectId } : {}), ...(kind ? { kind } : {}), ...(q ? { q } : {}) })}`),
  });
  return (
    <div className="stack">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'space-between' }}>
        <div className="row" style={{ gap: 8 }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search titles" />
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Documents and diagrams</option>
            <option value="document">Documents</option>
            <option value="diagram">Diagrams</option>
          </select>
        </div>
        <button type="button" className="btn primary" onClick={() => setWrite(true)}>
          Write a document
        </button>
      </div>
      {isLoading ? (
        <Spinner />
      ) : !data?.items.length ? (
        <Empty title="Nothing here yet">Documents and diagrams from runs, the diagram studio and coding agents appear here.</Empty>
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Title</th>
              <th>Kind</th>
              {!projectId && <th>Project</th>}
              <th>From</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((a) => (
              <tr key={a.id} className="clickable" onClick={() => setOpen(a.id)}>
                <td>
                  <b>{a.title}</b> {a.status === 'approved' && <span className="chip good">approved</span>}
                </td>
                <td className="small">{a.kind === 'diagram' ? `Diagram · ${a.subtype.replace(/_/g, ' ')}` : `Document · ${a.subtype.replace(/_/g, ' ')}`}</td>
                {!projectId && <td className="small">{a.project ?? '—'}</td>}
                <td className="small">
                  {a.run_id ? (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenRun(a.run_id);
                      }}
                    >
                      {a.run}
                    </button>
                  ) : (
                    <span className="muted">by hand / studio</span>
                  )}
                </td>
                <td className="small muted">
                  v{a.version} · {relative(a.updated_at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && <ArtifactModal id={open} onClose={() => setOpen(null)} />}
      {write && <WriteDoc projectId={projectId} onClose={() => setWrite(false)} onRun={onOpenRun} onOpen={setOpen} />}
    </div>
  );
}

function WriteDoc({ projectId, onClose, onRun, onOpen }: { projectId?: string; onClose: () => void; onRun: (id: string) => void; onOpen: (id: string) => void }) {
  const cat = useCatalogue();
  const projects = useProjects();
  const act = useAct();
  const [docType, setDocType] = useState('brd');
  const [prompt, setPrompt] = useState('');
  const [title, setTitle] = useState('');
  const [project, setProject] = useState(projectId ?? '');
  const [blank, setBlank] = useState(false);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    if (blank) {
      const r = await act(() => post<{ id: string }>('/api/v1/sdlc/artifacts', { kind: 'document', title: title || 'Untitled', subtype: docType, projectId: project || null }));
      setBusy(false);
      if (r) {
        onClose();
        onOpen(r.id);
      }
      return;
    }
    const r = await act(() => post<{ runId: string }>('/api/v1/sdlc/documents/generate', { prompt, docType, title: title || null, projectId: project || null }), 'The agent is writing it');
    setBusy(false);
    if (r) {
      onClose();
      onRun(r.runId);
    }
  };
  return (
    <Modal
      title="Write a document"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || (!blank && prompt.trim().length < 5)} onClick={go}>
            {blank ? 'Create' : 'Write it'}
          </button>
        </>
      }
    >
      <div className="modal-body stack">
        <div className="seg">
          <button type="button" aria-pressed={!blank} onClick={() => setBlank(false)}>The AI writes it</button>
          <button type="button" aria-pressed={blank} onClick={() => setBlank(true)}>Blank, I'll write it</button>
        </div>
        <div className="grid-2">
          <label className="field">
            <span>Kind</span>
            <select value={docType} onChange={(e) => setDocType(e.target.value)}>
              {(cat.data?.docTypes ?? []).map((d) => (
                <option key={d.key} value={d.key}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Title (optional)</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
        </div>
        {!projectId && (
          <label className="field">
            <span>Project</span>
            <select value={project} onChange={(e) => setProject(e.target.value)}>
              <option value="">None</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {!blank && (
          <label className="field">
            <span>What is it about?</span>
            <textarea rows={6} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="The system, the audience, what must be covered. The agent adds the diagrams the document needs." />
          </label>
        )}
      </div>
    </Modal>
  );
}

/* ───────────────────────── studio ───────────────────────── */

function Studio({ projectId }: { projectId?: string }) {
  const cat = useCatalogue();
  const projects = useProjects();
  const toast = useToast();
  const qc = useQueryClient();
  const [mode, setMode] = useState<'ai' | 'mermaid'>('ai');
  const [prompt, setPrompt] = useState('');
  const [type, setType] = useState('auto');
  const [project, setProject] = useState(projectId ?? '');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const [preview, setPreview] = useState<Json | null>(null);
  useEffect(() => setMade(null), [mode]);
  const go = async () => {
    setBusy(true);
    try {
      if (mode === 'ai') {
        const r = await post<Json>('/api/v1/sdlc/diagrams/generate', { prompt, type, projectId: project || null, title: title || null });
        setMade(r.id);
        setPreview(null);
      } else {
        const r = await post<{ id: string }>('/api/v1/sdlc/artifacts', { kind: 'diagram', title: title || 'Diagram', mermaid: prompt, projectId: project || null });
        setMade(r.id);
      }
      qc.invalidateQueries({ queryKey: ['sdlc-artifacts'] });
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const examples = [
    'Architecture of a GST e-invoicing integration: our ERP, the IRP via a GSP, Tally sync, retries, and where the IRN and QR are stored',
    'ER diagram for a school fee system: students, guardians, classes, fee plans, instalments, receipts, concessions',
    'Sequence of UPI payment collection with Razorpay: checkout, webhook, verifying the signature, marking the invoice paid',
    'User journey of a dealer placing a reorder on WhatsApp',
    'Deployment on Cloudflare Workers with Neon Postgres, R2, Queues and a GitHub Actions pipeline',
  ];
  return (
    <div className="sd-studio">
      <div className="stack">
        <div className="seg">
          <button type="button" aria-pressed={mode === 'ai'} onClick={() => setMode('ai')}>Describe it</button>
          <button type="button" aria-pressed={mode === 'mermaid'} onClick={() => setMode('mermaid')}>Paste Mermaid</button>
        </div>
        <label className="field">
          <span>{mode === 'ai' ? 'What should the diagram show?' : 'Mermaid source'}</span>
          <textarea rows={mode === 'ai' ? 7 : 14} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={mode === 'mermaid' ? 'dg-code' : ''} spellCheck={mode === 'ai'} />
        </label>
        {mode === 'ai' && !prompt && (
          <div className="small muted">
            Try:{' '}
            {examples.map((e, i) => (
              <button key={i} type="button" className="link-btn" style={{ display: 'block', textAlign: 'left' }} onClick={() => setPrompt(e)}>
                {e}
              </button>
            ))}
          </div>
        )}
        <div className="grid-2">
          {mode === 'ai' && (
            <label className="field">
              <span>Kind</span>
              <select value={type} onChange={(e) => setType(e.target.value)}>
                <option value="auto">Pick for me</option>
                {(cat.data?.diagramTypes ?? []).map((d) => (
                  <option key={d.key} value={d.key}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            <span>Title (optional)</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          {!projectId && (
            <label className="field">
              <span>Project</span>
              <select value={project} onChange={(e) => setProject(e.target.value)}>
                <option value="">None</option>
                {(projects.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="btn primary" disabled={busy || prompt.trim().length < 3} onClick={go}>
            {busy ? 'Drawing…' : mode === 'ai' ? 'Draw it' : 'Save'}
          </button>
          {busy && <span className="small muted">The architect agent is drawing — usually 10–30 seconds.</span>}
        </div>
      </div>
      <div className="sd-studio-out">
        {made ? <ArtifactPanel id={made} /> : preview ? <DiagramView artifact={preview} canEdit={false} /> : <Empty title="Your diagram appears here">Download it as PNG, JPG, SVG, Mermaid or draw.io — or open it in draw.io to keep editing.</Empty>}
      </div>
    </div>
  );
}

/* ───────────────────────── agents ───────────────────────── */

function AgentsInfo() {
  const cat = useCatalogue();
  if (!cat.data) return <Spinner />;
  return (
    <div className="stack">
      <Guide id="ai_delivery" label="How AI delivery works" />
      {cat.data.agentGroups.map((g) => (
        <div key={g} className="stack" style={{ gap: 6 }}>
          <h4 style={{ margin: '6px 0 0' }}>{g}</h4>
          <div className="sd-agents">
            {cat.data.agents
              .filter((a) => a.group === g)
              .map((a) => {
                const makes = [
                  ...cat.data!.docTypes.filter((d) => d.agent === a.key).map((d) => d.label),
                  ...cat.data!.testLevels.filter((t) => t.agent === a.key).map((t) => `${t.label} test cases`),
                  ...cat.data!.reviewModes.filter((t) => t.agent === a.key).map((t) => `Gate: ${t.label.toLowerCase()}`),
                ];
                return (
                  <div key={a.key} className="sd-agent">
                    <b>{a.name}</b>
                    <span className="small muted">{a.does}</span>
                    {makes.length > 0 && <span className="small">{makes.join(' · ')}</span>}
                  </div>
                );
              })}
          </div>
        </div>
      ))}
      <p className="small muted" style={{ margin: 0 }}>
        Review gates read everything before them; when work is weak they send their findings back to the agent who wrote it, which redoes it, and review again (up to two rounds) before a person decides.
      </p>
      <div className="grid-2">
        <div>
          <h4>Diagrams</h4>
          <p className="small muted">Editable shapes in draw.io: {cat.data.diagramTypes.filter((d) => d.editable).map((d) => d.label).join(', ')}.</p>
          <p className="small muted">As pictures (Mermaid): {cat.data.diagramTypes.filter((d) => !d.editable).map((d) => d.label).join(', ')}.</p>
          <p className="small muted">Every diagram downloads as PNG, JPG, SVG, Mermaid (.mmd) and draw.io (.drawio), and opens in diagrams.net.</p>
        </div>
        <div>
          <h4>Ready-made plans</h4>
          <ul className="small">
            {cat.data.templates.map((t) => (
              <li key={t.key}>
                <b>{t.label}</b> — {t.steps.length} steps
              </li>
            ))}
          </ul>
          <h4>For coding agents</h4>
          <p className="small muted">
            Claude Code and Codex connected over MCP (Project → Coding agent) read these documents (<code>project_documents</code>, <code>read_document</code>) before implementing, and can draw and save diagrams too (<code>render_diagram</code>, <code>save_diagram</code>, <code>save_document</code>).
          </p>
        </div>
      </div>
    </div>
  );
}
