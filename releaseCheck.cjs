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

// Only published, non-prerelease builds are offered: an end user has no way to tell
// a "nightly" tag from a real release, and installing one would look like corruption.
function parseGitHubRelease(json) {
  if (!json || typeof json !== 'object') return null;
  if (json.draft === true || json.prerelease === true) return null;
  const m = VERSION_TAG.exec(String(json.tag_name || '').trim());
  if (!m) return null;
  const assets = Array.isArray(json.assets) ? json.assets : [];
  const installer = assets.find(a => /^FBPoster-Setup-.*\.exe$/i.test(String(a && a.name || '')));
  return {
    version: m[1],
    notes: typeof json.body === 'string' ? json.body.slice(0, 2000) : '',
    url: (installer && installer.browser_download_url) || json.html_url || '',
    publishedAt: json.published_at || null,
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
  };
}

async function fetchFromStaticFeed({ url, fetchImpl = fetch, timeoutMs = 8000 }) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('update feed URL must be https');
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Update feed said HTTP ${res.status}`);
  return parseStaticFeed(await res.json());
}

module.exports = {
  DEFAULT_REPO_SLUG, VERSION_TAG, isSlug, releasesApiUrl,
  parseGitHubRelease, fetchLatestRelease, parseStaticFeed, fetchFromStaticFeed,
};
