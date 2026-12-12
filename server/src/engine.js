import { Character, Story, Turn } from './models.js';
import { AiError, BLOCKED_MESSAGE, generate, isRefusal, probeBlocked, recapSchema, turnSchema } from './gemini.js';
import { applyGameResult, findCharacter, namedIn, startingStats } from './game.js';
import { SOFTER_RETRY, MATURE_NOTE, buildOutlinePrompt, buildSteerPrompt, castBlock, MEMORY_SYSTEM, RECAP_SYSTEM, systemPrompt, buildMemoryPrompt, buildRecapPrompt, buildTurnPrompt, turnToText } from './prompts.js';

const COLORS = ['#b4532a', '#2f6f73', '#7a4a9e', '#3f7d3a', '#b0304a', '#2d5fa8', '#a67a12', '#8a5a44', '#c2407e', '#4b6b8a'];
const RECENT_TURNS = 14; // scenes sent word for word
const FOLD_BATCH = 8; // scenes folded into memory at a time
const LOCK_MS = 3 * 60 * 1000;
const CHAPTER_WRAP = 9; // scenes before the AI is asked to close the chapter
const CHAPTER_MIN = 5; // the AI cannot end a chapter sooner than this
const CHAPTER_MAX = 14; // scenes after which a chapter always ends

export { findCharacter, setRelationship } from './game.js';

export const nextColor = (count) => COLORS[count % COLORS.length];

/** Stops two generations running on one story at once, for example after a double tap. */
export async function lockStory(storyId, ownerId) {
  const story = await Story.findOneAndUpdate(
    {
      _id: storyId,
      owner: ownerId,
      $or: [{ generatingSince: null }, { generatingSince: { $lt: new Date(Date.now() - LOCK_MS) } }],
    },
    { generatingSince: new Date() },
    { new: true },
  );
  if (story) return story;
  const exists = await Story.exists({ _id: storyId, owner: ownerId });
  throw new AiError(exists ? 'The AI is still writing this story.' : 'Story not found.', exists ? 409 : 404);
}

export const unlockStory = (storyId) => Story.updateOne({ _id: storyId }, { generatingSince: null });

const SNAPSHOT_FIELDS = ['status', 'faction', 'motive', 'role', 'power', 'reputation', 'alignment', 'title', 'kills', 'villainsSlain', 'concealed', 'secretRevealed'];

const snapshot = (c) => ({
  character: c._id,
  ...Object.fromEntries(SNAPSHOT_FIELDS.map((key) => [key, c[key]])),
  history: c.history.map((h) => ({ chapter: h.chapter, text: h.text })),
  relationships: c.relationships.map((r) => ({ target: r.target, type: r.type, label: r.label, score: r.score })),
});

/** Stores a chapter title by chapter number. Chapter 1 sits at position 0. */
export function setChapterTitle(story, chapter, title) {
  const titles = [...story.chapterTitles];
  while (titles.length < chapter) titles.push('');
  titles[chapter - 1] = title;
  story.chapterTitles = titles;
}

