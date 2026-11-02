const test = require('node:test');
const assert = require('node:assert');
const { captionFromFileName } = require('../nameCaption.cjs');

test('a titled file name becomes the caption, with the apostrophe restored', () => {
  assert.equal(
    captionFromFileName('Otto_s Frog Chorus Coronation #OttosBadIdeas #FrogChorus #CartoonComedy.mp4'),
    "Otto's Frog Chorus Coronation #OttosBadIdeas #FrogChorus #CartoonComedy");
  assert.equal(
    captionFromFileName('Panda vs. the Keeper_s Apron #babypanda #pandalove.mp4'),
    "Panda vs. the Keeper's Apron #babypanda #pandalove");
});

test('a name with no hashtag is not a caption', () => {
  assert.equal(captionFromFileName('IMG_2314.mp4'), '');
  assert.equal(captionFromFileName('video-1.mp4'), '');
  assert.equal(captionFromFileName('tiktok_wildlife7773_7623455715214019870.mp4'), '');
  assert.equal(captionFromFileName(''), '');
  assert.equal(captionFromFileName(null), '');
});

test('a bare hash, or a hash with no letters, does not make a caption', () => {
  assert.equal(captionFromFileName('clip #.mp4'), '');
  assert.equal(captionFromFileName('clip #3000.mp4'), '');
  assert.equal(captionFromFileName('in#middle #tag.mp4'), 'in#middle #tag');
});

test('only the apostrophe substitution is rewritten', () => {
  assert.equal(captionFromFileName('The Soup-Nado #SoupNado.mp4'), 'The Soup-Nado #SoupNado');
  assert.equal(captionFromFileName('The Marshmallow 3000 #Marshmallow3000.mp4'), 'The Marshmallow 3000 #Marshmallow3000');
  assert.equal(captionFromFileName('Panda Hops the Stepping Stones (Splash Landing!) #babypanda.mp4'),
    'Panda Hops the Stepping Stones (Splash Landing!) #babypanda');
  assert.equal(captionFromFileName('Four Dogs vs One Hare — Golden Hour #WildRun.mp4'),
    'Four Dogs vs One Hare — Golden Hour #WildRun');
  assert.equal(captionFromFileName('Otto_s Sky-Hook Hoist #Pulley.mp4'), "Otto's Sky-Hook Hoist #Pulley");
});

test('the extension is stripped whatever its case, and the name is trimmed', () => {
  assert.equal(captionFromFileName('Otto_s Toy Train #ToyTrain.MP4'), "Otto's Toy Train #ToyTrain");
  assert.equal(captionFromFileName('  Otto_s Toy Train #ToyTrain.mp4  '), "Otto's Toy Train #ToyTrain");
  assert.equal(captionFromFileName('Otto_s Toy Train #ToyTrain'), "Otto's Toy Train #ToyTrain");
});

test('a name that is only a tag still yields a caption, and mp4 inside a title survives', () => {
  assert.equal(captionFromFileName('#justAtag.mp4'), '#justAtag');
  assert.equal(captionFromFileName('Otto_s mp4 machine #tag.mp4'), "Otto's mp4 machine #tag");
});
