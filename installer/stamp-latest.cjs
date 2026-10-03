// usage: node stamp-latest.cjs <path-to-latest.json> <version>
// Sets .version and .url (from RELEASE_URL env; empty if unset -> inert link).
const fs = require('fs');
const [file, version] = process.argv.slice(2);
if (!file || !version) { console.error('usage: node stamp-latest.cjs <file> <version>'); process.exit(2); }
const j = JSON.parse(fs.readFileSync(file, 'utf8'));
j.version = version;
j.url = process.env.RELEASE_URL || '';
fs.writeFileSync(file, JSON.stringify(j, null, 2));
console.log(`[stamp] latest.json -> version=${j.version} url=${j.url || '(empty)'}`);
