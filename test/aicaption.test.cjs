const { test } = require('node:test');
const assert = require('node:assert');
const { buildPrompt } = require('../aicaption.cjs');

const TEMPLATE_MARKER = '20 to 25 relevant hashtags';
const CUSTOM = 'Write captions in Urdu, maximum 2 lines, and always end with the word SHUKRIA.';

test('buildPrompt: custom instructions come AFTER the default template (so the AI obeys them)', () => {
  const p = buildPrompt('a sunset timelapse', 'clip01.mp4', CUSTOM);
  const templateIdx = p.indexOf(TEMPLATE_MARKER);
  const customIdx = p.indexOf(CUSTOM);
  assert.ok(templateIdx !== -1, 'template guidance missing');
  assert.ok(customIdx !== -1, 'custom instructions missing');
  assert.ok(customIdx > templateIdx,
    `custom instructions (idx ${customIdx}) must appear after the template (idx ${templateIdx}) so they win`);
});

test('buildPrompt: custom instructions are included verbatim', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  assert.ok(p.includes(CUSTOM));
});

test('buildPrompt: JSON reply format stays after the custom block (parsing must not break)', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  const customIdx = p.indexOf(CUSTOM);
  const jsonIdx = p.indexOf('{"caption"');
  assert.ok(jsonIdx !== -1, 'json shape missing');
  assert.ok(jsonIdx > customIdx, 'json shape must come after custom block');
});

test('buildPrompt: no custom block when customPrompt is empty', () => {
  for (const empty of ['', '   ', null, undefined]) {
    const p = buildPrompt('context', 'file.mp4', empty);
    assert.ok(!/custom instructions from the page owner/i.test(p), `custom block leaked for: ${JSON.stringify(empty)}`);
  }
});

test('buildPrompt: override wording tells the AI custom rules beat the template on conflict', () => {
  const p = buildPrompt('context', 'file.mp4', CUSTOM);
  assert.ok(/override/i.test(p), 'override wording missing');
  assert.ok(/conflict/i.test(p), 'conflict resolution wording missing');
});

test('buildPrompt: override says custom instructions define WHAT to generate (only-hashtags => no caption)', () => {
  const p = buildPrompt('context', 'file.mp4', 'Generate me 5 hashtags related to Animal wild life videos.');
  assert.match(p, /define (exactly )?what to generate/i, 'must tell the AI custom instructions define the whole output');
  assert.match(p, /empty string/i, 'must tell the AI to leave caption empty when owner only asked for hashtags');
});
