const { test } = require('node:test');
const assert = require('node:assert');

process.env.TOKEN_ENC_KEY = 'a'.repeat(64);
const { encrypt, decrypt } = require('../vault.cjs');

test('vault: encrypt then decrypt returns original', () => {
  const secret = 'EAAB_super_secret_page_token_12345';
  const box = encrypt(secret);
  assert.ok(box.cipher && box.iv && box.tag);
  assert.notStrictEqual(box.cipher, secret);
  assert.strictEqual(decrypt(box), secret);
});

test('vault: unique IV per encryption', () => {
  const a = encrypt('same-value');
  const b = encrypt('same-value');
  assert.notStrictEqual(a.iv, b.iv);
  assert.notStrictEqual(a.cipher, b.cipher);
  assert.strictEqual(decrypt(a), 'same-value');
  assert.strictEqual(decrypt(b), 'same-value');
});

test('vault: tampered ciphertext fails auth (GCM)', () => {
  const box = encrypt('secret');
  const bad = Buffer.from(box.cipher, 'base64');
  bad[0] ^= 0xff;
  assert.throws(() => decrypt({ ...box, cipher: bad.toString('base64') }));
});

test('vault: rejects invalid key length', () => {
  const saved = process.env.TOKEN_ENC_KEY;
  process.env.TOKEN_ENC_KEY = 'tooshort';
  assert.throws(() => encrypt('x'), /64 hex/);
  process.env.TOKEN_ENC_KEY = saved;
});
