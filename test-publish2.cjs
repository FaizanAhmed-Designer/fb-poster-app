const fs = require('fs');
const userToken = 'EAAPVmozTCIMBScckcDombIQmrKt3118DgNWrZCOp9vCiZAs5PJJ1GLoxkUZAwm021hcKQSa19kn75naPpZB3aCugrqmdC3OgoBADyRp4PrBKt37aEGmTmpJBzpQrQ3bzqZApNZAtuUmknYIqQ6kxe7FSxbbii9gAnW0tqaeyvncZC6aztZCbd1ZBXUqCDVuXHGN3huueN8EZAPajSXY59dxu9L7D5QUuZCXb0JPKZCvQZAhNwslhyeJjnv29XIW4wxu1T7ujMZBXThnRxBCsLfZCkbtf9csa8yLoNcOpceGjAZDZD';
const pageId = '852686814586638';
const filePath = '../public/demo.mp4';
const size = fs.statSync(filePath).size;
const base = `https://graph.facebook.com/v21.0/${pageId}/video_reels`;

fetch(base, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ access_token: userToken, upload_phase: 'start', video_file_size: size })
}).then(r => r.json()).then(start => {
  console.log('START:', JSON.stringify(start, null, 2));
  if (start.upload_url) {
    return fetch(start.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${userToken}`,
        'Content-Type': 'video/mp4',
        Offset: '0',
        'File-Size': String(size),
      },
      body: fs.createReadStream(filePath),
      duplex: 'half',
    }).then(up => up.json()).then(up => console.log('UPLOAD:', JSON.stringify(up, null, 2)));
  }
}).catch(e => console.log('ERR:', e.message));