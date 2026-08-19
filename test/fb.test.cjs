const { test } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { isRateLimit, classifyError, safeJson, publishVideo, CHUNK_SIZE } = require('../fb.cjs');

const FILE = path.join(os.tmpdir(), 'fb-poster-test-video.mp4');
const FULL = CHUNK_SIZE * 2;
fs.writeFileSync(FILE, Buffer.alloc(FULL, 1));

function jsonRes(body, status = 200) {
  return { status, text: async () => JSON.stringify(body) };
}

test('isRateLimit: error code 368 is a rate limit', () => {
  assert.ok(isRateLimit({ code: 368, message: 'An error occurred' }));
});

test('isRateLimit: (#368) in the message is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'User request limit reached. (#368)' }));
});

test('isRateLimit: rate limit text is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You have hit a rate limit. Please try again later.' }));
});

test('isRateLimit: temporarily blocked is a rate limit', () => {
  assert.ok(isRateLimit({ message: 'You are temporarily blocked from posting.' }));
});

test('isRateLimit: other errors are not rate limits', () => {
  assert.ok(!isRateLimit({ code: 100, message: 'Invalid parameter' }));
  assert.ok(!isRateLimit({ code: 190, message: 'Bad token' }));
});

test('isRateLimit: missing/invalid error is not a rate limit', () => {
  assert.ok(!isRateLimit(null));
  assert.ok(!isRateLimit({}));
});

test('classifyError: transient vs permanent', () => {
  assert.strictEqual(classifyError({ code: 190, message: 'bad token' }).transient, false);
  assert.strictEqual(classifyError({ code: 368, message: 'limit' }).transient, true);
  assert.strictEqual(classifyError({ message: 'fetch failed' }).transient, true);
  assert.strictEqual(classifyError(new Error('timeout')).transient, true);
  assert.strictEqual(classifyError({ code: 100, message: 'x', isTransient: true }).transient, true);
});

test('safeJson: non-JSON body becomes {_raw,_status}', async () => {
  const j = await safeJson({ status: 200, text: async () => '<html>gateway error</html>' });
  assert.ok(j._raw.includes('html'));
});

test('fresh publish: start → chunked upload → finish with video_state=PUBLISHED → verify published', async () => {
  const offsets = [];
  const progress = [];
  global.fetch = async (url, opts) => {
    if (url.includes('video_reels') && JSON.parse(opts.body).upload_phase === 'start') {
      return jsonRes({ video_id: 'vid-1', upload_url: 'https://rupload.facebook.com/video-upload/v26.0/vid-1' });
    }
    if (url.includes('/video-upload/')) {
      offsets.push(String(opts.headers.Offset));
      assert.strictEqual(opts.headers['X-Entity-Length'], String(FULL));
      assert.strictEqual(opts.headers['Content-Length'], String(CHUNK_SIZE));
      return jsonRes({ success: true });
    }
    if (url.includes('video_reels')) {
      const b = JSON.parse(opts.body);
      assert.strictEqual(b.video_state, 'PUBLISHED');
      return jsonRes({ success: true, post_id: 'post-1' });
    }
    if (url.includes('fields=status')) {
      return jsonRes({ status: { publishing_phase: { status: 'complete', publish_status: 'published' } } });
    }
    throw new Error('unexpected url ' + url);
  };
  const r = await publishVideo({
    pageId: 'page-1', pageToken: 'tok', filePath: FILE, caption: 'hi',
    verifyTries: 1, verifyDelay: 1,
    onProgress: async (o, v) => progress.push([o, v]),
  });
  assert.strictEqual(r.postId, 'post-1');
  assert.strictEqual(r.publishStatus, 'published');
  assert.deepStrictEqual(offsets, ['0', String(CHUNK_SIZE)]);
  assert.deepStrictEqual(progress, [[CHUNK_SIZE, 'vid-1'], [FULL, 'vid-1']]);
});

test('resume: skips start and upload when session offset == file size', async () => {
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push(url);
    if (url.includes('video_reels')) {
      const b = JSON.parse(opts.body);
      if (b.upload_phase === 'finish') {
        assert.strictEqual(b.video_id, 'vid-9');
        return jsonRes({ success: true, post_id: 'post-9' });
      }
    }
    if (url.includes('fields=status')) return jsonRes({ status: { publishing_phase: { publish_status: 'published' } } });
    throw new Error('should not be called: ' + url);
  };
  const r = await publishVideo({
    pageId: 'p', pageToken: 't', filePath: FILE, caption: '',
    session: { videoId: 'vid-9', offset: FULL, sessionAt: Date.now() },
    verifyTries: 1, verifyDelay: 1,
  });
  assert.strictEqual(r.postId, 'post-9');
  assert.ok(!calls.some(u => u.includes('rupload')));
});

