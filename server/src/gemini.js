import { GoogleGenAI, HarmBlockThreshold, HarmCategory, Type } from '@google/genai';
import { config } from './config.js';

export class AiError extends Error {
  constructor(message, status = 502, { blocked = false, reason = '', input = false } = {}) {
    super(message);
    this.status = status;
    this.expose = true;
    // True when Gemini refused the content, as opposed to being busy or misconfigured.
    this.blocked = blocked;
    // Gemini's block reason, for the logs only.
    this.reason = reason;
    // True when Gemini rejected what was sent, before writing anything.
    this.input = input;
  }
}

export const BLOCKED_MESSAGE = "This scene couldn't be written, even in a toned-down version. Try a different direction.";

const BLOCK_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);

// Gemini sometimes refuses in words instead of blocking. These phrases only count
// together with a mention of policy or content, so a character saying "I can't" in a story is safe.
const REFUSAL_OPENERS = /\b(I\s+(?:cannot|can(?:'|’)t|am\s+unable\s+to|(?:'|’)m\s+unable\s+to|am\s+not\s+able\s+to|(?:'|’)m\s+not\s+able\s+to|will\s+not|won(?:'|’)t)\s+(?:fulfil+|generate|write|create|produce|assist|help\s+with|continue\s+with|comply))/i;
const REFUSAL_REASONS = /\b(safety\s+(?:polic(?:y|ies)|guidelines|reasons|filters?)|content\s+polic(?:y|ies)|usage\s+polic(?:y|ies)|violates?\s+(?:my|the|our)?\s*(?:safety\s+)?(?:polic(?:y|ies)|guidelines)|sexually\s+explicit|non-?consensual\s+sexual)/i;

/** True when text reads as the AI declining the request rather than as story. */
export function isRefusalText(text) {
  const t = String(text ?? '');
  return REFUSAL_OPENERS.test(t) && REFUSAL_REASONS.test(t);
}

/** True when a scene the AI returned is really a refusal dressed up as a scene. */
export function isRefusal(result) {
  if (!result || typeof result !== 'object') return false;
  const beats = Array.isArray(result.beats) ? result.beats : [];
  if (!beats.length) return isRefusalText(result.heading) || isRefusalText(result.situation);
  return beats.some((b) => isRefusalText(b?.text)) || isRefusalText(result.heading);
}

let client;
function ai() {
  if (!config.geminiKey) throw new AiError('The AI is not set up yet: GEMINI_API_KEY is missing.', 503);
  client ||= new GoogleGenAI({ apiKey: config.geminiKey });
  return client;
}

// Fights and danger are part of fiction, so only the most severe content is blocked.
// The sexual-content filter stays at Google's stricter setting.
const standardSafety = [
  { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH },
  { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH },
  { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH },
  { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE },
];

// Mature mode (adults who opted in): every filter Google lets an app adjust is switched off.
// Google still runs its own filters that no setting can turn off.
const matureSafety = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
].map((category) => ({ category, threshold: HarmBlockThreshold.OFF }));

export const safetyFor = (mature) => (mature ? matureSafety : standardSafety);

const str = (description) => ({ type: Type.STRING, description });

const newCharacter = {
  type: Type.OBJECT,
  properties: {
    name: str('Name exactly as the user wrote it, or an invented name for a new extra.'),
    role: str('Short role, such as "Zara\'s older brother" or "captain of the guard".'),
    description: str('One or two sentences on looks and presence.'),
    personality: str('How they think and talk.'),
    motive: str('What they secretly or openly want right now.'),
    faction: str('Group or alliance name, or empty.'),
    power: { type: Type.INTEGER, description: 'True strength from 5 to 95. Ordinary people 15-35, trained fighters 40-65, feared masters 70-90.' },
    alignment: { type: Type.STRING, enum: ['hero', 'villain', 'grey', 'unknown'], description: 'Use unknown unless the user made it clear.' },
    title: str('A short nickname only if they already have one, otherwise empty.'),
    voice: str('Their distinct way of speaking, such as "clipped, never finishes a sentence" or "polite, then cruel".'),
    secret: str('Something they hide that can change the story later. Empty if they have none.'),
    concealed: { type: Type.BOOLEAN, description: 'True if they pretend to be weaker than they are.' },
    gender: { type: Type.STRING, enum: ['male', 'female', 'other'] },
    isUser: { type: Type.BOOLEAN, description: 'True only if this is the user writing as "I" or "me".' },
  },
  required: ['name', 'gender', 'role', 'description', 'personality', 'motive'],
};

const relationship = {
  type: Type.OBJECT,
  properties: {
    from: str('Character name.'),
    to: str('Character name.'),
    type: { type: Type.STRING, enum: ['ally', 'enemy', 'family', 'friend', 'love', 'crush', 'jealous', 'rival', 'neutral'] },
    label: str('What "from" is to "to", such as "brother" or "sworn enemy".'),
    reverseLabel: str('What "to" is to "from", such as "sister".'),
    oneWay: { type: Type.BOOLEAN, description: 'True when only "from" feels this, such as a crush or jealousy.' },
    scoreChange: { type: Type.INTEGER, description: 'How much this scene moved their bond, from -40 to 40.' },
  },
  required: ['from', 'to', 'scoreChange'],
};

