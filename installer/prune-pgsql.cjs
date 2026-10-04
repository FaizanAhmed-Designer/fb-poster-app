// Copy + prune a portable PostgreSQL tree to what initdb/postgres/pg_ctl/
// pg_dump/psql actually need at runtime. Best-effort size reduction with a
// conservative keep-list; correctness is verified by the build (Task 8).
const fs = require('fs');
const path = require('path');

const DROP_DIRS = new Set(['doc', 'docs', 'include', 'symbols', 'pgadmin', 'pgadmin4', 'pgadmin 4', 'stackbuilder', 'installer', 'data', 'pgdata', 'base']);
const DROP_EXT = new Set(['.pdb', '.lib', '.exp', '.map']);
const REQUIRED_BIN = ['initdb.exe', 'postgres.exe', 'pg_ctl.exe', 'pg_dump.exe', 'psql.exe'];

function copyTree(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    const base = path.basename(src).toLowerCase();
    if (DROP_DIRS.has(base)) return 0;
    fs.mkdirSync(dest, { recursive: true });
    let bytes = 0;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      bytes += copyTree(path.join(src, entry.name), path.join(dest, entry.name));
    }
    return bytes;
  }
  const ext = path.extname(src).toLowerCase();
  if (DROP_EXT.has(ext)) return 0;
  fs.copyFileSync(src, dest);
  return st.size;
}

function main() {
  const [src, dest] = process.argv.slice(2);
  if (!src || !dest) {
    console.error('usage: node prune-pgsql.cjs <srcPgsqlDir> <destDir>');
    process.exit(2);
  }
  for (const b of REQUIRED_BIN) {
    if (!fs.existsSync(path.join(src, 'bin', b))) {
      console.error(`[prune] source is missing bin/${b}: ${src}`);
      process.exit(1);
    }
  }
  if (fs.existsSync(path.join(src, 'PG_VERSION')) || fs.existsSync(path.join(src, 'base'))) {
    console.error('[prune] ERROR: source looks like a live data directory (has PG_VERSION/base), not a PostgreSQL program tree — refusing to copy it.');
    process.exit(1);
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  // Keep the top-level runtime dirs explicitly; skip known-junk top-level dirs.
  let total = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    total += copyTree(path.join(src, entry.name), path.join(dest, entry.name));
  }
  const mb = (total / 1024 / 1024).toFixed(1);
  console.log(`[prune] copied ${mb} MB to ${dest}`);
  // Sanity: the runtime dirs we rely on should survive the prune.
  for (const d of ['bin', 'lib', 'share']) {
    if (!fs.existsSync(path.join(dest, d))) console.warn(`[prune] note: pruned tree has no ${d}/ dir (source layout may differ)`);
  }
  for (const b of REQUIRED_BIN) {
    if (!fs.existsSync(path.join(dest, 'bin', b))) {
      console.error(`[prune] pruned tree lost bin/${b}`);
      process.exit(1);
    }
  }
}

main();
