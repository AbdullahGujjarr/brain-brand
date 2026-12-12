import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.MONGODB_URI ||= 'mongodb://localhost/test';
process.env.JWT_SECRET ||= 'test-secret';

const { AiError, BLOCKED_MESSAGE, isRefusal, isRefusalText } = await import('../src/gemini.js');
const { firstUnblocked, sceneAttempts } = await import('../src/engine.js');
const { buildSteerPrompt, systemPrompt } = await import('../src/prompts.js');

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

const request = { system: systemPrompt(true), prompt: 'FULL STORY', mature: true };
const ladder = (steer = true) => sceneAttempts({ request, steer, steerPrompt: (bare) => (bare ? 'BARE' : 'OUTLINE') });
// gen that blocks the first n calls, recording what it was sent.
const blockFirst = (n, sent) => async (r) => {
  sent.push(r);
  if (sent.length <= n) throw blocked();
  return scene;
};

test('ladder: a normal scene is written as directed, in one call', async () => {
  const sent = [];
  const { result, attempt } = await firstUnblocked(ladder(), blockFirst(0, sent));
  assert.equal(result, scene);
  assert.equal(sent.length, 1);
  assert.equal(attempt.steered, undefined);
  assert.equal(sent[0].system, systemPrompt(true));
});

test('ladder: the toned-down retry drops the Mature rules but keeps filters off', async () => {
  const sent = [];
  const { attempt } = await firstUnblocked(ladder(), blockFirst(1, sent));
  assert.equal(attempt.label, 'toned down');
  assert.equal(sent[1].system, systemPrompt(false));
  assert.match(sent[1].prompt, /^FULL STORY\n\nRETRY:/);
  assert.equal(sent[1].mature, true);
});

test('ladder: steered attempts send only the outline, then the bare outline', async () => {
  let sent = [];
  let out = await firstUnblocked(ladder(), blockFirst(2, sent));
  assert.equal(out.attempt.steered, true);
  assert.equal(sent[2].prompt, 'OUTLINE');
  sent = [];
  out = await firstUnblocked(ladder(), blockFirst(3, sent));
  assert.equal(out.attempt.steered, true);
  assert.equal(sent[3].prompt, 'BARE');
  assert.equal(sent[3].system, systemPrompt(false));
});

test('ladder: all blocked gives one clear message', async () => {
  const sent = [];
  await assert.rejects(firstUnblocked(ladder(), blockFirst(99, sent)), (err) => err.message === BLOCKED_MESSAGE);
  assert.equal(sent.length, 4);
});

test('ladder: steering off stops after the toned-down retry', async () => {
  const sent = [];
  await assert.rejects(firstUnblocked(ladder(false), blockFirst(99, sent)), (err) => err.message === BLOCKED_MESSAGE);
  assert.equal(sent.length, 2);
});

test('ladder: busy errors stop straight away', async () => {
  let calls = 0;
  await assert.rejects(
    firstUnblocked(ladder(), async () => { calls += 1; throw new AiError('busy', 503); }),
    /busy/,
  );
  assert.equal(calls, 1);
});

test('steer prompt holds only an outline of the story', () => {
  const story = { premise: 'SECRET PREMISE', genre: 'Drama', setting: 'Lahore', chapter: 3, crowd: 'some', length: 'medium', memory: 'SECRET MEMORY' };
  const characters = [{ name: 'Zara', role: 'fighter', status: 'active', faction: '', motive: 'SECRET MOTIVE', secret: 'SECRET', description: 'SECRET LOOKS' }];
  const recentTurns = [{ heading: 'Rain on the roof', situation: 'Zara waits on the roof.', input: 'SECRET DIRECTION', beats: [{ type: 'narration', text: 'SECRET BEAT' }] }];
  const outline = buildSteerPrompt({ story, characters, recentTurns, mode: 'continue' });
  const bare = buildSteerPrompt({ story, characters, recentTurns, mode: 'continue', bare: true });
  for (const p of [outline, bare]) {
    assert.doesNotMatch(p, /SECRET/);
    assert.match(p, /Zara, fighter/);
    assert.match(p, /Rain on the roof/);
    assert.match(p, /STEER:/);
  }
  assert.match(outline, /Zara waits on the roof/);
  assert.doesNotMatch(bare, /Zara waits on the roof/);
});

test('steered scenes keep openings, chapters and endings, and continue otherwise', async () => {
  const { steerModeFor } = await import('../src/engine.js');
  assert.equal(steerModeFor('opening'), 'opening');
  assert.equal(steerModeFor('chapter'), 'chapter');
  assert.equal(steerModeFor('ending'), 'ending');
  for (const m of ['direct', 'speak', 'continue']) assert.equal(steerModeFor(m), 'continue');
});

