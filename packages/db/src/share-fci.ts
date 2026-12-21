/**
 * One-off data op: share the FCI (Food Corporation of India) deals, quotes, account, contacts and
 * leads with Nandan, keeping Prashant as owner (inserts record_shares; no ownership changes).
 * Idempotent — safe to run more than once. NOT a migration (tenant/record specific), so it is not in
 * the migrations folder and does not run in CI.
 *
 *   pnpm --filter @synapse/db share-fci            # applies and prints the counts
 *   pnpm --filter @synapse/db share-fci --dry-run  # prints the counts, changes nothing
 *
 * Needs DATABASE_URL_OWNER (read from the repo-root .env, like db:migrate).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Load repo-root .env (same approach as migrate.ts) without a dotenv dependency.
try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.env');
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
} catch { /* rely on ambient env */ }

const dryRun = process.argv.includes('--dry-run');
const dsn = (process.env.DATABASE_URL_OWNER ?? '').trim();
if (!dsn) { console.error('DATABASE_URL_OWNER is not set'); process.exit(1); }

const sqlPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'data', 'share-fci-deals-to-nandan.sql');
let sql = readFileSync(sqlPath, 'utf8');
// Strip psql meta-commands (e.g. \set ON_ERROR_STOP on) — the pg wire protocol rejects them.
sql = sql.split(/\r?\n/).filter((l) => !/^\s*\\/.test(l)).join('\n');
// The file ends in a review-mode ROLLBACK; apply it for real unless --dry-run.
if (!dryRun) sql = sql.replace(/\nROLLBACK;\s*$/m, '\nCOMMIT;\n').replace(/^ROLLBACK;/m, 'COMMIT;');

const client = new pg.Client({ connectionString: dsn, ssl: { rejectUnauthorized: false } });
client.on('notice', (n) => console.log(String(n.message ?? '').trim()));

(async () => {
  await client.connect();
  try {
    await client.query(sql);
    console.log(dryRun ? 'Dry run complete — nothing was changed.' : 'FCI records shared with Nandan (owner unchanged).');
  } finally {
    await client.end();
  }
})().catch((e) => { console.error('Failed:', e instanceof Error ? e.message : e); process.exit(1); });
