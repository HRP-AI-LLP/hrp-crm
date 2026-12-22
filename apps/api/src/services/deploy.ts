/**
 * Deploy orchestration for mobile / web projects. SanchalanOS does not build on Cloudflare Workers;
 * it drives a CI pipeline (GitHub Actions + fastlane by default, or Codemagic) that builds and
 * publishes, and hosts a Flutter-web preview. "Set up CI" commits ready-made workflow files to the
 * repo through the GitHub App (a PR); the deploy buttons then dispatch the pipeline for a target
 * (web_preview / android / ios / local) and link to the run. Store credentials live in
 * cloud_connections; CI reads them as repo/Codemagic secrets.
 */
import { z } from 'zod';
import type { Env } from '../env';
import type { Db } from '../lib/db';
import { decryptSecret } from '../lib/crypto';
import { hasAdmin } from '@synapse/shared';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { repoGit } from './github-app';
import { projectAccess } from './projects';
import type { RecordCtx } from './records';

type Scope = { tenantId: string; userId: string | null; requestId: string | null; readOnly?: boolean };
export const settingsSchema = z.object({ pipeline: z.enum(['github_actions', 'codemagic']), pagesProject: z.string().trim().max(120).nullish(), previewUrl: z.string().trim().url().max(500).nullish() });
export const deploySchema = z.object({ target: z.enum(['web_preview', 'android', 'ios', 'local']) });
const WORKFLOW_FILE = 'sanchalan-deploy.yml';

export async function getSettings(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  const s = await ctx.tx.one<Record<string, any>>(`select pipeline, preview_url, pages_project from deploy_settings where tenant_id = $1 and project_id = $2`, [ctx.tenantId, projectId]);
  return { pipeline: s?.pipeline ?? 'github_actions', previewUrl: s?.preview_url ?? null, pagesProject: s?.pages_project ?? null };
}

export async function setSettings(ctx: RecordCtx, projectId: string, input: z.infer<typeof settingsSchema>) {
  if (!hasAdmin(ctx.principal.permissions, 'projects')) throw forbidden('Only an admin can change deploy settings.');
  await projectAccess(ctx, projectId, 'manage');
  await ctx.tx.query(
    `insert into deploy_settings (tenant_id, project_id, pipeline, pages_project, preview_url) values ($1,$2,$3,$4,$5)
     on conflict (tenant_id, project_id) do update set pipeline = $3, pages_project = $4,
       preview_url = coalesce($5, deploy_settings.preview_url), updated_by = app.current_user_id(), updated_at = now()`,
    [ctx.tenantId, projectId, input.pipeline, input.pagesProject?.trim() || null, input.previewUrl?.trim() || null],
  );
  return getSettings(ctx, projectId);
}

export async function assertDeployManage(ctx: RecordCtx, projectId: string) {
  if (!hasAdmin(ctx.principal.permissions, 'projects')) throw forbidden('Only an admin can build or deploy.');
  await projectAccess(ctx, projectId, 'manage');
  return { ok: true };
}

async function repoOf(db: Db, sc: Scope, projectId: string) {
  const r = await db.tx({ ...sc, readOnly: true }, (tx) => tx.one<{ repo: string; default_branch: string; installation_id: string | null; provider: string }>(
    `select repo, default_branch, installation_id::text as installation_id, provider from project_repos where tenant_id = $1 and project_id = $2 order by created_at limit 1`, [sc.tenantId, projectId]));
  if (!r) throw badRequest('No repository is linked to this project.');
  if (r.provider !== 'github' || !r.installation_id) throw badRequest('Link the repository through the GitHub App first.');
  return r;
}

