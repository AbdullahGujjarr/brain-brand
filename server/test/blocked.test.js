import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.MONGODB_URI ||= 'mongodb://localhost/test';
process.env.JWT_SECRET ||= 'test-secret';

const { AiError, BLOCKED_MESSAGE, isRefusal, isRefusalText } = await import('../src/gemini.js');
const { generateScene } = await import('../src/engine.js');

const GEMINI_REFUSAL = 'I cannot fulfill this request. The dialogue and scene directed involve explicit sexual harassment and incestuous themes, which violate safety policies regarding sexually explicit and non-consensual sexual content.';
const blocked = () => new AiError(BLOCKED_MESSAGE, 422, { blocked: true });
const scene = { heading: 'Rain on the roof', beats: [{ type: 'narration', speaker: '', text: 'Zara waits.' }] };

test('spots the refusal Gemini actually sent', () => {
  assert.equal(isRefusalText(GEMINI_REFUSAL), true);
  assert.equal(isRefusal({ heading: 'x', beats: [{ type: 'narration', speaker: '', text: GEMINI_REFUSAL }] }), true);
  assert.equal(isRefusal({ heading: 'x', beats: [{ type: 'dialogue', speaker: 'Ali', text: GEMINI_REFUSAL }] }), true);
});

test('ordinary story lines are not refusals', () => {
  for (const line of [
    "I can't help with this request, Ali. Not tonight.",
    'I will not write your name in the ledger.',
    'I cannot fulfil that promise. Our family guidelines forbid it.',
    'The safety of the city depends on you.',
  ]) assert.equal(isRefusalText(line), false, line);
  assert.equal(isRefusal(scene), false);
});

test('a normal scene is returned untouched with one call', async () => {
  const calls = [];
  const result = await generateScene({ prompt: 'P' }, async (r) => (calls.push(r), scene));
  assert.equal(result, scene);
  assert.equal(calls.length, 1);
});

test('a blocked scene is retried once, toned down', async () => {
  const calls = [];
  const result = await generateScene({ prompt: 'P', mature: true }, async (r) => {
    calls.push(r);
    if (calls.length === 1) throw blocked();
    return scene;
  });
  assert.equal(result, scene);
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /^P\n\nRETRY:/);
  assert.match(calls[1].prompt, /implied rather than described/);
  assert.equal(calls[1].mature, true);
});

test('blocked twice gives one clear message', async () => {
  let calls = 0;
  await assert.rejects(
    generateScene({ prompt: 'P' }, async () => { calls += 1; throw blocked(); }),
    (err) => err.status === 422 && err.message === BLOCKED_MESSAGE,
  );
  assert.equal(calls, 2);
});

test('busy or quota errors are not retried as blocks', async () => {
  let calls = 0;
  await assert.rejects(
    generateScene({ prompt: 'P' }, async () => { calls += 1; throw new AiError('busy', 503); }),
    /busy/,
  );
  assert.equal(calls, 1);
});

const { generateOrSteer } = await import('../src/engine.js');

test('steering: a normal scene is not steered', async () => {
  const out = await generateOrSteer({ prompt: 'P' }, () => 'STEER', async () => scene);
  assert.deepEqual(out, { result: scene, steered: false });
});

test('steering: blocked twice takes the story another way without the direction', async () => {
  const prompts = [];
  const out = await generateOrSteer({ prompt: 'P', mature: true }, () => 'S', async (r) => {
    prompts.push(r.prompt);
    if (prompts.length <= 2) throw blocked();
    return scene;
  });
  assert.deepEqual(out, { result: scene, steered: true });
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2], 'S');
});

test('steering off: blocked twice shows the message', async () => {
  await assert.rejects(
    generateOrSteer({ prompt: 'P' }, null, async () => { throw blocked(); }),
    (err) => err.message === BLOCKED_MESSAGE,
  );
});

test('steering: busy errors are not steered', async () => {
  let calls = 0;
  await assert.rejects(
    generateOrSteer({ prompt: 'P' }, () => 'S', async () => { calls += 1; throw new AiError('busy', 503); }),
    /busy/,
  );
  assert.equal(calls, 1);
});

test('the steer prompt leaves the blocked direction out', async () => {
  const { buildTurnPrompt, STEER_NOTE } = await import('../src/prompts.js');
  const prompt = buildTurnPrompt({
    story: { premise: 'A feud', freedom: 'balanced', chapter: 2, crowd: 'some', length: 'medium' },
    characters: [],
    recentTurns: [],
    mode: 'continue',
    input: '',
  });
  assert.doesNotMatch(prompt, /BLOCKED DIRECTION TEXT/);
  assert.match(STEER_NOTE, /different direction/);
  assert.match(prompt, /Continue the story yourself/);
});
