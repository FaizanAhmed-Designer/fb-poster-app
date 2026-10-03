// Prints the Node version to bundle: NODE_VERSION if set, else the latest LTS
// from nodejs.org. Kept in a file so build-installer.cmd avoids `for /f`
// escaping of the `>` in arrow functions.
const ver = (process.env.NODE_VERSION || '').trim();
if (ver) {
  console.log(ver.startsWith('v') ? ver : `v${ver}`);
  process.exit(0);
}
fetch('https://nodejs.org/dist/index.json')
  .then((r) => r.json())
  .then((rows) => {
    const lts = rows.find((row) => row.lts);
    if (!lts) { console.error('[resolve-node] no LTS release found'); process.exit(1); }
    console.log(lts.version); // already v-prefixed, e.g. v22.14.0
  })
  .catch((e) => { console.error(`[resolve-node] ${e.message}`); process.exit(1); });