/** Saves one AI scene: new cast, changed bonds and beats, plus the data needed to undo it. */
async function applyResult({ story, characters, result, base, inScene }) {
  const before = new Map();
  const touch = (c) => {
    if (!c.isNew && !before.has(String(c._id))) before.set(String(c._id), snapshot(c));
  };
  const created = [];
  const addCharacter = (data) => {
    const c = new Character({
      story: story._id,
      name: String(data.name).trim().slice(0, 80),
      role: data.role || '',
      description: data.description || '',
      personality: data.personality || '',
      motive: data.motive || '',
      faction: data.faction || '',
      control: data.isUser ? 'user' : 'ai',
      ...startingStats(data),
      color: nextColor(characters.length),
      source: 'ai',
    });
    characters.push(c);
    created.push(c);
    return c;
  };

  for (const data of result.newCharacters ?? []) {
    if (!data?.name?.trim() || !inScene(data.name)) continue;
    const existing = findCharacter(characters, data.name);
    if (!existing) {
      addCharacter(data);
    } else if (base.mode === 'opening') {
      // Characters the user added by hand get their stats from the opening too.
      Object.assign(existing, startingStats(data));
      for (const field of ['role', 'description', 'personality', 'motive', 'faction']) {
        existing[field] ||= data[field] ?? '';
      }
    }
  }

  const beats = [];
  for (const b of result.beats ?? []) {
    let text = String(b.text || '').trim();
    if (!text) continue;
    if (b.type === 'crowd') {
      if (story.crowd !== 'off') beats.push({ type: 'crowd', speaker: String(b.speaker || 'A voice').trim().slice(0, 40), text });
      continue;
    }
    let speaker = b.speaker?.trim() ?? '';
    // Smaller models sometimes write "Ali: words" instead of filling in the speaker.
    const prefix = !speaker && b.type !== 'narration' && /^([^:\n]{1,40}):\s+(.+)$/s.exec(text);
    if (prefix && findCharacter(characters, prefix[1])) [, speaker, text] = prefix;
    // The user chose who is in this scene, so lines from anyone else are dropped.
    if (b.type !== 'narration' && speaker && !inScene(speaker)) continue;
    // The dead stay silent unless the user brings them back.
    const known = speaker && findCharacter(characters, speaker);
    if (b.type !== 'narration' && known?.status === 'dead' && !namedIn(base.input, known.name)) continue;

    let character = null;
    if (b.type !== 'narration' && speaker) {
      character = findCharacter(characters, speaker) ?? addCharacter({ name: speaker, role: 'Minor character', power: 25 });
    }
    // A line with no known speaker still reads correctly as narration.
    if (!character && b.type === 'dialogue') text = `"${text}"`;
    beats.push({
      type: character ? b.type : 'narration',
      speaker: character?.name ?? '',
      character: character?._id ?? null,
      text,
    });
  }
  if (!beats.length) throw new AiError('The AI returned an empty scene. Please try again.', 503);

  const effects = applyGameResult({ result, characters, inScene, touch, input: base.input, chapter: story.chapter });

  await Promise.all(characters.filter((c) => c.isNew || c.isModified()).map((c) => c.save()));

  const turn = await Turn.create({
    ...base,
    story: story._id,
    index: story.nextIndex,
    chapter: story.chapter,
    heading: String(result.heading ?? '').trim().slice(0, 80),
    situation: String(result.situation ?? '').trim().slice(0, 600),
    beats,
    effects,
    suggestions: (result.suggestions ?? []).slice(0, 3),
    createdCharacters: created.map((c) => c._id),
    before: [...before.values()],
  });
  return turn;
}

/**
 * Decides who may act in a scene. With nobody chosen, everyone may. Otherwise only
 * the chosen characters may, plus anyone the user names in their own direction.
 */
export function sceneFilter(chosen, input) {
  if (!chosen.length) return () => true;
  return (name) => Boolean(findCharacter(chosen, name)) || namedIn(input, name);
}

/** Adds the summary shown at the end of a chapter. A failure here must not lose the scene. */
async function writeRecap(story, chapter) {
  try {
    const turns = (await Turn.find({ story: story._id, chapter }).sort('index').lean()).filter((t) => !hiddenTurn(t));
    if (!turns.length) return;
    const recap = await generate({
      system: story.mature ? `${RECAP_SYSTEM} ${MATURE_NOTE}` : RECAP_SYSTEM,
      prompt: buildRecapPrompt(turns),
      schema: recapSchema,
      temperature: 0.4,
      mature: Boolean(story.mature),
    });
    story.chapterRecaps = [
      ...story.chapterRecaps.filter((r) => r.chapter !== chapter),
      { chapter, summary: String(recap.summary ?? '').trim(), moments: (recap.moments ?? []).slice(0, 3) },
    ];
  } catch (err) {
    console.error('Chapter recap failed:', err.message);
  }
}

// Openings, chapters and endings stay what they are when steered; everything else continues the story.
const STEERED_MODE = { opening: 'opening', chapter: 'chapter', ending: 'ending' };
export const steerModeFor = (mode) => STEERED_MODE[mode] ?? 'continue';

/**
 * Tries each attempt in order until one is not blocked. Only a block moves on to the next
 * attempt; busy, quota or key errors stop straight away. Returns the result and which attempt worked.
 */
