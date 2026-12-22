/**
 * Run one-off data SQL files against DATABASE_URL_OWNER (reads the repo-root .env like db:migrate).
 * Paths are given as args, relative to the repo root. Each file is run as-is (include your own COMMIT).
 *   pnpm --filter @synapse/db run-data scripts/data/add-products-dm-hrms.sql
 */
import { readFileSync } from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
try {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    const key = m?.[1];
    if (!key) continue;
    let val = (m[2] ?? '').trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = val;
  }
} catch { /* ambient env */ }

const files = process.argv.slice(2);
if (!files.length) { console.error('usage: run-data <file.sql> [more.sql ...]'); process.exit(1); }
const dsn = (process.env.DATABASE_URL_OWNER ?? '').trim();
if (!dsn) { console.error('DATABASE_URL_OWNER is not set'); process.exit(1); }

const client = new pg.Client({ connectionString: dsn, ssl: { rejectUnauthorized: false } });
client.on('notice', (n) => console.log(String(n.message ?? '').trim()));
(async () => {
  await client.connect();
  try {
    for (const f of files) {
      const p = isAbsolute(f) ? f : join(root, f);
      console.log(`\n--- ${f} ---`);
      const body = readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => !/^\s*\\/.test(l)).join('\n');
      await client.query(body);
    }
    console.log('\nDone.');
  } finally { await client.end(); }
})().catch((e) => { console.error('Failed:', e instanceof Error ? e.message : e); process.exit(1); });
