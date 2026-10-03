const { test } = require('node:test');
const assert = require('node:assert');
const { renderTokenHelp } = require('../public/tokenHelp.js');

// The block is injected once into a static container, never re-rendered, so the
// user's expanded state survives boot(). Purity guards against id/counter churn
// breaking that.
test('renderTokenHelp is pure across calls', () => {
  assert.strictEqual(renderTokenHelp(), renderTokenHelp());
});

test('renderTokenHelp renders exactly one collapsed <details>', () => {
  const html = renderTokenHelp();
  assert.strictEqual(html.match(/<details\b/g).length, 1);
  assert.match(html, /<details(?![^>]*\bopen\b)/);
  assert.match(html, /<summary\b/);
});

test('renderTokenHelp names the scope the app actually requires', () => {
  assert.match(renderTokenHelp(), /pages_manage_posts/);
});

test('renderTokenHelp points at the Graph API Explorer as the token source', () => {
  assert.match(renderTokenHelp(), /Graph API Explorer/i);
});

test('renderTokenHelp warns that the Facebook app must be in Live mode', () => {
  assert.match(renderTokenHelp(), /Live mode/i);
});

test('renderTokenHelp says a user token is accepted', () => {
  assert.match(renderTokenHelp(), /user token/i);
});
