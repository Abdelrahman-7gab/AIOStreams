import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Span } from './align.js';
import { planRetime, type PlanNote } from './plan.js';
import { runDelays, splitDelays } from './split.js';

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function episode(count: number, seed: number): Span[] {
  const next = random(seed);
  const lines: Span[] = [];
  let t = 30_000;
  for (let i = 0; i < count; i++) {
    t += 300 + next() * 5700;
    const length = 1000 + next() * 3000;
    lines.push({ startMs: Math.round(t), endMs: Math.round(t + length) });
    t += length;
  }
  return lines;
}

const moved = (lines: Span[], byMs: number) =>
  lines.map((l) => ({ startMs: l.startMs + byMs, endMs: l.endMs + byMs }));

describe('splitDelays', () => {
  it('finds each delay of a subtitle cut in three places', () => {
    const reference = episode(300, 11);
    const target = [
      ...moved(reference.slice(0, 100), -2000),
      ...moved(reference.slice(100, 200), 5000),
      ...moved(reference.slice(200), -9000),
    ];
    const delays = splitDelays(reference, target, {
      centerMs: 0,
      limitMs: 15_000,
    });
    assert.equal(delays.length, 300);
    const right = delays.filter((d, i) => {
      const want = i < 100 ? 2000 : i < 200 ? -5000 : 9000;
      return Math.abs(d - want) <= 40;
    }).length;
    assert.ok(right >= 294, `${right} of 300`);
    assert.deepEqual(
      runDelays(delays, 8).map((d) => Math.round(d / 100) * 100),
      [2000, -5000, 9000]
    );
  });

  it('keeps one delay when no change pays for itself', () => {
    const reference = episode(200, 12);
    const delays = splitDelays(reference, moved(reference, 1500), {
      centerMs: 0,
      limitMs: 10_000,
    });
    assert.deepEqual(runDelays(delays, 1), [delays[0]]);
    assert.ok(Math.abs(delays[0] + 1500) <= 20);
  });

  it('leaves lines that are not dialogue on a neighbour’s delay', () => {
    const reference = episode(100, 13);
    const target = moved(reference, 700);
    // Lines 40–44 say no one speaks: they show for no time.
    for (let i = 40; i < 45; i++)
      target[i] = { startMs: target[i].startMs, endMs: target[i].startMs };
    const delays = splitDelays(reference, target, {
      centerMs: 0,
      limitMs: 5000,
    });
    assert.deepEqual(runDelays(delays, 1), [delays[0]]);
  });
});

describe('planRetime with the cut finder', () => {
  it('places two short scenes back to back, which the 40-line parts blur', () => {
    const reference = episode(400, 14);
    const target = [
      ...moved(reference.slice(0, 200), -1000),
      ...moved(reference.slice(200, 224), -12_000),
      ...moved(reference.slice(224, 248), 6000),
      ...moved(reference.slice(248), -1000),
    ];
    const why: PlanNote[] = [];
    const plan = planRetime(reference, target, why);
    assert.ok(plan, JSON.stringify(why));
    assert.deepEqual(
      plan.parts.map((p) => Math.round(p.delayMs / 100) * 100),
      [1000, 12_000, -6000, 1000],
      JSON.stringify(plan.parts)
    );
  });

  it('places a scene too short to pay for its changes when chapters mark it', () => {
    const reference = episode(400, 14);
    const target = [
      ...moved(reference.slice(0, 200), -1000),
      ...moved(reference.slice(200, 218), -12_000),
      ...moved(reference.slice(218), -1000),
    ];
    const marks = [reference[200].startMs - 400, reference[218].startMs - 400];
    assert.equal(planRetime(reference, target)?.parts.length, 1);
    const plan = planRetime(reference, target, [], marks);
    assert.ok(plan);
    assert.deepEqual(
      plan.parts.map((p) => Math.round(p.delayMs / 100) * 100),
      [1000, 12_000, 1000]
    );
  });

  it('notes changes made at a chapter mark', () => {
    const reference = episode(400, 15);
    const target = [
      ...moved(reference.slice(0, 200), -1000),
      ...moved(reference.slice(200), -4000),
    ];
    // The file's chapter starts where the second half's first line now sits.
    const cut = reference[200].startMs - 500;
    const why: PlanNote[] = [];
    const plan = planRetime(reference, target, why, [cut]);
    assert.ok(plan);
    assert.equal(plan.parts.length, 2);
    assert.equal(why.at(-1)?.changes, '1 (1 at chapters)');
  });
});