export async function firstUnblocked(attempts, gen = generate) {
  let input = false;
  for (const attempt of attempts) {
    try {
      return { result: await gen(attempt.request), attempt };
    } catch (err) {
      if (!err?.blocked) throw err;
      input ||= Boolean(err.input);
      console.warn(`Scene attempt "${attempt.label}" blocked (${err.reason || 'no reason given'}).`);
    }
  }
  throw new AiError(BLOCKED_MESSAGE, 422, { blocked: true, input });
}

/**
 * The ladder for one scene: as directed, then toned down with the standard rules, then the
 * user's direction with only an outline of the story (when the saved story text is what gets
 * blocked), then (if steering is on) a new direction from an outline, then from a bare outline.
 * Each step sends Gemini less of the text that may be getting the request blocked.
 */
export function sceneAttempts({ request, steer, steerPrompt, outlinePrompt = null }) {
  const calm = { ...request, system: systemPrompt(false) };
  const attempts = [
    { label: 'as directed', request },
    { label: 'toned down', request: { ...calm, prompt: `${request.prompt}\n\n${SOFTER_RETRY}` } },
  ];
  if (outlinePrompt) attempts.push({ label: 'direction with outline', request: { ...request, prompt: outlinePrompt() } });
  if (steer) {
    attempts.push(
      { label: 'steered, outline', steered: true, request: { ...calm, prompt: steerPrompt(false) } },
      { label: 'steered, bare outline', steered: true, request: { ...calm, prompt: steerPrompt(true) } },
    );
  }
  return attempts;
}

/** True for saved scenes the AI must not see: ones Google blocks, and refusals saved before they were caught. */
export const hiddenTurn = (t) => Boolean(t.hiddenFromAi) || isRefusal(t);

/** The story as the AI may see it, leaving out any part Google blocks. */
export function aiView(story) {
  const hidden = story.aiHidden ?? {};
  const plain = typeof story.toObject === 'function' ? story.toObject() : { ...story };
  return {
    ...plain,
    premise: hidden.premise ? '' : plain.premise,
    memory: hidden.memory ? '' : plain.memory,
    chapterRecaps: hidden.recaps ? [] : plain.chapterRecaps,
  };
}

/**
 * When Gemini rejects what was sent, checks each saved part of the story on its own and
 * hides the parts Gemini blocks, so later requests can send everything else.
 * Checks one part at a time to stay inside Gemini's rate limits. Returns the labels hidden.
 */
async function saveHidden(storyId, storyKeys, turnIds) {
  if (storyKeys.length) await Story.updateOne({ _id: storyId }, { $set: Object.fromEntries(storyKeys.map((k) => [`aiHidden.${k}`, true])) });
  if (turnIds.length) await Turn.updateMany({ _id: { $in: turnIds } }, { hiddenFromAi: true });
}

export async function hideBlockedParts({ story, characters, recentTurns }, probe = probeBlocked, save = saveHidden) {
  const hidden = story.aiHidden ?? {};
  const parts = [];
  if (story.premise && !hidden.premise) parts.push({ key: 'premise', text: story.premise });
  if (story.memory && !hidden.memory) parts.push({ key: 'memory', text: story.memory });
  if (story.chapterRecaps?.length && !hidden.recaps) parts.push({ key: 'recaps', text: story.chapterRecaps.map((r) => r.summary).join('\n') });
  if (characters.length && !hidden.cast) parts.push({ key: 'cast', text: castBlock(characters) });
  for (const t of recentTurns) if (!hiddenTurn(t)) parts.push({ key: 'turn', turn: t, text: turnToText(t) });

  const found = [];
  for (const part of parts) {
    const blocked = await probe(part.text);
    if (blocked === null) break; // Gemini busy: stop and check again next time.
    if (blocked) found.push(part);
  }
  const storyKeys = found.filter((p) => p.key !== 'turn').map((p) => p.key);
  const turnIds = found.filter((p) => p.key === 'turn').map((p) => p.turn._id);
  await save(story._id, storyKeys, turnIds);
  for (const k of storyKeys) {
    if (typeof story.set === 'function') story.set(`aiHidden.${k}`, true);
    else story.aiHidden = { ...story.aiHidden, [k]: true };
  }
  for (const p of found) if (p.turn) p.turn.hiddenFromAi = true;
  const labels = [...storyKeys, ...turnIds.map(() => 'scene')];
  if (labels.length) console.warn(`Hid ${labels.length} blocked part(s) from the AI: ${[...new Set(labels)].join(', ')}.`);
  return labels;
}

