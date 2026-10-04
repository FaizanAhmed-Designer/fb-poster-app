// usage: node stamp-latest.cjs <path-to-latest.json> <version> [path-to-setup.exe]
// Sets .version and .url (from RELEASE_URL env; empty if unset -> inert link).
//
// The exe argument is only available AFTER Inno Setup has compiled, which is why
// the build calls this twice:
//   - before compiling, on the latest.json that ships inside the app. It cannot
//     carry a hash of itself, so it gets version + url only.
//   - after compiling, on the latest.json that gets published next to the release.
//     That one gains fileName, size and sha256, so the app can tell a user whether
//     the setup file they downloaded is complete and is the file that was built.
const fs = require('fs');
const crypto = require('crypto');

const [file, version, exe] = process.argv.slice(2);
if (!file || !version) { console.error('usage: node stamp-latest.cjs <file> <version> [setup.exe]'); process.exit(2); }
if (!/^\d+\.\d+\.\d+$/.test(String(version))) { console.error(`[stamp] version must be X.Y.Z, got: ${version}`); process.exit(2); }

function sha256Of(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(p);
    s.on('error', reject);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

(async () => {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.version = version;
  j.url = process.env.RELEASE_URL || '';
  if (exe) {
    if (!fs.existsSync(exe)) { console.error(`[stamp] ERROR: setup file not found: ${exe}`); process.exit(2); }
    const stat = fs.statSync(exe);
    if (!stat.isFile() || stat.size < 1024 * 1024) {
      console.error(`[stamp] ERROR: ${exe} is ${stat.size} bytes - that is not a finished installer`);
      process.exit(2);
    }
    j.fileName = require('path').basename(exe);
    j.size = stat.size;
    j.sha256 = await sha256Of(exe);
    if (!/^[0-9a-f]{64}$/.test(j.sha256)) { console.error('[stamp] ERROR: sha256 did not come out as hex'); process.exit(2); }
  }
  fs.writeFileSync(file, JSON.stringify(j, null, 2));
  console.log(`[stamp] latest.json -> version=${j.version} url=${j.url || '(empty)'}`
    + (exe ? ` size=${j.size} sha256=${j.sha256.slice(0, 12)}…` : ' (no setup file given - no integrity fields)'));
})().catch((e) => { console.error(`[stamp] FAILED: ${e.message}`); process.exit(1); });
