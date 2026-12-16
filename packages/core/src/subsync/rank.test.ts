import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { RetimePlan } from './plan.js';
import {
  checkParts,
  partsWanting,
  rankedOrder,
  rankSubtitles,
  resetPausedHosts,
  wordScore,
} from './rank.js';
import type { HeardWord } from './words.js';

const cue = (startMs: number, text: string, endMs = startMs + 2000) => ({
  startMs,
  endMs,
  text,
});
// Line i says two words of its own, every 10 s.
const LINES = 60;
const said = (i: number) => [`line${i}alpha`, `line${i}bravo`];
const subtitle = (shiftMs = 0) =>
  Array.from({ length: LINES }, (_, i) =>
    cue(i * 10_000 + shiftMs, said(i).join(' '))
  );
const srt = (cues: ReturnType<typeof subtitle>) =>
  cues
    .map((c, i) => {
      const t = (ms: number) =>
        new Date(ms).toISOString().slice(11, 23).replace('.', ',');
      return `${i + 1}\n${t(c.startMs)} --> ${t(c.endMs)}\n${c.text}\n`;
    })
    .join('\n');
/** The words heard when each line is said at `at(i)`. */
const heardAt = (at: (i: number) => number): HeardWord[] =>
  Array.from({ length: LINES }, (_, i) =>
    said(i).map((word) => ({ word, atMs: at(i) + 200 }))
  ).flat();

describe('wordScore', () => {
  it('counts heard words a line says within 0.7 s; short words are left out', () => {
    const heard = [
      { word: 'hello', atMs: 1000 },
      { word: 'world', atMs: 5000 },
      { word: 'to', atMs: 1100 },
    ];
    assert.equal(wordScore(heard, [cue(900, 'Hello, to you')]), 0.5);
    assert.equal(wordScore(heard, [cue(3000, 'Hello', 3500)]), 0);
    assert.equal(wordScore([], [cue(0, 'x')]), 0);
  });

  it('scores a subtitle 4 s early near nothing, and in time near everything', () => {
    const heard = heardAt((i) => i * 10_000);
    assert.equal(wordScore(heard, subtitle()), 1);
    assert.equal(wordScore(heard, subtitle(-4000)), 0);
  });
});

describe('checkParts', () => {
  const ratio = 1.024;
  const spans = subtitle().map(({ startMs, endMs }) => ({ startMs, endMs }));
  const plan = (d0: number, d1: number): RetimePlan => ({
    ratio,
    delays: spans.map((_, i) => (i < 30 ? d0 : d1)),
    parts: [
      { fromLine: 0, delayMs: d0 },
      { fromLine: 30, delayMs: d1 },
    ],
    fit: 0.94,
    chance: 0.83,
  });

  it('S05E20: a stretched two-part plan whose first part is 4 s off leaves that part unmoved', () => {
    // The file: the first act 4 s later than the plan puts it, the second where it does.
    const heard = heardAt(
      (i) => i * 10_000 * ratio + (i < 30 ? -3840 + 4000 : -2545)
    );
    const check = checkParts(plan(-3840, -2545), spans, subtitle(), heard);
    assert.equal(check.judged, 2);
    assert.equal(check.off, 1);
    assert.ok(check.plan);
    for (let i = 0; i < 30; i++)
      assert.ok(
        Math.abs(
          spans[i].startMs * ratio + check.plan.delays[i] - spans[i].startMs
        ) < 1e-6
      );
    assert.equal(check.plan.delays[30], -2545);
  });

  it('S05E20: one stretch 4 s off inside a part that mostly fits leaves only its lines unmoved', () => {
    // One part for the whole episode; speech heard in four clips of 5 lines.
    const one: RetimePlan = {
      ...plan(-3840, -3840),
      parts: [{ fromLine: 0, delayMs: -3840 }],
    };
    const clips = [10, 25, 40, 55];
    const heard = heardAt(
      (i) => i * 10_000 * ratio - 3840 + (i < 25 ? 4000 : 0)
    ).filter((_, k) => {
      const line = Math.floor(k / 2);
      return clips.some((c) => line >= c && line < c + 5);
    });
    const check = checkParts(one, spans, subtitle(), heard);
    assert.equal(check.judged, 4);
    assert.equal(check.off, 1);
    assert.ok(check.plan);
    // The opening (nearest the first clip) stays where it was...
    for (let i = 0; i < 20; i++)
      assert.ok(
        Math.abs(
          spans[i].startMs * ratio + check.plan.delays[i] - spans[i].startMs
        ) < 1e-6
      );
    // ...the rest keeps the plan's shift.
    for (let i = 20; i < LINES; i++) assert.equal(check.plan.delays[i], -3840);
  });

  it('drops a plan when most of its parts are off', () => {
    const heard = heardAt((i) => i * 10_000 * ratio + 6000);
    const check = checkParts(plan(-3840, -2545), spans, subtitle(), heard);
    assert.equal(check.plan, null);
    assert.equal(check.off, 2);
  });

  it('keeps a plan whose parts line up, and skips lines it can’t pair', () => {
    const heard = heardAt((i) => i * 10_000 * ratio + (i < 30 ? -3840 : -2545));
    const good = plan(-3840, -2545);
    assert.equal(checkParts(good, spans, subtitle(), heard).plan, good);
    assert.equal(checkParts(good, spans, subtitle().slice(1), heard).judged, 0);
  });
});

