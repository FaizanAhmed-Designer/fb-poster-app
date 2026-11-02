// When a file name is already the post.
//
// The owner now writes the caption and its hashtags INTO the file name -
// "Otto_s Frog Chorus Coronation #OttosBadIdeas #FrogChorus.mp4" - so the import must read
// the name instead of inventing a caption for the clip and then overwriting the name that
// carried it. The old import renamed every mp4 to video-N.mp4, which destroyed exactly the
// text this rule exists to keep.
//
// A name with no hashtag in it is NOT a caption. `IMG_2314.mp4` and the
// `tiktok_wildlife7773_2026-08-17` exports are file names, and posting one as the caption of
// a reel is worse than posting nothing and letting the page's caption mode answer.

// A hashtag is a `#` that opens a word: preceded by the start of the name or by whitespace,
// and followed by word characters that include at least one letter. So `#babypanda` counts
// and a bare `#`, or `#3000` on its own, does not.
const HASHTAG = /(?:^|\s)#\w*[a-z]/i;

// Windows forbids a few characters in a file name, so whatever generated these titles wrote
// an apostrophe as `_`. Undoing that one substitution is the whole cleanup - the words, the
// spacing, the em-dashes and the tag order are the owner's and are not touched.
const LETTER_UNDERSCORE = /([A-Za-z])_(?=[A-Za-z])/g;

function captionFromFileName(fileName) {
  const base = String(fileName || '').trim().replace(/\.mp4$/i, '').trim();
  if (!base || !HASHTAG.test(base)) return '';
  return base.replace(LETTER_UNDERSCORE, "$1'");
}

module.exports = { captionFromFileName };
