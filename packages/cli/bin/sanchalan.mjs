#!/usr/bin/env node
/**
 * sanchalan — submit local code changes to SanchalanOS for review (no MCP required).
 *
 * Config (flags > env > .sanchalan.json in the repo):
 *   SANCHALAN_URL        e.g. https://www.sanchalan.hrpai.in   (--url)
 *   SANCHALAN_API_KEY    a project agent key: syn_…            (--key)
 *   SANCHALAN_PROJECT    project id (optional; else discovered from the key)
 *   base                 base branch to diff against           (--base, default origin/HEAD→main)
 *
 * Usage:
 *   sanchalan submit --item FLEET-12 --title "..." [--message "..."] [--base origin/main]
 *   sanchalan status <submissionId>
 *   sanchalan whoami
 */
import { execSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const sh = (c) => execSync(c, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

function loadConfig() {
  let file = {};
  if (existsSync('.sanchalan.json')) { try { file = JSON.parse(readFileSync('.sanchalan.json', 'utf8')); } catch { /* ignore */ } }
  const url = (flag('url') || process.env.SANCHALAN_URL || file.url || '').replace(/\/$/, '');
  const key = flag('key') || process.env.SANCHALAN_API_KEY || file.key || '';
  const project = flag('project') || process.env.SANCHALAN_PROJECT || file.project || '';
  const base = flag('base') || process.env.SANCHALAN_BASE || file.base || '';
  if (!url || !key) die('Set SANCHALAN_URL and SANCHALAN_API_KEY (a syn_ project key), or put them in .sanchalan.json.');
  return { url, key, project, base };
}
function die(msg) { console.error(`sanchalan: ${msg}`); process.exit(1); }

async function api(cfg, method, path, body) {
  const res = await fetch(`${cfg.url}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json', 'x-requested-with': 'synapse' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) die(`${method} ${path} → ${res.status}: ${json.message || json.error || text}`);
  return json;
}

async function resolveProject(cfg) {
  if (cfg.project) return cfg.project;
  const p = await api(cfg, 'GET', '/me/code-project');
  return p.id;
}

function defaultBase(cfg) {
  if (cfg.base) return cfg.base;
  try { return sh('git symbolic-ref --quiet --short refs/remotes/origin/HEAD') || 'origin/main'; } catch { return 'origin/main'; }
}

function collectChanges(base) {
  // compare the working tree (committed + staged, excluding untracked unless added) against base
  const out = sh(`git diff --name-status --no-renames ${base}`);
  const files = [];
  let skipped = 0;
  for (const line of out.split('\n').filter(Boolean)) {
    const [status, ...rest] = line.split('\t');
    const path = rest.join('\t');
    if (!path) continue;
    if (status.startsWith('D')) { files.push({ path, deleted: true }); continue; }
    try {
      if (!existsSync(path)) continue;
      if (statSync(path).size > 600_000) { skipped++; continue; }
      const buf = readFileSync(path);
      if (buf.includes(0)) { skipped++; continue; } // binary — not supported
      files.push({ path, content: buf.toString('utf8') });
    } catch { skipped++; }
  }
  return { files, skipped };
}

async function submit() {
  const cfg = loadConfig();
  const base = defaultBase(cfg);
  const project = await resolveProject(cfg);
  const { files, skipped } = collectChanges(base);
  if (!files.length) die(`No changes vs ${base}. Commit your work first, or pass --base.`);
  const item = flag('item') || '';
  const lastMsg = (() => { try { return sh('git log -1 --pretty=%s'); } catch { return ''; } })();
  const title = flag('title') || lastMsg || 'Code submission';
  const message = flag('message') || (() => { try { return sh('git log -1 --pretty=%b'); } catch { return ''; } })() || null;
  let baseSha = null; try { baseSha = sh(`git rev-parse ${base}`); } catch { /* ignore */ }
  console.log(`Submitting ${files.length} file(s) vs ${base}${skipped ? ` (${skipped} skipped: binary/too large)` : ''}…`);
  const r = await api(cfg, 'POST', `/projects/${project}/code/submissions`, { itemKey: item || null, title, message, baseRef: base.replace(/^origin\//, ''), baseSha, files });
  console.log(`Submitted: ${r.id}`);
  console.log(`AI review: ${r.verdict}${r.review?.summary ? ` — ${r.review.summary}` : ''}`);
  if (r.status === 'changes_requested' && r.review?.gaps?.length) {
    console.log('Changes requested:');
    for (const g of r.review.gaps) console.log(`  • [${g.severity}] ${g.note}${g.path ? ` (${g.path})` : ''}`);
  } else if (r.status === 'in_review') {
    console.log('Awaiting a reviewer. Check with: sanchalan status ' + r.id);
  }
}

async function status(subId) {
  const cfg = loadConfig();
  const project = await resolveProject(cfg);
  const r = await api(cfg, 'GET', `/projects/${project}/code/submissions/${subId}`);
  console.log(`${subId}: ${r.status}${r.ai_verdict ? ` (AI: ${r.ai_verdict})` : ''}`);
  if (r.review_note) console.log(`Reviewer: ${r.review_note}`);
  if (r.pr_url) console.log(`PR: ${r.pr_url}${r.merged ? ' (merged)' : ''}`);
}

async function whoami() {
  const cfg = loadConfig();
  const p = await api(cfg, 'GET', '/me/code-project');
  console.log(`Project: ${p.name}${p.key ? ` (${p.key})` : ''} — ${p.id}`);
}

(async () => {
  try {
    if (cmd === 'submit') await submit();
    else if (cmd === 'status') { if (!args[1]) die('usage: sanchalan status <submissionId>'); await status(args[1]); }
    else if (cmd === 'whoami') await whoami();
    else {
      console.log('sanchalan — submit code to SanchalanOS for review\n');
      console.log('  sanchalan submit --item FLEET-12 --title "..." [--message "..."] [--base origin/main]');
      console.log('  sanchalan status <submissionId>');
      console.log('  sanchalan whoami\n');
      console.log('Config via flags, env (SANCHALAN_URL, SANCHALAN_API_KEY, SANCHALAN_PROJECT), or .sanchalan.json');
    }
  } catch (e) { die(e.message || String(e)); }
})();
