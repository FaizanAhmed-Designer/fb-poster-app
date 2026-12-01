// The word classes both halves of the free caption need: the reader, deciding whether a line of
// on-screen text is a complete phrase or a sentence cut in half by the frame edge, and the writer,
// deciding which words may become a hashtag.
//
// It is a module rather than a list in each file because the two of them disagreeing is invisible:
// the reader would happily hand over "It Originates From" and the writer would happily tag it
// #from, and every test on either side would still pass. That pair of mistakes is what this file
// exists to prevent, and it was seen in the owner's own queue on 2026-10-09.
const ARTICLES = new Set(['a', 'an', 'the']);

// Words that carry meaning only in relation to the words around them. At either end of a short
// on-screen phrase, they say the phrase is not the whole thought.
const FUNCTION_WORDS = new Set([
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'it', 'its',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'there', 'here', 'who', 'whom',
  'which', 'what', 'when', 'where', 'why', 'how',
  'and', 'or', 'nor', 'but', 'so', 'yet', 'if', 'then', 'than', 'because', 'although', 'though',
  'while', 'when', 'as', 'until', 'since', 'after', 'before',
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'over', 'under',
  'about', 'against', 'between', 'through', 'during', 'upon', 'per', 'via', 'like',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'have', 'has',
  'had', 'will', 'would', 'can', 'could', 'shall', 'should', 'may', 'might', 'must',
  'not', 'no', 'yes', 'very', 'too', 'also', 'just', 'more', 'most', 'much', 'many', 'some',
  'any', 'each', 'every', 'both', 'few', 'all', 'own', 'same', 'such', 'only', 'even',
  'up', 'down', 'out', 'off', 'again', 'further', 'once', 'ever', 'never', 'still', 'yet',
]);

// Words from the set above that may legitimately OPEN a phrase, because they modify what follows
// rather than lean on it: "Most spectacular pheasants" is a complete title, and treating "most" like
// "from" threw away a real subject from the owner's own video.
const PHRASE_OPENERS = new Set([
  'very', 'too', 'also', 'just', 'more', 'most', 'much', 'many', 'few', 'some', 'any', 'each',
  'every', 'both', 'all', 'own', 'same', 'such', 'only', 'even', 'never', 'ever', 'still',
  'not', 'no', 'another', 'other', 'new', 'old', 'better', 'best', 'top',
]);

const isArticle = (w) => ARTICLES.has(String(w || '').toLowerCase());
const isFunctionWord = (w) => FUNCTION_WORDS.has(String(w || '').toLowerCase());

// A phrase reads as complete when neither end leans on the words around it. An article may open a
// phrase ("A stuffed animal") but may not close one, and a trailing preposition is the clearest
// sign the rest of the sentence is in the next frame.
function isCompletePhrase(tokens) {
  const words = (Array.isArray(tokens) ? tokens : [])
    .map((w) => String(w || '').toLowerCase())
    .filter((w) => /[a-z']{2,}/.test(w));
  if (!words.length) return false;
  const first = words[0];
  const last = words[words.length - 1];
  if (isFunctionWord(first) && !isArticle(first) && !PHRASE_OPENERS.has(first)) return false;
  if (isFunctionWord(last)) return false;
  return true;
}

module.exports = { ARTICLES, FUNCTION_WORDS, PHRASE_OPENERS, isArticle, isFunctionWord, isCompletePhrase };
