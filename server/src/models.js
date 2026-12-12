import mongoose from 'mongoose';

const { Schema, model } = mongoose;
const ObjectId = Schema.Types.ObjectId;

export const REL_TYPES = ['ally', 'enemy', 'family', 'friend', 'love', 'rival', 'neutral', 'trusted', 'nemesis', 'crush', 'jealous'];
export const CHAR_STATUS = ['active', 'injured', 'captured', 'missing', 'dead'];

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    passwordHash: String,
    googleId: { type: String, index: true, sparse: true },
    avatar: String,
    // When the user confirmed they are 18 or older, which Mature mode requires.
    adultConfirmedAt: Date,
  },
  { timestamps: true },
);

const storySchema = new Schema(
  {
    owner: { type: ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, default: 'Untitled story', trim: true },
    premise: { type: String, required: true },
    genre: { type: String, default: '' },
    setting: { type: String, default: '' },
    status: { type: String, enum: ['active', 'ended'], default: 'active' },
    chapter: { type: Number, default: 1 },
    chapterTitles: { type: [String], default: [] },
    // strict: only what the user wrote. balanced: small extras. free: AI drives twists.
    freedom: { type: String, enum: ['strict', 'balanced', 'free'], default: 'balanced' },
    length: { type: String, enum: ['short', 'medium', 'long'], default: 'medium' },
    // How much unnamed bystanders speak up in public scenes.
    crowd: { type: String, enum: ['off', 'some', 'lively'], default: 'some' },
    // Mature (18+): uncensored adult fiction. Only adults who confirmed their age can turn it on.
    mature: { type: Boolean, default: false },
    // When Gemini will not write a direction: true takes the story another way, false shows a message.
    steer: { type: Boolean, default: true },
    // Parts of the story Google blocks, so they are no longer sent to the AI.
    aiHidden: {
      premise: { type: Boolean, default: false },
      memory: { type: Boolean, default: false },
      recaps: { type: Boolean, default: false },
      cast: { type: Boolean, default: false },
    },
    chapterRecaps: {
      type: [{ chapter: Number, summary: String, moments: [String], _id: false }],
      default: [],
    },
    // Long stories: older turns are folded into `memory`, recent turns stay verbatim.
    memory: { type: String, default: '' },
    memoryThrough: { type: Number, default: -1 },
    memoryHistory: { type: [{ through: Number, memory: String, _id: false }], default: [] },
    nextIndex: { type: Number, default: 0 },
    generatingSince: { type: Date, default: null },
  },
  { timestamps: true },
);

const characterSchema = new Schema(
  {
    story: { type: ObjectId, ref: 'Story', required: true, index: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, default: '' },
    description: { type: String, default: '' },
    personality: { type: String, default: '' },
    motive: { type: String, default: '' },
    faction: { type: String, default: '', trim: true },
    status: { type: String, enum: CHAR_STATUS, default: 'active' },
    // ai: the AI writes this character freely. user: the AI only follows the user's lead.
    control: { type: String, enum: ['ai', 'user'], default: 'ai' },
    color: { type: String, default: '#b4532a' },
    source: { type: String, enum: ['ai', 'user'], default: 'ai' },
    // Game stats. Rank comes from power, and alignment comes from reputation.
    power: { type: Number, default: 40 },
    reputation: { type: Number, default: 0 },
    alignment: { type: String, enum: ['hero', 'villain', 'grey', 'unknown'], default: 'unknown' },
    title: { type: String, default: '' },
    gender: { type: String, enum: ['male', 'female', 'other'], default: 'other' },
    voice: { type: String, default: '' },
    kills: { type: Number, default: 0 },
    villainsSlain: { type: Number, default: 0 },
    secret: { type: String, default: '' },
    secretBy: { type: String, enum: ['ai', 'user'], default: 'ai' },
    secretRevealed: { type: Boolean, default: false },
    concealed: { type: Boolean, default: false }, // hiding their true power
    history: { type: [{ chapter: Number, text: String, _id: false }], default: [] },
    relationships: {
      type: [
        {
          target: { type: ObjectId, ref: 'Character', required: true },
          type: { type: String, enum: REL_TYPES, default: 'neutral' },
          label: { type: String, default: '' },
          score: { type: Number, default: 0 }, // -100 hatred to 100 complete trust
          _id: false,
        },
      ],
      default: [],
    },
  },
  { timestamps: true },
);

// Hidden information never leaves the server until the story reveals it.
characterSchema.set('toJSON', {
  transform(_doc, out) {
    out.hasSecret = Boolean(out.secret) && !out.secretRevealed;
    if (out.hasSecret && out.secretBy !== 'user') delete out.secret;
    if (out.concealed) delete out.power;
    return out;
  },
});

const beatSchema = new Schema({
  type: { type: String, enum: ['narration', 'dialogue', 'action', 'thought', 'crowd'], required: true },
  speaker: { type: String, default: '' },
  character: { type: ObjectId, ref: 'Character', default: null },
  text: { type: String, required: true },
});

const turnSchema = new Schema(
  {
    story: { type: ObjectId, ref: 'Story', required: true },
    index: { type: Number, required: true },
    chapter: { type: Number, default: 1 },
    mode: {
      type: String,
      enum: ['opening', 'direct', 'speak', 'continue', 'chapter', 'ending'],
      default: 'direct',
    },
    input: { type: String, default: '' },
    speaker: { type: ObjectId, ref: 'Character', default: null },
    speakerName: { type: String, default: '' },
    heading: { type: String, default: '' },
    // Characters the user limited this scene to. Empty means everyone.
    sceneCast: { type: [ObjectId], default: [] },
    beats: { type: [beatSchema], default: [] },
    effects: { type: [{ kind: String, text: String, who: String, _id: false }], default: [] },
    // Where everyone stands at the end of the scene, so the next scene stays consistent.
    situation: { type: String, default: '' },
    suggestions: { type: [String], default: [] },
    // Undo data, so Retry and Delete put the cast back exactly as it was.
    createdCharacters: { type: [ObjectId], default: [] },
    before: { type: [Schema.Types.Mixed], default: [] },
    prevStatus: { type: String, default: 'active' },
    prevChapter: { type: Number, default: 1 },
    // True when the user's direction was blocked and the AI took the story another way.
    steered: { type: Boolean, default: false },
    // True when Google blocks this scene's text, so it is no longer sent to the AI.
    hiddenFromAi: { type: Boolean, default: false },
  },
  { timestamps: true },
);
turnSchema.index({ story: 1, index: 1 }, { unique: true });
turnSchema.set('toJSON', {
  transform(_doc, out) {
    delete out.before; // holds hidden stats, and only the server needs it
    return out;
  },
});

export const User = model('User', userSchema);
export const Story = model('Story', storySchema);
export const Character = model('Character', characterSchema);
export const Turn = model('Turn', turnSchema);