describe('partsWanting', () => {
  const ratio = 1.024;
  const spans = subtitle().map(({ startMs, endMs }) => ({ startMs, endMs }));
  const twoParts: RetimePlan = {
    ratio,
    delays: spans.map((_, i) => (i < 30 ? -3840 : -2545)),
    parts: [
      { fromLine: 0, delayMs: -3840 },
      { fromLine: 30, delayMs: -2545 },
    ],
    fit: 0.94,
    chance: 0.83,
  };

  it('S05E20: reads extra speech only in the part no stretch was read in', () => {
    // Read stretches all fall in the second part (lines 30+, past ~305 s).
    const sampled = [400_000, 450_000, 500_000].map((s) => ({
      startMs: s,
      endMs: s + 20_000,
    }));
    const wanted = partsWanting(twoParts, spans, sampled);
    assert.equal(wanted.length, 2);
    const firstEnd = spans[29].endMs * ratio - 3840;
    for (const ms of wanted) assert.ok(ms >= 0 && ms + 20_000 <= firstEnd);
    // Every part with a stretch of its own: nothing to read.
    assert.deepEqual(
      partsWanting(twoParts, spans, [
        ...sampled,
        { startMs: 100_000, endMs: 120_000 },
      ]),
      []
    );
  });

  it('reads none for a plain single shift, and at most 4 in all', () => {
    const plain: RetimePlan = {
      ratio: 1,
      delays: spans.map(() => -3000),
      parts: [{ fromLine: 0, delayMs: -3000 }],
      fit: 0.9,
      chance: 0.9,
    };
    assert.deepEqual(partsWanting(plain, spans, []), []);
    const many: RetimePlan = {
      ...twoParts,
      parts: [0, 15, 30, 45].map((fromLine) => ({ fromLine, delayMs: -3840 })),
    };
    assert.equal(partsWanting(many, spans, []).length, 4);
  });
});