/** Writes one scene with the AI and stores it. The caller must already hold the story lock. */
export async function writeScene({ story, mode, input = '', speaker = null, chapterTitle = '', retryNote = '', castIds = [], meta = {} }) {
  const characters = await Character.find({ story: story._id }).sort('createdAt');
  const wanted = new Set(castIds.map(String));
  if (wanted.size && speaker) wanted.add(String(speaker._id));
  const chosen = characters.filter((c) => wanted.has(String(c._id)));
  const inScene = sceneFilter(chosen, input);
  const chapterScenes = await Turn.countDocuments({ story: story._id, chapter: story.chapter });
  const savedTurns = (await Turn.find({ story: story._id }).sort('-index').limit(RECENT_TURNS).lean())
    .filter((t) => t.index > story.memoryThrough)
    .reverse();
  const mature = Boolean(story.mature);

  // Everything the AI is sent, rebuilt after any part is hidden.
  const buildAttempts = () => {
    const view = aiView(story);
    const recentTurns = savedTurns.filter((t) => !hiddenTurn(t));
    const lightCast = Boolean(story.aiHidden?.cast);
    const prompt = buildTurnPrompt({
      story: view,
      characters,
      recentTurns,
      mode,
      input,
      speakerName: speaker?.name,
      chapterTitle,
      retryNote,
      sceneCast: chosen.map((c) => c.name),
      wrapChapter: chapterScenes >= CHAPTER_WRAP && !['chapter', 'ending', 'opening'].includes(mode),
      lightCast,
    });
    const request = { system: systemPrompt(mature), prompt, schema: turnSchema, temperature: 1, mature };
    const steerPrompt = (bare) => buildSteerPrompt({
      story: view,
      characters,
      recentTurns,
      mode: steerModeFor(mode),
      chapterTitle,
      sceneCast: chosen.map((c) => c.name),
      bare,
    });
    // The user's own words with an outline of the story. Openings have no story yet to leave out.
    const outlinePrompt = input && mode !== 'opening'
      ? () => buildOutlinePrompt({
        story: view,
        characters,
        recentTurns,
        mode,
        input,
        speakerName: speaker?.name,
        chapterTitle,
        sceneCast: chosen.map((c) => c.name),
      })
      : null;
    return sceneAttempts({ request, steer: story.steer !== false, steerPrompt, outlinePrompt });
  };

  const write = async () => {
    try {
      return await firstUnblocked(buildAttempts().slice(0, 1));
    } catch (err) {
      if (!err?.blocked) throw err;
      // Gemini rejected what was sent: find the saved parts it blocks and leave them out.
      if (err.input && mode !== 'opening') {
        const hiddenNow = await hideBlockedParts({ story, characters, recentTurns: savedTurns.filter((t) => !hiddenTurn(t)) });
        if (hiddenNow.length) {
          try {
            return await firstUnblocked(buildAttempts().slice(0, 1));
          } catch (again) {
            if (!again?.blocked) throw again;
          }
        }
      }
      return firstUnblocked(buildAttempts().slice(1));
    }
  };
  let { result, attempt } = await write();
  // Without a cast list every character would start with the same empty stats.
  if (mode === 'opening' && !result.newCharacters?.length) ({ result, attempt } = await write());
  const steered = Boolean(attempt.steered);

  const turn = await applyResult({
    story,
    characters,
    result,
    inScene,
    base: {
      mode,
      input,
      speaker: speaker?._id ?? null,
      speakerName: speaker?.name ?? '',
      sceneCast: chosen.map((c) => c._id),
      steered,
      ...meta,
    },
  });

  story.nextIndex = turn.index + 1;
  // Long chapters close by themselves, so the next scene opens a new page.
  const scenes = chapterScenes + 1;
  const canTurnPage = !['ending', 'opening'].includes(mode);
  if (canTurnPage && (scenes >= CHAPTER_MAX || (result.endChapter && scenes >= CHAPTER_MIN))) {
    story.chapter += 1;
    setChapterTitle(story, story.chapter, String(result.nextChapterTitle ?? '').trim().slice(0, 120));
    turn.effects.push({ kind: 'chapter', text: `Chapter ${story.chapter - 1} complete. Chapter ${story.chapter} begins next` });
    await turn.save();
    await writeRecap(story, story.chapter - 1);
  }
  if (mode === 'chapter') await writeRecap(story, story.chapter - 1);
  if (mode === 'ending') await writeRecap(story, story.chapter);
  if (mode === 'opening') {
    if (result.title?.trim() && story.title === 'Untitled story') story.title = result.title.trim().slice(0, 120);
    if (result.setting?.trim()) story.setting = result.setting.trim();
  }
  await story.save();
  return { turn, characters: await Character.find({ story: story._id }).sort('createdAt') };
}

