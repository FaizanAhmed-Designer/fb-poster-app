// usage: node crlf.cjs <dir> [<dir2> ...]
// Rewrites every .cmd/.vbs under the given dir(s) to CRLF line endings,
// idempotently. cmd.exe label (goto) and ^ line-continuation parsing is fragile
// on LF-only batch files, and these launchers ship to Windows end users.
const fs = require('fs');
const path = require('path');
function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(cmd|vbs)$/i.test(e.name)) {
      const t = fs.readFileSync(p, 'utf8');
      fs.writeFileSync(p, t.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'));
    }
  }
}
for (const dir of process.argv.slice(2)) {
  if (fs.existsSync(dir)) walk(dir);
}
