// Live Cloudinary upload + rangeSource smoke test — run: node live-upload-test.cjs <video.mp4>
// Reads CLOUDINARY_URL from env (cloudinary.env); never prints secrets, only public_id.
require('dotenv').config({ path: 'cloudinary.env', quiet: true });
const { cloudinary } = require('./storage/cloudinary.cjs');
const { rangeSource } = require('./mediaSource.cjs');
const fs = require('fs');

const VIDEO = process.argv[2];
(async () => {
  if (!process.env.CLOUDINARY_URL) { console.error('CLOUDINARY_URL not set'); process.exit(2); }
  if (!VIDEO) { console.error('usage: node live-upload-test.cjs <video.mp4>'); process.exit(2); }
  const size = fs.statSync(VIDEO).size;
  const cld = cloudinary({ url: process.env.CLOUDINARY_URL });

  console.log('1. live upload:', size, 'bytes ...');
  const t0 = Date.now();
  const up = await cld.upload(VIDEO, { folder: 'fb-poster/live-test' });
  console.log('   uploaded in', ((Date.now() - t0) / 1000).toFixed(1) + 's | bytes:', up.bytes, '| match:', up.bytes === size);
  if (up.bytes !== size) throw new Error(`byte mismatch: cloudinary kept ${up.bytes} of ${size}`);
  console.log('   public_id:', up.ref);

  console.log('2. rangeSource over the returned secure_url ...');
  const src = rangeSource({ url: up.url, size: up.bytes });
  await src.open();
  const half = Math.floor(size / 2);
  const remoteA = await src.read(0, half);
  const remoteB = await src.read(half, size - half);
  await src.close();

  const local = fs.readFileSync(VIDEO);
  console.log('   window A bytes-identical:', remoteA.equals(local.subarray(0, half)), `(${remoteA.length} bytes @ offset 0)`);
  console.log('   window B bytes-identical:', remoteB.equals(local.subarray(half)), `(${remoteB.length} bytes @ offset ${half})`);
  if (!remoteA.equals(local.subarray(0, half)) || !remoteB.equals(local.subarray(half))) {
    throw new Error('range read not byte-identical to the local file');
  }

  console.log('3. cleanup: destroying the test asset ...');
  const del = await cld.delete(up.ref);
  console.log('   delete result:', del.result);

  console.log('PASS: live upload + mid-file range streaming + delete all verified');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
