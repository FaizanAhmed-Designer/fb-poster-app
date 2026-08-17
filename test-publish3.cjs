const fs = require('fs');
const pageToken = 'EAAPVmozTCIMBSd6DaHLQ3MwfDaWw9';
const pageId = '852686814586638';
const filePath = '../public/demo.mp4';
const size = fs.statSync(filePath).size;
// Try /videos endpoint instead of /video_reels
const base = `https://graph.facebook.com/v21.0/${pageId}/videos`;

fetch(base, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ access_token: pageToken, upload_phase: 'start', video_file_size: size })
}).then(r => r.json()).then(start => {
  console.log('START:', JSON.stringify(start, null, 2));
  if (start.upload_url) {
    return fetch(start.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${pageToken}`,
        'Content-Type': 'video/mp4',
        Offset: '0',
        'File-Size': String(size),
      },
      body: fs.createReadStream(filePath),
      duplex: 'half',
    }).then(up => up.json()).then(up => console.log('UPLOAD:', JSON.stringify(up, null, 2)));
  }
}).catch(e => console.log('ERR:', e.message));