/* ───────────── CI templates (Flutter) ───────────── */
const GH_WORKFLOW = `name: SanchalanOS Deploy
on:
  workflow_dispatch:
    inputs:
      target:
        description: What to build / deploy
        type: choice
        options: [web_preview, android, ios, local]
        default: web_preview
jobs:
  build:
    runs-on: \${{ inputs.target == 'ios' && 'macos-latest' || 'ubuntu-latest' }}
    steps:
      - uses: actions/checkout@v4
      - uses: subosito/flutter-action@v2
        with:
          channel: stable
      - run: flutter pub get
      # ---- Web preview -> Cloudflare Pages ----
      - if: \${{ inputs.target == 'web_preview' }}
        run: flutter build web --release
      - if: \${{ inputs.target == 'web_preview' }}
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          command: pages deploy build/web --project-name=\${{ secrets.PAGES_PROJECT }}
      # ---- Android -> Google Play (fastlane) ----
      - if: \${{ inputs.target == 'android' }}
        run: flutter build appbundle --release
      - if: \${{ inputs.target == 'android' }}
        uses: ruby/setup-ruby@v1
        with:
          ruby-version: '3.2'
          bundler-cache: true
          working-directory: android
      - if: \${{ inputs.target == 'android' }}
        working-directory: android
        env:
          PLAY_JSON_KEY: \${{ secrets.PLAY_JSON_KEY }}
        run: bundle exec fastlane deploy
      # ---- iOS -> App Store (fastlane) ----
      - if: \${{ inputs.target == 'ios' }}
        run: flutter build ipa --release --export-method app-store
      - if: \${{ inputs.target == 'ios' }}
        uses: ruby/setup-ruby@v1
        with:
          ruby-version: '3.2'
          bundler-cache: true
          working-directory: ios
      - if: \${{ inputs.target == 'ios' }}
        working-directory: ios
        env:
          APP_STORE_CONNECT_KEY_ID: \${{ secrets.APP_STORE_CONNECT_KEY_ID }}
          APP_STORE_CONNECT_ISSUER_ID: \${{ secrets.APP_STORE_CONNECT_ISSUER_ID }}
          APP_STORE_CONNECT_KEY: \${{ secrets.APP_STORE_CONNECT_KEY }}
        run: bundle exec fastlane deploy
      # ---- Local -> build APK and upload as an artifact to download ----
      - if: \${{ inputs.target == 'local' }}
        run: flutter build apk --release
      - if: \${{ inputs.target == 'local' }}
        uses: actions/upload-artifact@v4
        with:
          name: app-release-apk
          path: build/app/outputs/flutter-apk/*.apk
`;
const ANDROID_FASTFILE = `default_platform(:android)
platform :android do
  desc "Build and upload the AAB to Google Play"
  lane :deploy do
    upload_to_play_store(
      track: ENV["PLAY_TRACK"] || "internal",
      aab: "../build/app/outputs/bundle/release/app-release.aab",
      json_key_data: ENV["PLAY_JSON_KEY"],
      release_status: "draft"
    )
  end
end
`;
const IOS_FASTFILE = `default_platform(:ios)
platform :ios do
  desc "Upload the IPA to App Store Connect / TestFlight"
  lane :deploy do
    api_key = app_store_connect_api_key(
      key_id: ENV["APP_STORE_CONNECT_KEY_ID"],
      issuer_id: ENV["APP_STORE_CONNECT_ISSUER_ID"],
      key_content: ENV["APP_STORE_CONNECT_KEY"]
    )
    upload_to_testflight(api_key: api_key, ipa: "../build/ios/ipa/#{ENV['SCHEME'] || 'Runner'}.ipa", skip_waiting_for_build_processing: true)
  end
end
`;
const GEMFILE = "source \"https://rubygems.org\"\ngem \"fastlane\"\n";
const CODEMAGIC_YAML = `workflows:
  web-preview:
    name: Web preview (Cloudflare Pages)
    environment: { flutter: stable }
    scripts:
      - flutter pub get
      - flutter build web --release
      - npx wrangler pages deploy build/web --project-name "$PAGES_PROJECT"
  android-play:
    name: Android -> Google Play
    environment: { flutter: stable }
    scripts:
      - flutter pub get
      - flutter build appbundle --release
    artifacts: [build/**/outputs/**/*.aab]
    publishing:
      google_play: { credentials: $PLAY_JSON_KEY, track: internal }
  ios-appstore:
    name: iOS -> App Store
    instance_type: mac_mini_m2
    environment: { flutter: stable }
    scripts:
      - flutter pub get
      - flutter build ipa --release --export-method app-store
    artifacts: [build/ios/ipa/*.ipa]
    publishing:
      app_store_connect: { auth: integration }
`;