/**
 * Removes a scene and everything after it, newest first, undoing each scene's
 * cast changes. Returns the removed scenes, oldest first.
 */
export async function rewind(story, fromIndex) {
  const removed = await Turn.find({ story: story._id, index: { $gte: fromIndex } }).sort('-index');
  for (const turn of removed) {
    if (turn.createdCharacters.length) {
      await Character.deleteMany({ _id: { $in: turn.createdCharacters } });
      await Character.updateMany(
        { story: story._id },
        { $pull: { relationships: { target: { $in: turn.createdCharacters } } } },
      );
    }
    for (const b of turn.before) {
      const { character, ...fields } = b.toObject ? b.toObject() : b;
      await Character.updateOne({ _id: character }, { $set: fields });
    }
    story.status = turn.prevStatus;
    story.chapter = turn.prevChapter;
  }
  await Turn.deleteMany({ story: story._id, index: { $gte: fromIndex } });

  story.chapterTitles = story.chapterTitles.slice(0, story.chapter);
  story.chapterRecaps = story.chapterRecaps.filter((r) => r.chapter < story.chapter);
  story.nextIndex = fromIndex;
  if (story.memoryThrough >= fromIndex) {
    story.memoryHistory = story.memoryHistory.filter((h) => h.through < fromIndex);
    const last = story.memoryHistory.at(-1);
    story.memory = last?.memory ?? '';
    story.memoryThrough = last?.through ?? -1;
  }
  await story.save();
  return removed.reverse();
}

export const describeRejected = (turn) => turnToText({ ...turn.toObject(), input: '' }).slice(0, 1500);

/** Folds the oldest scenes into memory so stories can run for hundreds of scenes. */
export async function foldMemory(storyId) {
  try {
    const story = await Story.findById(storyId);
    if (!story) return;
    const pending = story.nextIndex - 1 - story.memoryThrough;
    if (pending < RECENT_TURNS + FOLD_BATCH) return;

    const turns = await Turn.find({ story: story._id, index: { $gt: story.memoryThrough } })
      .sort('index')
      .limit(FOLD_BATCH)
      .lean();
    if (!turns.length) return;
    const shown = turns.filter((t) => !hiddenTurn(t));
    const memory = await generate({
      system: story.mature ? `${MEMORY_SYSTEM} ${MATURE_NOTE}` : MEMORY_SYSTEM,
      prompt: buildMemoryPrompt(story.aiHidden?.memory ? '' : story.memory, shown),
      temperature: 0.2,
      mature: Boolean(story.mature),
    });
    const through = turns.at(-1).index;
    await Story.updateOne(
      { _id: story._id, memoryThrough: story.memoryThrough, nextIndex: { $gt: through } },
      { memory, memoryThrough: through, 'aiHidden.memory': false, $push: { memoryHistory: { $each: [{ through, memory }], $slice: -40 } } },
    );
  } catch (err) {
    console.error('Memory update failed, will try after the next scene:', err.message);
  }
}
