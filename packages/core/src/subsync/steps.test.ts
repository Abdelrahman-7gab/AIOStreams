import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Span } from './align.js';
import { planSteps } from './steps.js';

/** A small seeded generator, so each run sees the same lines. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An episode's English lines: 1-4 s each, short gaps, now and then a long silence. */
function episode(seed: number, count = 420): Span[] {
  const next = random(seed);
  const out: Span[] = [];
  let t = 20_000;
  for (let i = 0; i < count; i++) {
    const length = 1000 + next() * 3000;
    out.push({ startMs: Math.round(t), endMs: Math.round(t + length) });
    t +=
      length + (next() < 0.08 ? 5000 + next() * 10_000 : 200 + next() * 2500);
  }
  return out;
}

/**
 * A translation of `english`: some lines merged, a few split, starts a little
 * off, and its delay jumping at `steps` (ms in the file: delay from there on).
 * Returns its lines and, per line, where it truly belongs in the file.
 */
function translation(english: Span[], steps: [number, number][], seed: number) {
  const next = random(seed);
  const lines: Span[] = [];
  const truth: number[] = [];
  const delayAt = (ms: number) =>
    steps.filter(([from]) => ms >= from).at(-1)?.[1] ?? 0;
  for (let i = 0; i < english.length; i++) {
    const line = english[i];
    const jitter = Math.round((next() - 0.5) * 300);
    let end = line.endMs;
    if (next() < 0.1 && i + 1 < english.length) end = english[++i].endMs;
    const delay = delayAt(line.startMs);
    if (next() < 0.05) {
      const mid = Math.round((line.startMs + end) / 2);
      lines.push({
        startMs: line.startMs - delay + jitter,
        endMs: mid - delay,
      });
      truth.push(line.startMs + jitter);
      lines.push({ startMs: mid - delay + 100, endMs: end - delay });
      truth.push(mid + 100);
      continue;
    }
    lines.push({ startMs: line.startMs - delay + jitter, endMs: end - delay });
    truth.push(line.startMs + jitter);
  }
  return { lines, truth };
}

describe('planSteps', () => {
  it('retimes an Arabic translation whose delay jumps at two ad breaks', () => {
    const english = episode(7);
    // Ads cut from the file at about 12 and 30 minutes: the subtitle runs late.
    const { lines, truth } = translation(
      english,
      [
        [0, -4000],
        [720_000, -31_000],
        [1_800_000, -58_000],
      ],
      11
    );
    const plan = planSteps(lines, [english]);
    assert.ok(plan, 'no plan');
    assert.equal(plan.steps, 3);
    const right = lines.filter(
      (l, i) => Math.abs(l.startMs + plan.delays[i] - truth[i]) <= 400
    ).length;
    assert.ok(
      right / lines.length >= 0.95,
      `${right} of ${lines.length} right`
    );
  });

  it('rejects a subtitle of another episode', () => {
    const english = episode(7);
    const other = translation(episode(99), [[0, 4000]], 11).lines;
    assert.equal(planSteps(other, [english]), null);
  });

  it('rejects a plan that fits one trusted track but not the other', () => {
    const english = episode(7);
    const { lines } = translation(
      english,
      [
        [0, -4000],
        [720_000, -31_000],
        [1_800_000, -58_000],
      ],
      11
    );
    assert.ok(planSteps(lines, [english]));
    assert.equal(planSteps(lines, [english, episode(42)]), null);
  });
});
