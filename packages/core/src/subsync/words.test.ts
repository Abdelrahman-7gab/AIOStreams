import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SubtitleCue } from './cues.js';
import { RATIOS } from './align.js';
import { planFromWords, wordsOf, type WordStretch } from './words.js';

const VOCAB = (
  'chef kitchen scallops risotto service tonight table order wellington ' +
  'raw burnt plate team blue red ticket garnish sauce lamb salmon beef ' +
  'pass hurry listen please again ready station dessert appetizer winner ' +
  'nobody because something together challenge dinner amazing seasoning'
).split(' ');
const FILLER = 'the and you are what that this'.split(' ');

/** A seeded random number generator, so the tests are the same each run. */
function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

/** Dialogue to `untilMs`: a line every few seconds of 3 to 9 words. */
function dialogue(seed: number, untilMs: number): SubtitleCue[] {
  const next = random(seed);
  const cues: SubtitleCue[] = [];
  for (let at = 1000; at < untilMs; at += 2500 + next() * 3000) {
    const count = 3 + Math.floor(next() * 7);
    const words = Array.from({ length: count }, () =>
      next() < 0.3
        ? FILLER[Math.floor(next() * FILLER.length)]
        : VOCAB[Math.floor(next() * VOCAB.length)]
    );
    cues.push({ startMs: at, endMs: at + count * 350, text: words.join(' ') });
  }
  return cues;
}

const LENGTH = 40 * 60_000;
const STARTS = [0.1, 0.3, 0.5, 0.7, 0.9].map((s) => s * LENGTH);

/**
 * What a noisy recognizer hears of `cues` played `delayMs` late at `ratio`:
 * a third of the words lost, some misheard, every time a little off.
 */
function heard(
  cues: SubtitleCue[],
  delayMs: number,
  ratio = 1,
  seed = 7
): WordStretch[] {
  const next = random(seed);
  return STARTS.map((startMs) => {
    const words = cues.flatMap((cue) => {
      const said = cue.text.split(' ');
      return said.map((word, k) => ({
        word: next() < 0.15 ? 'mumble' : word,
        atMs:
          (cue.startMs + (k / said.length) * (cue.endMs - cue.startMs)) *
            ratio +
          delayMs +
          (next() - 0.5) * 300,
      }));
    });
    return {
      startMs,
      words: words.filter(
        (w) => w.atMs >= startMs && w.atMs < startMs + 20_000 && next() > 0.33
      ),
    };
  });
}

describe('planFromWords', () => {
  const cues = dialogue(1, LENGTH);

  it('finds a subtitle 2.5 s early', () => {
    const { plan, agreeing } = planFromWords(heard(cues, 2500), cues, LENGTH);
    assert.ok(plan, 'a plan');
    assert.equal(plan.ratio, 1);
    assert.ok(Math.abs(plan.parts[0].delayMs - 2500) < 150);
    assert.ok(agreeing >= 4);
  });

  it('finds a subtitle in time as no change', () => {
    const { plan } = planFromWords(heard(cues, 0), cues, LENGTH);
    assert.ok(plan);
    assert.ok(Math.abs(plan.parts[0].delayMs) < 150);
  });

  it('finds a subtitle made for 25 fps', () => {
    const ratio = 25 / (24000 / 1001);
    // Played 4% slower, the file runs that much longer than the subtitle.
    const { plan } = planFromWords(
      heard(cues, -800, ratio),
      cues,
      LENGTH * ratio
    );
    assert.ok(plan);
    assert.ok(Math.abs(plan.ratio - 25 / (24000 / 1001)) < 1e-6);
    assert.ok(Math.abs(plan.parts[0].delayMs + 800) < 150);
  });

  it("refuses another episode's subtitle", () => {
    const other = dialogue(99, LENGTH);
    assert.equal(planFromWords(heard(cues, 0), other, LENGTH).plan, null);
  });

  it('refuses a move no release differs by (3 minutes)', () => {
    assert.equal(
      planFromWords(heard(cues, 180_000), cues, LENGTH + 200_000).plan,
      null
    );
  });
});

describe('wordsOf', () => {
  it('joins tokens into words, a space starting each', () => {
    const words = wordsOf(
      [' sc', 'all', 'op', 's', ' are', '.', ' Raw'],
      [1.1, 1.26, 1.42, 1.5, 2.3, 4.78, 5.0],
      42_000
    );
    assert.deepEqual(
      words.map((w) => [w.word, Math.round(w.atMs)]),
      [
        ['scallops', 43_100],
        ['are', 44_300],
        ['raw', 47_000],
      ]
    );
  });

  it('skips words the model gave no time for', () => {
    const words = wordsOf([' one', ' two', ' three'], [1, 2], 0);
    assert.deepEqual(
      words.map((w) => [w.word, w.atMs]),
      [
        ['one', 1000],
        ['two', 2000],
      ]
    );
  });
});

describe('RATIOS', () => {
  it('is read-only and starts with no change', () => {
    assert.ok(Object.isFrozen(RATIOS));
    assert.equal(RATIOS[0], 1);
  });
});
