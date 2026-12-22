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
    const key = m?.[1];
    if (!key) continue;
    let val = (m[2] ?? '').trim();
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
    // Pre-flight diagnostic (read-only): shows exactly what the share will match.
    const ten = await client.query("select id, name from tenants where lower(name) like '%hrp ai%' order by created_at limit 1");
    const tid = ten.rows[0]?.id as string | undefined;
    console.log('tenant:', ten.rows[0]?.name ?? 'NONE');
    if (tid) {
      const u = await client.query("select full_name, email from users where tenant_id=$1 and (lower(full_name) like 'nandan%' or lower(email) like 'nandan%')", [tid]);
      console.log('nandan match:', u.rows.map((r) => `${r.full_name} <${r.email}>`).join('; ') || 'NONE');
      const a = await client.query("select id, name from accounts where tenant_id=$1 and lower(name) like '%food corporation of india%' and deleted_at is null", [tid]);
      console.log('FCI account (exact-ish):', a.rows.length, a.rows.map((r) => r.name).join('; ') || 'NONE');
      const a2 = await client.query("select name from accounts where tenant_id=$1 and (lower(name) like '%food%' or lower(name) like '%fci%' or lower(name) like '%corporation%') and deleted_at is null limit 15", [tid]);
      console.log('accounts like food/fci/corporation:', a2.rows.map((r) => r.name).join(' | ') || 'NONE');
      const acctId = a.rows[0]?.id as string | undefined;
      if (acctId) {
        const dByAcct = await client.query('select count(*)::int n from deals where tenant_id=$1 and account_id=$2 and deleted_at is null', [tid, acctId]);
        console.log('deals linked to that account:', dByAcct.rows[0].n);
      }
      const dByName = await client.query("select count(*)::int n from deals where tenant_id=$1 and deleted_at is null and (lower(name) like '%cpf%' or lower(name) like '%food corporation%' or lower(name) like '%fci%')", [tid]);
      console.log('deals with cpf/food corporation/fci in the name:', dByName.rows[0].n);
    }
    console.log('---');
    await client.query(sql);
    console.log(dryRun ? 'Dry run complete — nothing was changed.' : 'FCI records shared with Nandan (owner unchanged).');
  } finally {
    await client.end();
  }
})().catch((e) => { console.error('Failed:', e instanceof Error ? e.message : e); process.exit(1); });