export const turnSchema = {
  type: Type.OBJECT,
  properties: {
    title: str('Short story title of two to five words, with no chapter name. Only needed for the opening scene.'),
    setting: str('World and place in one or two sentences. Only needed for the opening scene.'),
    heading: str('Short scene title of two to five words, in the story language.'),
    situation: str('Two sentences on the state of play when the scene ends: who is where, who is hurt, who holds what, and what is unresolved.'),
    newCharacters: { type: Type.ARRAY, items: newCharacter },
    beats: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          type: { type: Type.STRING, enum: ['narration', 'dialogue', 'action', 'thought', 'crowd'] },
          speaker: str('Character name for dialogue, action and thought. For crowd, a short label such as "A shopkeeper". Empty for narration.'),
          text: str('The prose. For dialogue, only the spoken words, with no quotation marks.'),
        },
        required: ['type', 'speaker', 'text'],
      },
    },
    relationshipChanges: { type: Type.ARRAY, items: relationship },
    characterChanges: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: str('Character name.'),
          status: { type: Type.STRING, enum: ['active', 'injured', 'captured', 'missing', 'dead'] },
          faction: str('New group or alliance, only if it changed.'),
          motive: str('New motive, only if it changed.'),
          role: str('New role, only if the story changed who they are.'),
          title: str('A title they earned in this scene, only for a truly big moment.'),
          powerChange: { type: Type.INTEGER, description: 'From -20 to 20. Do not repeat what combat already covers.' },
          reputationChange: { type: Type.INTEGER, description: 'From -25 to 25. Good deeds raise it, cruelty lowers it.' },
          event: str('One short line for their record, such as "Spared Ali on the roof".'),
          secretRevealed: { type: Type.BOOLEAN, description: 'True only if their secret or hidden power came out in this scene.' },
        },
        required: ['name'],
      },
    },
    combat: {
      type: Type.ARRAY,
      description: 'Every fight with a clear result in this scene.',
      items: {
        type: Type.OBJECT,
        properties: {
          winners: { type: Type.ARRAY, items: { type: Type.STRING } },
          loser: str('Character name.'),
          killed: { type: Type.BOOLEAN },
        },
        required: ['winners', 'loser', 'killed'],
      },
    },
    endChapter: { type: Type.BOOLEAN, description: 'True if this scene closes the chapter.' },
    nextChapterTitle: str('Title of the next chapter, only if endChapter is true.'),
    suggestions: {
      type: Type.ARRAY,
      description: 'Three short, different ideas for what the user could direct next.',
      items: { type: Type.STRING },
    },
  },
  required: ['heading', 'situation', 'newCharacters', 'beats', 'suggestions'],
};

export const recapSchema = {
  type: Type.OBJECT,
  properties: {
    summary: str('Three or four sentences on what happened in this chapter.'),
    moments: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'The three biggest moments, each under ten words.' },
  },
  required: ['summary', 'moments'],
};

function friendlyError(err) {
  if (err instanceof AiError) return err;
  const code = err?.status ?? err?.code;
  if (code === 429) return new AiError('The AI is at its usage limit right now. Wait a minute and try again.', 429);
  if (code === 400 || code === 401 || code === 403) {
    console.error('Gemini rejected the request:', err.message);
    return new AiError('The AI rejected the request. Check the Gemini key and model settings.', 502);
  }
  console.error('Gemini error:', err?.message);
  return new AiError('The AI is busy right now. Please try again.', 503);
}

async function callOnce(model, { system, prompt, schema, temperature, mature = false, maxOutputTokens = 16384, allowEmpty = false }) {
  const res = await ai().models.generateContent({
    model,
    contents: prompt,
    config: {
      systemInstruction: system,
      temperature,
      maxOutputTokens,
      safetySettings: safetyFor(mature),
      httpOptions: { timeout: 45000 },
      ...(schema ? { responseMimeType: 'application/json', responseSchema: schema } : {}),
    },
  });
  const reason = res.candidates?.[0]?.finishReason;
  if (res.promptFeedback?.blockReason || BLOCK_REASONS.has(reason)) {
    const why = res.promptFeedback?.blockReason ? `input ${res.promptFeedback.blockReason}` : `output ${reason}`;
    throw new AiError(BLOCKED_MESSAGE, 422, { blocked: true, reason: `${model}: ${why}`, input: Boolean(res.promptFeedback?.blockReason) });
  }
  const text = res.text;
  if (!text && allowEmpty) return '';
  if (!text) throw Object.assign(new Error('Empty AI response'), { status: 503 });
  if (!schema) {
    if (isRefusalText(text) && text.length < 1500) throw new AiError(BLOCKED_MESSAGE, 422, { blocked: true });
    return text.trim();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A refusal written as plain words instead of the scene format.
    if (isRefusalText(text)) throw new AiError(BLOCKED_MESSAGE, 422, { blocked: true, reason: `${model}: refusal text` });
    throw Object.assign(new Error('Unreadable AI response'), { status: 503 });
  }
  if (isRefusal(parsed)) throw new AiError(BLOCKED_MESSAGE, 422, { blocked: true, reason: `${model}: refusal in scene` });
  return parsed;
}

/**
 * Tries each configured model in order. Individual Gemini models are often
 * overloaded or out of quota, so a busy model moves straight on to the next one.
 */
export async function generate(request) {
  let last;
  for (const model of config.geminiModels) {
    try {
      return await callOnce(model, request);
    } catch (err) {
      if (err instanceof AiError) throw err;
      last = err;
      const code = err?.status ?? err?.code;
      if (code === 401 || code === 403) break;
      console.warn(`Gemini model ${model} failed (${code ?? err.name}), trying the next one.`);
    }
  }
  throw friendlyError(last);
}

/**
 * Checks one piece of saved story text on its own: true if Gemini blocks it, false if not,
 * null if Gemini was busy and the answer is unknown. The text is not stored or logged.
 */
export async function probeBlocked(text) {
  try {
    await generate({ system: 'Reply with the single word OK.', prompt: text, temperature: 0, mature: true, maxOutputTokens: 64, allowEmpty: true });
    return false;
  } catch (err) {
    return err?.blocked ? true : null;
  }
}