test('ladder: the direction with an outline comes after toned down and before steering', async () => {
  const attempts = sceneAttempts({ request, steer: true, steerPrompt: () => 'S', outlinePrompt: () => 'DIRECTION + OUTLINE' });
  assert.deepEqual(attempts.map((a) => a.label), ['as directed', 'toned down', 'direction with outline', 'steered, outline', 'steered, bare outline']);
  const sent = [];
  const { attempt } = await firstUnblocked(attempts, blockFirst(2, sent));
  assert.equal(attempt.label, 'direction with outline');
  assert.equal(attempt.steered, undefined);
  assert.equal(sent[2].prompt, 'DIRECTION + OUTLINE');
  assert.equal(sent[2].system, systemPrompt(true));
});

test('direction-with-outline prompt has the user\'s words but no saved story text', async () => {
  const { buildOutlinePrompt } = await import('../src/prompts.js');
  const story = { premise: 'SECRET PREMISE', genre: 'Drama', setting: 'Lahore', chapter: 7, crowd: 'some', length: 'medium', memory: 'SECRET MEMORY' };
  const characters = [{ name: 'Hamid', role: 'husband', status: 'active', faction: '', motive: 'SECRET MOTIVE', secret: 'SECRET' }];
  const recentTurns = [{ heading: 'Kitchen ka saya', situation: 'Aisha aur Silva kitchen mein hain.', input: 'SECRET OLD DIRECTION', beats: [{ type: 'narration', text: 'SECRET BEAT' }] }];
  const p = buildOutlinePrompt({ story, characters, recentTurns, mode: 'direct', input: 'Hamid ghr agga' });
  assert.doesNotMatch(p, /SECRET/);
  assert.match(p, /Hamid ghr agga/);
  assert.match(p, /Hamid, husband/);
  assert.match(p, /Aisha aur Silva kitchen mein hain/);
  assert.match(p, /OUTLINE ONLY/);
  assert.doesNotMatch(p, /STEER:/);
});

const { aiView, hiddenTurn, hideBlockedParts } = await import('../src/engine.js');

const fakeStory = () => ({
  _id: 's1',
  premise: 'BAD premise',
  memory: 'fine memory',
  chapterRecaps: [{ chapter: 1, summary: 'fine recap' }],
  aiHidden: {},
});
const turnA = () => ({ _id: 'a', input: 'fine', beats: [{ type: 'narration', text: 'fine scene' }] });
const turnB = () => ({ _id: 'b', input: 'BAD direction', beats: [{ type: 'narration', text: 'x' }] });
const cast = [{ _id: 'c1', name: 'Hamid', role: 'husband', status: 'active', relationships: [], power: 40, reputation: 0, kills: 0 }];

test('hiding: only the parts Gemini blocks on their own are hidden and saved', async () => {
  const story = fakeStory();
  const turns = [turnA(), turnB()];
  const saved = [];
  const labels = await hideBlockedParts(
    { story, characters: cast, recentTurns: turns },
    async (text) => /BAD/.test(text),
    async (...args) => saved.push(args),
  );
  assert.deepEqual(labels, ['premise', 'scene']);
  assert.deepEqual(saved, [['s1', ['premise'], ['b']]]);
  assert.equal(story.aiHidden.premise, true);
  assert.equal(turns[1].hiddenFromAi, true);
  assert.equal(turns[0].hiddenFromAi, undefined);
});

test('hiding: a busy Gemini stops the check without hiding anything wrongly', async () => {
  const story = fakeStory();
  const saved = [];
  const labels = await hideBlockedParts(
    { story, characters: cast, recentTurns: [turnB()] },
    async () => null,
    async (...args) => saved.push(args),
  );
  assert.deepEqual(labels, []);
  assert.deepEqual(saved, [['s1', [], []]]);
});

test('the AI view leaves hidden parts out and keeps the rest', () => {
  const story = { ...fakeStory(), aiHidden: { premise: true, memory: false, recaps: true } };
  const view = aiView(story);
  assert.equal(view.premise, '');
  assert.equal(view.memory, 'fine memory');
  assert.deepEqual(view.chapterRecaps, []);
  assert.equal(story.premise, 'BAD premise');
});

test('hidden scenes and saved refusals are not shown to the AI', () => {
  assert.equal(hiddenTurn({ hiddenFromAi: true, beats: [] }), true);
  assert.equal(hiddenTurn({ beats: [{ type: 'narration', text: GEMINI_REFUSAL }] }), true);
  assert.equal(hiddenTurn(turnA()), false);
});

test('the scene prompt has no premise line when the premise is hidden, and a light cast when asked', async () => {
  const { buildTurnPrompt } = await import('../src/prompts.js');
  const base = { story: { ...aiView({ ...fakeStory(), aiHidden: { premise: true } }), freedom: 'balanced', chapter: 2, crowd: 'some', length: 'medium' }, characters: cast.map((c) => ({ ...c, motive: 'SECRET MOTIVE' })), recentTurns: [], mode: 'direct', input: 'Hamid ghr agga' };
  const p = buildTurnPrompt({ ...base, lightCast: true });
  assert.doesNotMatch(p, /PREMISE|BAD/);
  assert.doesNotMatch(p, /SECRET MOTIVE/);
  assert.match(p, /Hamid ghr agga/);
  assert.match(buildTurnPrompt(base), /SECRET MOTIVE/);
});
