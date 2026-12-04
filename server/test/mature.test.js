import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarmBlockThreshold } from '@google/genai';

process.env.MONGODB_URI ||= 'mongodb://localhost/test';
process.env.JWT_SECRET ||= 'test-secret';

const { safetyFor } = await import('../src/gemini.js');
const { systemPrompt } = await import('../src/prompts.js');

test('standard stories keep the stricter sexual-content filter', () => {
  const sexual = safetyFor(false).find((s) => s.category.includes('SEXUALLY_EXPLICIT'));
  assert.equal(sexual.threshold, HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE);
});

test('mature stories turn every adjustable filter off', () => {
  assert.ok(safetyFor(true).length >= 4);
  for (const s of safetyFor(true)) assert.equal(s.threshold, HarmBlockThreshold.OFF);
});

test('standard prompt fades out; mature prompt does not', () => {
  assert.match(systemPrompt(false), /Fade out before anything explicit/);
  assert.doesNotMatch(systemPrompt(true), /Fade out before anything explicit/);
  assert.match(systemPrompt(true), /MATURE MODE/);
});

test('mature prompt still forbids minors and real instructions', () => {
  const p = systemPrompt(true);
  assert.match(p, /Never write anything sexual or romantic involving a minor/);
  assert.match(p, /never give real, usable step-by-step instructions/);
});