describe('rankSubtitles', () => {
  beforeEach(() => resetPausedHosts());
  const heard = heardAt((i) => i * 10_000);
  const sources = (texts: Record<string, string | Error>, now = () => 0) => {
    const fetched: string[] = [];
    const kept = new Map<string, number>();
    return {
      fetched,
      kept,
      from: {
        text: async (url: string) => {
          fetched.push(url);
          const t = texts[url];
          if (t instanceof Error) throw t;
          return t;
        },
        kept: async (url: string) => kept.get(url),
        keep: async (url: string, score: number) => void kept.set(url, score),
        now,
      },
    };
  };
  const off = (ms: number) => srt(subtitle(ms));

  it('stops at the first that scores 0.8, fetching 2 at a time', async () => {
    const s = sources({
      'https://a/1': off(0),
      'https://a/2': off(-4000),
      'https://a/3': off(0),
      'https://a/4': off(0),
    });
    const scores = await rankSubtitles(
      ['https://a/1', 'https://a/2', 'https://a/3', 'https://a/4'],
      heard,
      s.from
    );
    assert.deepEqual(s.fetched, ['https://a/1', 'https://a/2']);
    assert.equal(scores.get('https://a/1'), 1);
    assert.equal(scores.get('https://a/2'), 0);
    assert.equal(s.kept.get('https://a/1'), 1);
  });

  it('gives a duplicate its twin’s score and stops after 5 different ones', async () => {
    const urls = Array.from({ length: 8 }, (_, i) => `https://a/${i}`);
    // All off (none stops it early); 1 is a copy of 0.
    const texts: Record<string, string> = {};
    urls.forEach((u, i) => (texts[u] = off(-4000 - (i === 1 ? 0 : i * 1000))));
    const s = sources(texts);
    const scores = await rankSubtitles(urls, heard, s.from);
    assert.equal(scores.get(urls[1]), scores.get(urls[0]));
    // 0..5 hold 5 different ones (1 is 0's twin); 6 and 7 are never fetched.
    assert.deepEqual(s.fetched, urls.slice(0, 6));
  });

  it('uses scores kept from before without fetching', async () => {
    const s = sources({});
    s.kept.set('https://a/1', 0.9);
    const scores = await rankSubtitles(
      ['https://a/1', 'https://a/2'],
      heard,
      s.from
    );
    assert.equal(scores.get('https://a/1'), 0.9);
    assert.equal(s.fetched.includes('https://a/1'), false);
  });

  it('leaves a host that answered 429 alone for 30 minutes', async () => {
    let now = 0;
    const s = sources(
      {
        'https://busy/1': new Error('the subtitle answered 429'),
        'https://busy/2': off(0),
        'https://calm/1': off(0),
      },
      () => now
    );
    let scores = await rankSubtitles(
      ['https://busy/1', 'https://calm/1'],
      heard,
      s.from
    );
    assert.equal(scores.has('https://busy/1'), false);
    assert.equal(scores.get('https://calm/1'), 1);
    now = 29 * 60_000;
    scores = await rankSubtitles(
      ['https://busy/2', 'https://calm/9'],
      heard,
      s.from
    );
    assert.equal(s.fetched.includes('https://busy/2'), false);
    now = 31 * 60_000;
    scores = await rankSubtitles(['https://busy/2'], heard, s.from);
    assert.equal(scores.get('https://busy/2'), 1);
  });
});

describe('rankSubtitles: one bad subtitle', () => {
  beforeEach(() => resetPausedHosts());
  it('skips a missing subtitle without leaving its host alone', async () => {
    const heard = heardAt((i) => i * 10_000);
    const fetched: string[] = [];
    const texts: Record<string, string | Error> = {
      'https://h/gone': new Error('the subtitle answered 404'),
      'https://h/ok': srt(subtitle()),
    };
    const scores = await rankSubtitles(
      ['https://h/gone', 'https://h/ok'],
      heard,
      {
        text: async (url) => {
          fetched.push(url);
          const t = texts[url];
          if (t instanceof Error) throw t;
          return t;
        },
        kept: async () => undefined,
        keep: async () => undefined,
      }
    );
    assert.equal(scores.get('https://h/ok'), 1);
    assert.deepEqual(fetched, ['https://h/gone', 'https://h/ok']);
  });
});

describe('rankedOrder', () => {
  const english = (u: string) => u.startsWith('en');
  it('puts the best English first in English’s places, misfits last; others stay', () => {
    const urls = ['en-a', 'ar-1', 'en-b', 'en-c', 'ar-2', 'en-d'];
    const scores = new Map([
      ['en-a', 0.05],
      ['en-c', 0.84],
      ['en-d', 0.57],
    ]);
    const { order, best } = rankedOrder(urls, english, scores);
    assert.deepEqual(order, ['en-c', 'ar-1', 'en-d', 'en-b', 'ar-2', 'en-a']);
    assert.equal(best, 'en-c');
  });

  it('marks no best and moves no misfit when none fits well', () => {
    const { order, best } = rankedOrder(
      ['en-a', 'en-b'],
      english,
      new Map([
        ['en-a', 0.05],
        ['en-b', 0.2],
      ])
    );
    assert.deepEqual(order, ['en-b', 'en-a']);
    assert.equal(best, undefined);
  });
});
