// Migration entry point with a safety net. `node tools/migrate-local.cjs [--env <file>]`
//
// Order is fixed: backup FIRST, migrate SECOND. A migration that dies halfway leaves
// this morning's .sql + queue JSON on disk either way; the reverse order leaves nothing
// but a stack trace. Safe to run repeatedly — localdb's migrations are idempotent
// (CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS) and skip already-applied
// versions via schema_version, so re-running after a failure is recovery, not damage.
//
// ADD-only promise: nothing in the migration chain DELETEs rows or DROPs user tables.
// The two DROP COLUMN IF EXISTS in the v2 chain are historical (retry_count,
// max_gap_minutes - columns nothing has read in years) and stay only because rewriting
// history would break schema_version continuity on already-migrated databases.

const path = require('path');
const fs = require('fs');
const { pool, init } = require('../localdb.cjs');

function loadEnvFile(file) {
  if (!file) return;
  const abs = path.resolve(process.cwd(), file);
  if (!fs.existsSync(abs)) {
    console.error(`[MIGRATE] env file not found: ${abs}`);
    process.exit(2);
  }
  process.env.DOTENV_CONFIG_PATH = abs;
}

async function main() {
  const argv = process.argv.slice(2);
  const envIdx = argv.indexOf('--env');
  if (envIdx !== -1 && argv[envIdx + 1]) loadEnvFile(argv[envIdx + 1]);
  // localdb.cjs reads dotenv at require time via DOTENV_CONFIG_PATH; a --env given on
  // the command line must land before init() touches the pool.
  const { backup } = require('./backup.cjs');

  const envLabel = process.env.APP_ENV === 'development' ? 'development' : 'production';
  const dbLabel = process.env.PG_DATABASE || (envLabel === 'development' ? 'fb_poster_dev' : 'fb_poster');
  console.log(`[MIGRATE] target: APP_ENV=${envLabel} DB=${dbLabel}`);

  console.log('[MIGRATE] taking pre-migration backup...');
  const b = await backup();
  console.log(`[MIGRATE] backup OK: ${path.basename(b.sqlFile)} (queue rows: ${b.rows})`);

  await init(); // ensureDatabase + runMigrations
  const { rows } = await pool.query('select max(version) as v from schema_version');
  console.log(`[MIGRATE] done. schema_version = ${rows[0].v}`);
  await pool.end();
}

main().catch((e) => {
  console.error('[MIGRATE] FAILED:', e.message);
  process.exit(1);
});
