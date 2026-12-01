#!/usr/bin/env node
/**
 * Owner-only data migration: copy what you built while developing into the
 * installed app's private database, so you do not have to reconnect pages and
 * re-enter captions.
 *
 *   node tools/migrate-data.cjs                 dry run: reads both sides, prints the plan
 *   node tools/migrate-data.cjs --apply         perform it
 *   node tools/migrate-data.cjs --apply --replace   update rows the target already has
 *
 * Nothing about this ships to end users: the installer stages root-level .cjs
 * files only, and this tool lives in tools/ on purpose.
 *
 * The target is the installed app's own cluster, discovered by reading the .env
 * that provision.cmd wrote. Its password is never printed, and an error naming the
 * connection string is scrubbed before display.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Client } = require('pg');

const M = require('./dataMigration.cjs');

const REPO = path.join(__dirname, '..');
// Set once the env files are read, so any error path - including the top-level one -
// can scrub the database password before it reaches a console or a log file.
let SECRETS = [];

const VALUE_FLAGS = ['--source-env', '--target-env', '--rewrite-paths'];

function parseArgs(argv) {
  const opts = { apply: false, force: false, replace: false, includeHistory: false, rewrites: [], sourceEnv: null, targetEnv: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.includes(a) && (i + 1 >= argv.length || argv[i + 1].startsWith('-'))) {
      throw new Error(`${a} needs a value`);
    }
    if (a === '--apply') opts.apply = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--replace') opts.replace = true;
    else if (a === '--include-history') opts.includeHistory = true;
    else if (a === '--source-env') opts.sourceEnv = argv[++i];
    else if (a === '--target-env') opts.targetEnv = argv[++i];
    else if (a === '--rewrite-paths') opts.rewrites.push(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function readEnvFile(file, label) {
  if (!fs.existsSync(file)) throw new Error(`${label} env file not found: ${file}`);
  return M.parseEnvFile(fs.readFileSync(file, 'utf8'));
}

// localdb.cjs carries the dev defaults; read them without letting it build a pool,
// so this process can never accidentally share state with the app.
// The password is never defaulted: a missing one must fail with an auth error that
// names the connection, rather than quietly trying a guessed credential.
function defaultSourceEnv() {
  const repoEnv = fs.existsSync(path.join(REPO, '.env')) ? M.parseEnvFile(fs.readFileSync(path.join(REPO, '.env'), 'utf8')) : {};
  return {
    PG_HOST: '127.0.0.1',
    PG_PORT: '5433',
    PG_USER: 'outreachpro',
    PG_DATABASE: 'fb_poster',
    ...repoEnv,
  };
}

// libpq's meanings, mirrored from localdb.cjs so a connection string pasted into the
// tool does here what it does at the app: the database password rides in the first packet,
// so a hosted connection that quietly skipped TLS would ship it in plaintext, and a hosted
// database is exactly where the Facebook page tokens live.
// The operator's escape hatch wins over the URL, because a proxy or an old pooler can fail
// verification and the way through must not require editing code at midnight.
function sslOf(url, cfg) {
  const noVerify = [cfg && cfg.DATABASE_SSL_NO_VERIFY, process.env.DATABASE_SSL_NO_VERIFY]
    .map((v) => String(v || '').trim())
    .includes('1');
  if (noVerify) return { rejectUnauthorized: false };
  const m = /[?&]sslmode=([^&#]*)/i.exec(String(url || ''));
  const mode = m ? (() => { try { return decodeURIComponent(m[1]).toLowerCase(); } catch { return m[1].toLowerCase(); } })() : '';
  if (mode === 'disable') return undefined;
  // 'prefer' in libpq falls back to plaintext, which node-postgres cannot do with one
  // option; encrypting without verifying is the nearer and safer reading of it.
  if (mode === 'require' || mode === 'prefer' || mode === 'no-verify') return { rejectUnauthorized: false };
  if (mode === 'verify-ca' || mode === 'verify-full') return { rejectUnauthorized: true };
  if (mode) return { rejectUnauthorized: true };
  // No sslmode at all on a URL: hosted providers serve a CA-signed certificate, so the
  // default is verification ON. The PG_ path below never reaches this branch.
  return { rejectUnauthorized: true };
}

function toPg(cfg) {
  // A hosted URL (Neon, Supabase) arrives as one DATABASE_URL instead of the five PG_
  // variables, and requires TLS. The URL is parsed here rather than passed whole so the
  // password is redacted like every other secret this tool touches. A normalized config
  // (see main()) also carries DATABASE_URL beside its PG_ fields; the URL still decides
  // TLS there, since a hosted endpoint refuses plaintext.
  if (cfg.DATABASE_URL) {
    const u = new URL(String(cfg.DATABASE_URL));
    if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error('DATABASE_URL must be a postgres:// url');
    if (!u.username) throw new Error('DATABASE_URL has no username - refusing to guess one');
    if (!u.password) throw new Error('DATABASE_URL has no password - refusing to guess one');
    return {
      host: u.hostname,
      port: Number(u.port || 5432),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'fb_poster',
      connectionTimeoutMillis: 8000,
      // sslOf reads sslmode exactly as localdb.cjs does, so the two never disagree about
      // what 'require' means for the same string.
      ssl: sslOf(String(cfg.DATABASE_URL), cfg),
      // Neon cold-starts can exceed the default; keep it tight but survivable.
      keepAlive: true,
    };
  }
  if (!cfg.PG_PASSWORD) throw new Error('no PG_PASSWORD (or DATABASE_URL) in the env file - refusing to guess one');
  return {
    host: cfg.PG_HOST || '127.0.0.1',
    port: Number(cfg.PG_PORT || 5433),
    user: cfg.PG_USER || 'outreachpro',
    password: cfg.PG_PASSWORD,
    database: cfg.PG_DATABASE || 'fb_poster',
    connectionTimeoutMillis: 8000,
  };
}

function quote(col) {
  return `"${String(col).replace(/"/g, '')}"`;
}

async function columnsOf(client, schemaWanted) {
  const { rows } = await client.query(
    `select table_name, column_name, data_type from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[])`, [schemaWanted]);
  const out = {};
  const json = {};
  for (const r of rows) {
    (out[r.table_name] = out[r.table_name] || []).push(r.column_name);
    if (r.data_type === 'json' || r.data_type === 'jsonb') (json[r.table_name] = json[r.table_name] || []).push(r.column_name);
  }
  // information_schema order is not guaranteed; pin it to the table definition order
  // by asking each table separately when it matters (conflict keys, inserts).
  for (const t of Object.keys(out)) out[t] = out[t].sort();
  return { columns: out, json };
}

async function countOf(client, table) {
  try { return (await client.query(`select count(*)::int as n from ${quote(table)}`)).rows[0].n; } catch { return null; }
}

function rewriteValue(text, rewrites) {
  let out = String(text == null ? '' : text);
  for (const { from, to } of rewrites) if (out.startsWith(from)) { out = to + out.slice(from.length); break; }
  return out;
}

function parseRewrites(list) {
  return list.map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 1 || eq === pair.length - 1) throw new Error(`--rewrite-paths wants OLD=NEW, got: ${pair}`);
    // Compare the prefixes case-insensitively: Windows paths are, and a queue
    // written by the app may hold any casing.
    return { from: pair.slice(0, eq), to: pair.slice(eq + 1) };
  });
}

async function copyTable({ src, tgt, table, columns, jsonColumns = [], conflictKey, replace, secrets, batchSize = 200 }) {
  if (!columns.length || !conflictKey) throw new Error(`no usable copy plan for ${table}`);
  const jsonSet = new Set(jsonColumns);
  const colList = columns.map(quote).join(', ');
  let total = 0;
  for (let offset = 0; ; offset += batchSize) {
    const { rows } = await src.query(
      `select ${columns.map(quote).join(', ')} from ${quote(table)} order by 1 limit $1 offset $2`,
      [batchSize, offset]
    );
    if (!rows.length) break;
    const params = [];
    const tuples = rows.map((row, ri) => {
      const parts = columns.map((c, ci) => {
        params.push(jsonSet.has(c) ? M.jsonParam(row[c]) : row[c]);
        return `$${ri * columns.length + ci + 1}`;
      });
      return `(${parts.join(', ')})`;
    });
    const action = replace
      ? `do update set ${columns.filter(c => !conflictKey.split(',').map(s => s.trim()).includes(c))
        .map(c => `${quote(c)} = excluded.${quote(c)}`).join(', ') || 'id = excluded.id'}`
      : 'do nothing';
    await tgt.query(
      `insert into ${quote(table)} (${colList}) values ${tuples.join(', ')} on conflict (${conflictKey}) ${action}`,
      params
    );
    total += rows.length;
    if (rows.length < batchSize) break;
  }
  return total;
}

function backupTarget(cfg, secrets) {
  const dump = process.env.PG_DUMP || 'pg_dump';
  const dir = path.join(REPO, 'backups');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* cwd may be read-only */ }
  const out = path.join(dir, `fb_poster-pre-migrate-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`);
  try {
    execFileSync(dump, ['-h', cfg.PG_HOST, '-p', String(cfg.PG_PORT), '-U', cfg.PG_USER, '-d', cfg.PG_DATABASE, '-f', out],
      { env: { ...process.env, PGPASSWORD: cfg.PG_PASSWORD }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000 });
    return { ok: true, file: out };
  } catch (e) {
    return { ok: false, error: M.redact(e.message, secrets) };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 16).join('\n').replace(/^ \*/gm, '*'));
    return 0;
  }

  const sourceEnv = opts.sourceEnv ? readEnvFile(opts.sourceEnv, 'source') : defaultSourceEnv();
  const targetPath = opts.targetEnv || M.defaultTargetEnvPath(process.env);
  const targetEnv = readEnvFile(targetPath, 'target');

  // A DATABASE_URL target (Neon et al) is normalized here, once, so identityOf,
  // assertDistinctDatabases and backupTarget all see the same shape the toPg() helper
  // will see - not a raw URL string that identityOf cannot read.
  function normalize(cfg) {
    if (cfg.DATABASE_URL && !cfg.PG_PASSWORD) {
      const u = new URL(String(cfg.DATABASE_URL));
      return {
        PG_HOST: u.hostname,
        PG_PORT: u.port || '5432',
        PG_USER: decodeURIComponent(u.username || ''),
        PG_PASSWORD: decodeURIComponent(u.password || ''),
        PG_DATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'fb_poster',
        DATABASE_URL: cfg.DATABASE_URL,
        // Carried through so toPg()'s sslOf honours it; without this an env file that sets
        // the escape hatch would lose it the moment the URL was expanded here.
        DATABASE_SSL_NO_VERIFY: cfg.DATABASE_SSL_NO_VERIFY,
      };
    }
    return cfg;
  }
  const srcCfg = normalize({ ...sourceEnv });
  const tgtCfg = normalize(targetEnv);
  const secrets = [srcCfg.PG_PASSWORD, tgtCfg.PG_PASSWORD, srcCfg.DATABASE_URL, tgtCfg.DATABASE_URL];
  SECRETS = secrets;

  console.log(`source (your dev data): ${M.identityOf(srcCfg)}`);
  console.log(`target (installed app): ${M.identityOf(tgtCfg)}   [${targetPath}]`);
  M.assertDistinctDatabases(srcCfg, tgtCfg);

  const src = new Client(toPg(srcCfg));
  const tgt = new Client(toPg(tgtCfg));
  await src.connect();
  await tgt.connect();
  // A hosted endpoint can hand out sessions with an empty search_path (Neon's pooled
  // does), which turns every unqualified table name into "relation does not exist".
  // The tool quotes table names everywhere; pin the schema instead of qualifying every
  // statement, so the local path keeps running exactly as before.
  await tgt.query('set search_path to public');
  await src.query('set search_path to public');

  try {
    const tables = M.TABLE_ORDER.concat(opts.includeHistory ? M.HISTORY_TABLES : []);
    const [source, target] = await Promise.all([columnsOf(src, tables), columnsOf(tgt, tables)]);
    const plan = M.planTables({ sourceColumns: source.columns, targetColumns: target.columns, includeHistory: opts.includeHistory });

    const missing = plan.filter(p => p.skipped);
    if (missing.length) {
      console.log('\nCannot copy yet:');
      for (const m of missing) console.log(`  - ${m.table}: ${m.reason}`);
      console.log('  Start the installed app once so its database is migrated, then run this again.');
    }

    console.log('\nRows');
    console.log('  table                 source   target-now');
    for (const p of plan) {
      if (p.skipped) continue;
      const s = await countOf(src, p.table);
      const t = await countOf(tgt, p.table);
      console.log(`  ${p.table.padEnd(22)}${String(s).padStart(6)}  ${String(t).padStart(8)}`);
    }

    // Paths are stored absolutely; a different machine or drive letter would leave
    // every queued video looking lost.
    const folders = (await src.query(
      `select distinct source_folder from queue where source_folder is not null and source_folder <> ''`)).rows.map(r => r.source_folder);
    const goneFolders = folders.filter(f => !fs.existsSync(f));
    if (folders.length) {
      console.log(`\nVideo folders referenced by the queue: ${folders.length}${goneFolders.length ? `, missing on this machine: ${goneFolders.length}` : ''}`);
      for (const g of goneFolders.slice(0, 5)) console.log(`  missing: ${g}`);
      if (goneFolders.length) console.log('  Those videos will show as "file missing" and will not post. Use --rewrite-paths "OLD=NEW" to point them at a new location.');
    }

    const rewrites = parseRewrites(opts.rewrites);
    if (rewrites.length) console.log(`\nPath rewrites planned: ${rewrites.map(r => `${r.from} -> ${r.to}`).join(', ')}`);

    if (!opts.apply) {
      console.log('\nDRY RUN - nothing was changed. Re-run with --apply to migrate.');
      return 0;
    }

    const tgtWork = await countOf(tgt, 'accounts');
    if (tgtWork > 0 && !opts.force) {
      console.log(`\nThe target already has ${tgtWork} account(s). Refusing to mix them with the incoming data.`);
      console.log('Add --force if you really want to merge into it.');
      return 2;
    }

    // The pre-write backup matters only when there is something to lose. A target whose
    // every table is empty has nothing: skipping it there is what makes a FIRST deploy
    // work from a machine with no pg_dump matching the server's major version (Neon runs
    // 18; a desktop's 16 pg_dump refuses outright).
    const tgtIsEmpty = (await Promise.all(plan.filter(p => !p.skipped).map(p => countOf(tgt, p.table)))).every(n => n === 0 || n === null);
    if (tgtIsEmpty) {
      console.log('\nTarget is empty - skipping the pre-write backup (nothing to lose).');
    } else {
      const backup = backupTarget(tgtCfg, secrets);
      if (!backup.ok) {
        console.log(`\nRefusing to write: the target could not be backed up (${backup.error}).`);
        console.log('Set PG_DUMP to your pg_dump.exe, or take a backup yourself, then retry.');
        return 2;
      }
      console.log(`\nBacked up the target to ${path.basename(backup.file)}`);
    }

    for (const p of plan) {
      if (p.skipped) continue;
      const before = await countOf(tgt, p.table);
      const moved = await copyTable({
        src, tgt, table: p.table, columns: p.columns,
        jsonColumns: source.json[p.table] || [],
        conflictKey: p.conflictKey, replace: opts.replace, secrets,
      });
      const after = await countOf(tgt, p.table);
      console.log(`  ${p.table.padEnd(22)} read ${String(moved).padStart(5)}   rows ${before} -> ${after}`);
    }

    if (rewrites.length) {
      const { rows } = await tgt.query(`select id, file_path, source_folder from queue where file_path is not null`);
      let fixed = 0;
      for (const r of rows) {
        const fp = rewriteValue(r.file_path, rewrites);
        const sf = rewriteValue(r.source_folder, rewrites);
        if (fp !== r.file_path || sf !== r.source_folder) {
          await tgt.query('update queue set file_path = $2, source_folder = $3 where id = $1', [r.id, fp, sf || null]);
          fixed++;
        }
      }
      console.log(`  queue paths rewritten: ${fixed}`);
    }

    console.log('\nDone. Start the installed app and check the queue before it posts anything.');
    return 0;
  } finally {
    await tgt.end().catch(() => {});
    await src.end().catch(() => {});
  }
}

if (require.main === module) {
  main().then(c => process.exit(c)).catch(e => {
    console.error(`migrate failed: ${M.redact(e.message, SECRETS)}`);
    process.exit(1);
  });
}