/** Commit the chosen pipeline's workflow files to a new branch and open a PR. */
export async function scaffoldCi(db: Db, env: Env, sc: Scope, projectId: string) {
  const { pipeline } = await db.tx({ ...sc, readOnly: true }, async (tx) => ({
    pipeline: (await tx.one<{ pipeline: string }>(`select pipeline from deploy_settings where tenant_id = $1 and project_id = $2`, [sc.tenantId, projectId]))?.pipeline ?? 'github_actions',
  }));
  const repo = await repoOf(db, sc, projectId);
  const git = await repoGit(env, repo.installation_id!);
  const baseSha = await git.headSha(repo.repo, repo.default_branch);
  const baseTree = await git.treeShaOf(repo.repo, baseSha);
  const files: { path: string; content: string }[] = pipeline === 'codemagic'
    ? [{ path: 'codemagic.yaml', content: CODEMAGIC_YAML }]
    : [
        { path: `.github/workflows/${WORKFLOW_FILE}`, content: GH_WORKFLOW },
        { path: 'android/fastlane/Fastfile', content: ANDROID_FASTFILE },
        { path: 'android/Gemfile', content: GEMFILE },
        { path: 'ios/fastlane/Fastfile', content: IOS_FASTFILE },
        { path: 'ios/Gemfile', content: GEMFILE },
      ];
  const entries: { path: string; mode: string; type: 'blob'; sha: string | null }[] = [];
  for (const f of files) entries.push({ path: f.path, mode: '100644', type: 'blob', sha: await git.blob(repo.repo, f.content) });
  const newTree = await git.mkTree(repo.repo, baseTree, entries);
  const commitSha = await git.commit(repo.repo, `Set up ${pipeline === 'codemagic' ? 'Codemagic' : 'GitHub Actions + fastlane'} CI for build & store release\n\nVia SanchalanOS.`, newTree, [baseSha]);
  const branch = `sanchalan-ci/${pipeline}-${Date.now().toString(36)}`;
  await git.newBranch(repo.repo, branch, commitSha);
  let prUrl: string | null = null;
  try {
    const pr = await git.openPr(repo.repo, `Set up ${pipeline} CI (build & store release)`, branch, repo.default_branch,
      `SanchalanOS added the CI pipeline for building and publishing this app.\n\n**Add these repository secrets** before running a deploy:\n- Web preview: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, PAGES_PROJECT\n- Google Play: PLAY_JSON_KEY (service-account JSON), optional PLAY_TRACK\n- App Store: APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER_ID, APP_STORE_CONNECT_KEY (.p8 contents)\n\nMerge this PR, then use Deploy in SanchalanOS.`);
    prUrl = pr.html_url;
  } catch { /* branch pushed regardless */ }
  return { branch, prUrl, pipeline, files: files.map((f) => f.path) };
}

/** Trigger a build/deploy for a target through the project's chosen pipeline. */
export async function triggerDeploy(db: Db, env: Env, sc: Scope, projectId: string, target: string) {
  const row = await db.tx({ ...sc, readOnly: true }, (tx) => tx.one<{ pipeline: string; pages_project: string | null }>(`select pipeline, pages_project from deploy_settings where tenant_id = $1 and project_id = $2`, [sc.tenantId, projectId]));
  const pipeline = row?.pipeline ?? 'github_actions';
  const repo = await repoOf(db, sc, projectId);
  const git = await repoGit(env, repo.installation_id!);

  if (pipeline === 'codemagic') {
    const cm = await db.tx({ ...sc, readOnly: true }, (tx) => tx.one<{ id: string; auth_enc: string | null; meta: Record<string, string> }>(
      `select id, auth_enc, meta from cloud_connections where tenant_id = $1 and provider = 'codemagic' and (project_id = $2 or project_id is null) order by created_at desc limit 1`, [sc.tenantId, projectId]));
    if (!cm?.auth_enc || !env.DATA_ENCRYPTION_KEY) throw badRequest('Connect Codemagic first (Deploy target → Manage connections).');
    const secret = JSON.parse(await decryptSecret(env.DATA_ENCRYPTION_KEY, cm.auth_enc, sc.tenantId)) as Record<string, string>;
    const appId = cm.meta?.app_id;
    if (!appId) throw badRequest('Set the Codemagic app ID on the connection.');
    const wf = target === 'web_preview' ? 'web-preview' : target === 'ios' ? 'ios-appstore' : 'android-play';
    const res = await fetch('https://api.codemagic.io/builds', { method: 'POST', headers: { 'x-auth-token': secret.api_token ?? '', 'content-type': 'application/json' }, body: JSON.stringify({ appId, workflowId: wf, branch: repo.default_branch }) });
    if (!res.ok) throw badRequest(`Codemagic: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return { pipeline, started: true, link: `https://codemagic.io/app/${appId}` };
  }

  // GitHub Actions
  if (!(await git.exists(repo.repo, `.github/workflows/${WORKFLOW_FILE}`, repo.default_branch)))
    throw badRequest('The CI workflow is not on the default branch yet — run "Set up CI" and merge that PR first.');
  await git.dispatchWorkflow(repo.repo, WORKFLOW_FILE, repo.default_branch, { target });
  if (target === 'web_preview' && row?.pages_project) {
    const url = `https://${row.pages_project}.pages.dev`;
    await db.tx(sc, (tx) => tx.query(`update deploy_settings set preview_url = $3, updated_at = now() where tenant_id = $1 and project_id = $2`, [sc.tenantId, projectId, url]));
  }
  return { pipeline, started: true, link: `https://github.com/${repo.repo}/actions/workflows/${WORKFLOW_FILE}` };
}

/** Latest CI run status (GitHub Actions). */
export async function deployStatus(db: Db, env: Env, sc: Scope, projectId: string) {
  const repo = await repoOf(db, sc, projectId);
  const git = await repoGit(env, repo.installation_id!);
  try {
    const run = await git.latestRun(repo.repo, WORKFLOW_FILE);
    return run ? { status: run.status, conclusion: run.conclusion, url: run.html_url, at: run.created_at } : { status: null };
  } catch { return { status: null }; }
}
