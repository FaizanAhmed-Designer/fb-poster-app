// Where the bytes of a queued video come from.
//
// Facebook's reels upload is a resumable byte pump: the start phase reserves
// `video_file_size`, then 8 MB chunks are POSTed to rupload.facebook.com with an `Offset`
// header, and a failed chunk is retried from the offset Facebook reports. Nothing in that
// protocol cares where the bytes come from - only that they are the right bytes in the
// right order and that the total length was told to Facebook up front.
//
// So a hosted run does not need Facebook to fetch a URL (a premise this repo never
// exercised). It needs a second implementation of three calls. Local mode keeps
// fs.openSync/readSync/closeSync exactly as it always did.

const fs = require('fs');

// http(s) is the whole distinction: a path can be opened, a URL cannot.
function isRemote(ref) {
  const s = String(ref || '').trim().toLowerCase();
  return s.startsWith('http://') || s.startsWith('https://');
}

function fileSource(filePath, f = fs) {
  let fd = null;
  return {
    kind: 'file',
    ref: String(filePath),
    size: f.statSync(filePath).size,
    open() {
      if (fd === null) fd = f.openSync(filePath, 'r');
    },
    read(offset, len) {
      if (fd === null) throw new Error(`fileSource is not open: ${filePath}`);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = f.readSync(fd, buf, 0, len, offset);
      // A short read is the last chunk of the file. Handing Facebook a padded buffer
      // would advance the offset past the real bytes.
      return bytesRead === len ? buf : buf.subarray(0, bytesRead);
    },
    close() {
      if (fd !== null) { const h = fd; fd = null; f.closeSync(h); }
    },
  };
}

// A remote asset read a window at a time over HTTP Range. Everything here exists because
// a wrong byte in a reel is not an error Facebook reports - it publishes the corruption.
async function httpRange(url, offset, len, size, fetchFn) {
  const res = await fetchFn(url, { headers: { Range: `bytes=${offset}-${offset + len - 1}` } });
  const total = (h) => (h && typeof h.get === 'function' ? h.get('content-range') : null);
  const contentRange = total(res.headers);

  if (res.status === 416) {
    throw Object.assign(new Error(`source refused the range past ${offset} (416 unsatisfiable) - the asset is smaller than the queue says`), { code: 'RANGE_416' });
  }
  if (res.status !== 206) {
    // 200 means the server ignored Range and is sending the whole file from byte 0.
    // Uploading that as chunk N would splice the head of the video into the middle of it.
    throw Object.assign(new Error(`source did not honour a Range request (HTTP ${res.status}, expected 206)`), { code: 'RANGE_IGNORED' });
  }
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(contentRange || ''));
  if (!m) {
    throw Object.assign(new Error(`206 without a readable Content-Range header: ${contentRange || 'missing'}`), { code: 'RANGE_HEADER' });
  }
  const start = Number(m[1]); const end = Number(m[2]); const declaredTotal = Number(m[3]);
  if (start !== offset) {
    throw Object.assign(new Error(`source returned bytes starting at ${start}, asked for ${offset}`), { code: 'RANGE_OFFSET' });
  }
  if (Number.isFinite(declaredTotal) && declaredTotal !== size) {
    // The start phase already told Facebook `size`. A different total here means the asset
    // was replaced or truncated between then and now, and every offset would be wrong.
    throw Object.assign(new Error(`source length changed: queue says ${size} bytes, server says ${declaredTotal}`), { code: 'RANGE_SIZE' });
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > (end - start + 1)) {
    throw Object.assign(new Error(`source sent ${body.length} bytes for a ${end - start + 1} byte window`), { code: 'RANGE_LENGTH' });
  }
  return body;
}

function rangeSource({ url, size, fetchFn = fetch, timeoutMs = 120_000 }) {
  const bytes = Number(size);
  if (!isRemote(url)) throw new Error(`rangeSource needs an http(s) url, got: ${String(url).slice(0, 80)}`);
  if (!Number.isFinite(bytes) || bytes <= 0) throw new Error(`rangeSource needs the asset size in bytes, got: ${String(size)}`);
  const signed = String(url);
  const get = (u, opts) => fetchFn(u, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  return {
    kind: 'remote',
    ref: signed,
    size: bytes,
    open() {},
    async read(offset, len) {
      const want = Math.min(len, Math.max(0, bytes - offset));
      if (want <= 0) return Buffer.alloc(0);
      return httpRange(signed, offset, want, bytes, get);
    },
    close() {},
  };
}

// The pump is written once against these three calls; who opens a file descriptor and who
// sends a header is nobody else's business.
function sourceFor(row, opts = {}) {
  const ref = String((opts.ref === undefined ? row && row.file_path : opts.ref) || '');
  if (isRemote(ref)) {
    return rangeSource({ url: ref, size: (opts.size ?? row?.file_size) || 0, fetchFn: opts.fetchFn, timeoutMs: opts.timeoutMs });
  }
  return fileSource(ref, opts.fs || fs);
}

// What may be concluded about a row before an upload session is opened at Facebook.
// Returning a sentence rather than throwing keeps the scheduler's failure classification
// (park vs retry) where it belongs, and makes the two rules testable without a disk.
function rowProblem(row, exists) {
  const ref = String((row && row.file_path) || '');
  if (isRemote(ref)) {
    // The start phase reserves this many bytes. A row that does not know its own length
    // cannot be streamed, and discovering that mid-upload is worse than saying so here.
    return Number(row && row.file_size) > 0 ? null : 'remote video has no recorded size in bytes';
  }
  if (!ref) return 'video file not found';
  // A desktop row whose file vanished is the user's own folder moving - the one case where
  // "file not found" is a real answer and the row should be parked.
  return exists(ref) ? null : 'video file not found';
}

module.exports = { isRemote, fileSource, rangeSource, sourceFor, rowProblem };
