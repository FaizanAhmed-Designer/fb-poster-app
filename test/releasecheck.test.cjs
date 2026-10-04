const test = require('node:test');
const assert = require('node:assert');
const {
  DEFAULT_REPO_SLUG, releasesApiUrl, parseGitHubRelease, isSlug, fetchLatestRelease,
  parseStaticFeed, fetchFromStaticFeed,
} = require('../releaseCheck.cjs');

const asset = (name, url) => ({ name, browser_download_url: url });
const BASE = 'https://api.github.com/repos/owner/repo/releases/latest';

test('the release feed is the project repo, and a bad slug is refused', () => {
  assert.equal(isSlug(DEFAULT_REPO_SLUG), true);
  assert.equal(isSlug('owner/repo'), true);
  assert.equal(isSlug('owner'), false);
  assert.equal(isSlug('owner/repo/extra'), false);
  assert.equal(isSlug('../etc/passwd'), false);
  assert.equal(isSlug('owner/ repo'), false);
  assert.equal(isSlug(''), false);
  assert.equal(isSlug(null), false);
  assert.throws(() => releasesApiUrl('evil/../x'), /invalid repository/);
  assert.equal(releasesApiUrl('owner/repo'), BASE);
});

test('a normal release becomes a version, notes and a download link', () => {
  const r = parseGitHubRelease({
    tag_name: 'v1.2.0',
    name: 'FB Poster 1.2.0',
    body: 'Fixed the queue.\r\nAdds wake-to-post.',
    html_url: 'https://github.com/owner/repo/releases/tag/v1.2.0',
    published_at: '2026-10-01T10:00:00Z',
    assets: [asset('notes.txt', 'https://x/notes.txt'), asset('FBPoster-Setup-1.2.0.exe', 'https://x/setup.exe')],
  });
  assert.equal(r.version, '1.2.0', 'the leading v is stripped so semver comparison works');
  assert.equal(r.url, 'https://x/setup.exe', 'the installer asset wins over any other file');
  assert.match(r.notes, /Fixed the queue/);
  assert.equal(r.publishedAt, '2026-10-01T10:00:00Z');
});

test('a prerelease or draft is not offered to end users', () => {
  const base = { tag_name: 'v9.9.9', body: '', html_url: 'https://x', assets: [] };
  assert.equal(parseGitHubRelease({ ...base, draft: true }), null);
  assert.equal(parseGitHubRelease({ ...base, prerelease: true }), null);
});

test('with no installer asset the release page is still a usable link', () => {
  const r = parseGitHubRelease({ tag_name: '1.3.0', body: 'x', html_url: 'https://github.com/o/r/releases/tag/1.3.0', assets: [asset('source.zip', 'https://x/src.zip')] });
  assert.equal(r.version, '1.3.0');
  assert.equal(r.url, 'https://github.com/o/r/releases/tag/1.3.0');
});

test('a tag that is not a version yields nothing usable rather than a bogus update', () => {
  for (const tag of [null, '', 'nightly', 'v1.2', 'v1.2.0-beta.3']) {
    assert.equal(parseGitHubRelease({ tag_name: tag, body: '', html_url: 'https://x', assets: [] }), null, `tag ${String(tag)}`);
  }
});

test('a malformed response is refused, not parsed into a crash', () => {
  for (const bad of [null, undefined, {}, { tag_name: 42 }, 'string', []]) {
    assert.equal(parseGitHubRelease(bad), null);
  }
});

test('notes are clipped so a giant changelog cannot bloat the banner', () => {
  const r = parseGitHubRelease({ tag_name: '2.0.0', body: 'a'.repeat(9000), html_url: 'https://x', assets: [] });
  assert.ok(r.notes.length <= 2000, `notes length ${r.notes.length}`);
});

test('fetchLatestRelease asks GitHub for the release and parses it', async () => {
  const seen = [];
  const stub = async (url, opts) => {
    seen.push({ url, headers: opts.headers, hasTimeout: !!opts.signal });
    return { ok: true, json: async () => ({ tag_name: 'v1.2.0', body: 'notes', html_url: 'https://x', assets: [] }) };
  };
  const r = await fetchLatestRelease({ slug: 'owner/repo', fetchImpl: stub });
  assert.equal(r.version, '1.2.0');
  assert.equal(seen[0].url, BASE);
  assert.equal(seen[0].headers.accept, 'application/vnd.github+json');
  assert.ok(seen[0].hasTimeout, 'an update check must never hang the app');
});

test('a rate-limited or missing upstream is an error, not a silent "up to date"', async () => {
  const stub = async () => ({ ok: false, status: 403, json: async () => ({}) });
  await assert.rejects(() => fetchLatestRelease({ slug: 'owner/repo', fetchImpl: stub }), /HTTP 403/);
});

test('a network failure rejects so the caller can fall back to the bundled file', async () => {
  await assert.rejects(() => fetchLatestRelease({ slug: 'owner/repo', fetchImpl: async () => { throw new Error('fetch failed'); } }), /fetch failed/);
});

test('a draft release found via the API is not offered', async () => {
  const stub = async () => ({ ok: true, json: async () => ({ tag_name: 'v9.9.9', draft: true, assets: [] }) });
  assert.equal(await fetchLatestRelease({ slug: 'owner/repo', fetchImpl: stub }), null);
});

test('the feed is always GitHub, whatever the slug says, and traversal is refused', async () => {
  const urls = [];
  const stub = async (url) => { urls.push(url); return { ok: true, json: async () => ({ tag_name: '1.0.0', assets: [] }) }; };
  await fetchLatestRelease({ slug: 'some.owner/some-repo', fetchImpl: stub });
  assert.ok(urls[0].startsWith('https://api.github.com/repos/'), urls[0]);
  // A host-looking slug stays a path segment; it cannot retarget the request.
  await fetchLatestRelease({ slug: 'evil.example.com/x', fetchImpl: stub });
  assert.ok(urls[1].startsWith('https://api.github.com/repos/'), urls[1]);
  for (const bad of ['..', 'a/../../b', 'a/b/c', 'a b/c', '']) {
    await assert.rejects(() => fetchLatestRelease({ slug: bad, fetchImpl: stub }), /invalid repository/, `slug ${JSON.stringify(bad)}`);
  }
});

test('a static JSON feed is parsed the same way as a GitHub release', () => {
  const r = parseStaticFeed({ version: 'v1.3.1', notes: 'Adds wake-to-post', url: 'https://x/setup.exe', publishedAt: '2026-10-02' });
  assert.equal(r.version, '1.3.1');
  assert.equal(r.notes, 'Adds wake-to-post');
  assert.equal(r.url, 'https://x/setup.exe');
  assert.equal(parseStaticFeed({ version: 'nonsense' }), null);
  assert.equal(parseStaticFeed(null), null);
});

test('the static feed is fetched over https only', async () => {
  const stub = async (url) => { stub.url = url; return { ok: true, json: async () => ({ version: '2.0.0', notes: '' }) }; };
  const r = await fetchFromStaticFeed({ url: 'https://pages.example/latest.json', fetchImpl: stub });
  assert.equal(r.version, '2.0.0');
  assert.equal(stub.url, 'https://pages.example/latest.json');
  for (const bad of ['http://pages.example/latest.json', 'not a url', '']) {
    await assert.rejects(() => fetchFromStaticFeed({ url: bad, fetchImpl: stub }), /https/, bad);
  }
});

test('a feed error is surfaced, never read as "up to date"', async () => {
  await assert.rejects(() => fetchFromStaticFeed({ url: 'https://x/y.json', fetchImpl: async () => ({ ok: false, status: 500 }) }), /HTTP 500/);
});
