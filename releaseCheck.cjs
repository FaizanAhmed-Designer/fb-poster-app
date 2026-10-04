// GitHub Releases is the update feed the owner chose. Nothing here downloads or
// runs anything — it answers "is there a newer build, and where do I get it", and
// the user runs the installer themselves.

const DEFAULT_REPO_SLUG = process.env.UPDATE_REPO_SLUG || 'innerlightroom-collab/fb-poster-app';
const RELEASE_API = 'https://api.github.com/repos';
const VERSION_TAG = /^v?(\d+\.\d+\.\d+)$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function isSlug(slug) {
  if (typeof slug !== 'string' || !slug) return false;
  const parts = slug.split('/');
  if (parts.length !== 2) return false;
  return parts.every(p => SEGMENT.test(p) && !p.includes('..'));
}

function releasesApiUrl(slug = DEFAULT_REPO_SLUG) {
  if (!isSlug(slug)) throw new Error(`invalid repository slug for the update feed: ${String(slug)}`);
  return `${RELEASE_API}/${slug}/releases/latest`;
}

// A feed may carry how big the installer is and what its sha256 is. Both are
// optional, and both are dropped rather than trusted if they are malformed: a
// half-written hash is worse than none, because the user would compare against it.
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_PLAUSIBLE_BYTES = 2 * 1024 * 1024 * 1024;

function parseIntegrity(json = {}) {
  const raw = Number(json.size);
  const size = Number.isFinite(raw) && raw >= 1 && raw <= MAX_PLAUSIBLE_BYTES ? Math.trunc(raw) : null;
  const sha = String(json.sha256 || '').trim().toLowerCase();
  const name = typeof json.fileName === 'string' ? json.fileName.slice(0, 200) : '';
  return { size, sha256: SHA256_HEX.test(sha) ? sha : null, fileName: /^[\w. +-]+$/.test(name) ? name : '' };
}

// Only published, non-prerelease builds are offered: an end user has no way to tell
// a "nightly" tag from a real release, and installing one would look like corruption.
function parseGitHubRelease(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.draft === true || json.prerelease === true) return null;
  const m = VERSION_TAG.exec(String(json.tag_name || '').trim());
  if (!m) return null;
  const assets = Array.isArray(json.assets) ? json.assets : [];
  const installer = assets.find(a => /^FBPoster-Setup-.*\.exe$/i.test(String(a && a.name || '')));
  // GitHub publishes both on the asset, so the API path needs no extra work from
  // the owner. digest arrived as "sha256:<hex>" and the prefix is not the hash.
  const fromAsset = installer
    ? parseIntegrity({ size: installer.size, sha256: String(installer.digest || '').replace(/^sha256:/i, ''), fileName: installer.name })
    : { size: null, sha256: null, fileName: '' };
  const fallback = parseIntegrity(json);
  return {
    version: m[1],
    notes: typeof json.body === 'string' ? json.body.slice(0, 2000) : '',
    url: (installer && installer.browser_download_url) || json.html_url || '',
    publishedAt: json.published_at || null,
    size: fromAsset.size !== null ? fromAsset.size : fallback.size,
    sha256: fromAsset.sha256 || fallback.sha256,
    fileName: fromAsset.fileName || fallback.fileName,
  };
}

async function fetchLatestRelease({ slug = DEFAULT_REPO_SLUG, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const res = await fetchImpl(releasesApiUrl(slug), {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'fb-poster-app' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GitHub said HTTP ${res.status}`);
  return parseGitHubRelease(await res.json());
}

// A static JSON feed (GitHub Pages, a raw gist, any web server) is the reliable
// path for a desktop app: unauthenticated api.github.com calls are capped at 60
// per hour PER IP, and many users share one carrier NAT address, so the API can
// be permanently unavailable for them through no fault of theirs.
function parseStaticFeed(json) {
  if (!json || typeof json !== 'object') return null;
  const m = VERSION_TAG.exec(String(json.version || '').trim());
  if (!m) return null;
  return {
    version: m[1],
    notes: typeof json.notes === 'string' ? json.notes.slice(0, 2000) : '',
    url: typeof json.url === 'string' ? json.url : '',
    publishedAt: json.publishedAt || null,
    ...parseIntegrity(json),
  };
}

async function fetchFromStaticFeed({ url, fetchImpl = fetch, timeoutMs = 8000 }) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('update feed URL must be https');
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Update feed said HTTP ${res.status}`);
  return parseStaticFeed(await res.json());
}

module.exports = {
  DEFAULT_REPO_SLUG, VERSION_TAG, SHA256_HEX, isSlug, releasesApiUrl, parseIntegrity,
  parseGitHubRelease, fetchLatestRelease, parseStaticFeed, fetchFromStaticFeed,
};