test('OffsetInvalidError: realigns from bytes_transferred and continues', async () => {
  const offsets = [];
  global.fetch = async (url, opts) => {
    if (url.includes('/video-upload/')) {
      const off = Number(opts.headers.Offset);
      offsets.push(off);
      if (off === 0) return jsonRes({ error: { type: 'OffsetInvalidError', message: 'Invalid offset', code: 1363011 } }, 400);
      return jsonRes({ success: true });
    }
    if (url.includes('video_reels') && JSON.parse(opts.body).upload_phase === 'start') {
      return jsonRes({ video_id: 'vid-r', upload_url: 'u' });
    }
    if (url.includes('video_reels')) return jsonRes({ success: true, post_id: 'post-r' });
    if (url.includes('fields=status')) {
      if (global.statusMode === 'realign') {
        global.statusMode = null;
        return jsonRes({ status: { uploading_phase: { status: 'in progress', bytes_transferred: String(CHUNK_SIZE) } } });
      }
      return jsonRes({ status: { publishing_phase: { publish_status: 'published' } } });
    }
    throw new Error('unexpected ' + url);
  };
  global.statusMode = 'realign';
  const r = await publishVideo({ pageId: 'p', pageToken: 't', filePath: FILE, caption: '', verifyTries: 1, verifyDelay: 1 });
  assert.strictEqual(r.postId, 'post-r');
  assert.deepStrictEqual(offsets, [0, CHUNK_SIZE]);
});

test('session older than 1h TTL: starts a fresh session', async () => {
  let startCalls = 0;
  global.fetch = async (url, opts) => {
    if (url.includes('video_reels') && JSON.parse(opts.body).upload_phase === 'start') {
      startCalls += 1;
      return jsonRes({ video_id: 'fresh', upload_url: 'u' });
    }
    if (url.includes('/video-upload/')) return jsonRes({ success: true });
    if (url.includes('video_reels')) return jsonRes({ success: true, post_id: 'p' });
    if (url.includes('fields=status')) return jsonRes({ status: { publishing_phase: { publish_status: 'published' } } });
    throw new Error('unexpected ' + url);
  };
  const r = await publishVideo({
    pageId: 'p', pageToken: 't', filePath: FILE, caption: '',
    session: { videoId: 'old', offset: FULL, sessionAt: Date.now() - 2 * 60 * 60 * 1000 },
    verifyTries: 1, verifyDelay: 1,
  });
  assert.strictEqual(startCalls, 1);
  assert.ok(r.postId);
});

test('draft publish_status: throws DRAFT error', async () => {
  global.fetch = async (url) => {
    if (url.includes('video_reels')) return jsonRes({ success: true, post_id: 'p' });
    if (url.includes('fields=status')) return jsonRes({ status: { publishing_phase: { status: 'complete', publish_status: 'draft' } } });
    throw new Error('unexpected ' + url);
  };
  await assert.rejects(
    publishVideo({ pageId: 'p', pageToken: 't', filePath: FILE, caption: '', session: { videoId: 'v', offset: FULL, sessionAt: Date.now() }, verifyTries: 1, verifyDelay: 1 }),
    e => e.code === 'DRAFT'
  );
});

test('upload chunk network failure: 3 attempts then NETWORK error with offset', async () => {
  let attempts = 0;
  global.fetch = async (url, opts) => {
    if (url.includes('/video-upload/')) {
      attempts += 1;
      throw new TypeError('fetch failed');
    }
    if (url.includes('video_reels')) return jsonRes({ video_id: 'v', upload_url: 'u' });
    throw new Error('unexpected ' + url);
  };
  await assert.rejects(
    publishVideo({ pageId: 'p', pageToken: 't', filePath: FILE, caption: '', verifyTries: 1, verifyDelay: 1 }),
    e => e.code === 'NETWORK' && e.offset === 0 && e.videoId === 'v'
  );
  assert.strictEqual(attempts, 3);
});
