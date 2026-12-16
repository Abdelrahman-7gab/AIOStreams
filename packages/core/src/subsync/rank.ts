import type { Span } from './align.js';
import { parseSubtitle, plainCueText, type SubtitleCue } from './cues.js';
import type { RetimePlan } from './plan.js';
import { normalWord, type HeardWord } from './words.js';

/**
 * How well subtitles fit a file, by the words heard in it: a heard word
 * counts when a line shown around its time says it.
 */

/** How far from a line's time a heard word still counts for it. */
const NEAR_MS = 700;
/** Shorter words are too common to tell subtitles apart. */
const MIN_LETTERS = 3;

const cueWords = (cue: SubtitleCue) =>
  new Set(plainCueText(cue.text).split(/\s+/).map(normalWord).filter(Boolean));

/**
 * The share of `heard` words (of 3+ letters) that a line of `cues` says
 * within 0.7 s of hearing it, each line moved by `move` first. 0 with none heard.
 */
export function wordScore(
  heard: HeardWord[],
  cues: SubtitleCue[],
  move: (ms: number, line: number) => number = (ms) => ms
): number {
  const words = heard.filter((w) => w.word.length >= MIN_LETTERS);
  if (!words.length) return 0;
  const lines = cues.map((c, i) => ({
    startMs: move(c.startMs, i),
    endMs: move(c.endMs, i),
    says: cueWords(c),
  }));
  const found = words.filter((w) =>
    lines.some(
      (l) =>
        l.startMs - NEAR_MS <= w.atMs &&
        w.atMs <= l.endMs + NEAR_MS &&
        l.says.has(w.word)
    )
  ).length;
  return found / words.length;
}

/** A part whose lines say fewer of the words heard around them than this is off. */
const PART_FITS = 0.25;
/** Fewer words heard in a stretch than this, and it can't be judged. */
const MIN_PART_WORDS = 8;
/** Heard words further apart than this belong to different stretches of speech. */
const STRETCH_GAP_MS = 15_000;

export interface PartCheck {
  plan: RetimePlan | null;
  /** Stretches of speech judged, and how many of them didn't line up. */
  judged: number;
  off: number;
}

/**
 * `plan` checked against the words heard, one stretch of speech at a time
 * within each part: lines nearest a stretch their words don't fit are left
 * where they were, even when the rest of their part lines up, and the plan is
 * dropped when most of the stretches judged don't fit. `spans` are the plan's lines; `cues` their text, line
 * for line (no check when they don't pair up).
 */
export function checkParts(
  plan: RetimePlan,
  spans: Span[],
  cues: SubtitleCue[],
  heard: HeardWord[]
): PartCheck {
  if (cues.length !== spans.length || !spans.length)
    return { plan, judged: 0, off: 0 };
  const delayAt = (i: number) => plan.delays[i] ?? plan.parts[0].delayMs;
  const move = (ms: number, i: number) => ms * plan.ratio + delayAt(i);
  const delays = spans.map((_, i) => delayAt(i));
  let judged = 0;
  let off = 0;
  plan.parts.forEach((part, p) => {
    const from = part.fromLine;
    const to = (plan.parts[p + 1]?.fromLine ?? spans.length) - 1;
    if (to < from) return;
    const at = (i: number) => move(spans[i].startMs, i);
    const near = heard
      .filter(
        (w) =>
          w.word.length >= MIN_LETTERS &&
          w.atMs >= at(from) - NEAR_MS &&
          w.atMs <= move(spans[to].endMs, to) + NEAR_MS
      )
      .sort((a, b) => a.atMs - b.atMs);
    // The part's speech, split where nothing was heard for a while.
    const stretches: HeardWord[][] = [];
    for (const w of near) {
      const last = stretches.at(-1);
      if (last && w.atMs - last.at(-1)!.atMs <= STRETCH_GAP_MS) last.push(w);
      else stretches.push([w]);
    }
    const lines = cues.slice(from, to + 1);
    const verdicts = stretches
      .filter((words) => words.length >= MIN_PART_WORDS)
      .map((words) => ({
        startMs: words[0].atMs,
        endMs: words.at(-1)!.atMs,
        fits:
          wordScore(words, lines, (ms, i) => move(ms, from + i)) >= PART_FITS,
      }));
    judged += verdicts.length;
    off += verdicts.filter((v) => !v.fits).length;
    if (verdicts.every((v) => v.fits)) return;
    for (let i = from; i <= to; i++) {
      const t = at(i);
      const gap = (v: (typeof verdicts)[number]) =>
        t < v.startMs ? v.startMs - t : Math.max(0, t - v.endMs);
      const nearest = verdicts.reduce((a, b) => (gap(b) < gap(a) ? b : a));
      // Unmoved: what the ratio does to its start, undone.
      if (!nearest.fits) delays[i] = spans[i].startMs * (1 - plan.ratio);
    }
  });
  if (!off) return { plan, judged, off };
  if (off * 2 > judged) return { plan: null, judged, off };
  return { plan: { ...plan, delays }, judged, off };
}

/** A stretch of speech read, in file time. */
const STRETCH_MS = 20_000;
/** Extra stretches read in a part with none, and for a file at most. */
export const EXTRA_PER_PART = 2;
export const MAX_EXTRA = 4;

/**
 * Where to read extra speech for `plan`: in each part no `sampled` stretch
 * falls in, `EXTRA_PER_PART` 20 s stretches spread inside it (file time, ms),
 * `MAX_EXTRA` in all. None for a plain single shift: nothing to check part by part.
 */
export function partsWanting(
  plan: RetimePlan,
  spans: Span[],
  sampled: { startMs: number; endMs: number }[],
  max = MAX_EXTRA
): number[] {
  if (plan.ratio === 1 && plan.parts.length < 2) return [];
  const delayAt = (i: number) => plan.delays[i] ?? plan.parts[0].delayMs;
  const move = (ms: number, i: number) => ms * plan.ratio + delayAt(i);
  const starts: number[] = [];
  plan.parts.forEach((part, p) => {
    const from = part.fromLine;
    const to = (plan.parts[p + 1]?.fromLine ?? spans.length) - 1;
    if (to < from) return;
    const a = Math.max(0, move(spans[from].startMs, from));
    const b = move(spans[to].endMs, to);
    if (sampled.some((s) => s.startMs < b && s.endMs > a)) return;
    const room = Math.max(0, b - a - STRETCH_MS);
    for (let k = 1; k <= EXTRA_PER_PART; k++)
      starts.push(Math.round(a + (room * k) / (EXTRA_PER_PART + 1)));
  });
  return starts.slice(0, max);
}

/** English subtitles scored for one file, at most. */
export const MAX_RANKED = 5;
/** A subtitle scoring this needs no rival. */
export const GOOD_ENOUGH = 0.8;
/** Under this, with a better one listed, a subtitle is for another cut. */
export const MISFIT = 0.3;
/** Downloads at once. */
const AT_ONCE = 2;
/** Subtitles fetched, duplicates included, at most. */
const MAX_FETCHED = 10;
/** How long a subtitle host that failed is left alone. */
export const HOST_PAUSE_MS = 30 * 60_000;
/** Errors that say the host itself is in trouble, not one subtitle. */
const HOST_TROUBLE =
  /\b(?:429|5\d\d)\b|time ?out|timed out|abort|ECONN|ENOTFOUND|EAI_AGAIN|socket|fetch failed/i;

const pausedHosts = new Map<string, number>();
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export interface RankSources {
  /** A subtitle's text; throws when its host fails. */
  text(url: string): Promise<string>;
  /** A score kept from before, if any. */
  kept(url: string): Promise<number | undefined>;
  keep(url: string, score: number): Promise<void>;
  now?: () => number;
}

/**
 * Scores `urls` (in the order listed) by `heard`: up to 5 different ones,
 * 2 downloads at a time, stopping at one that scores 0.8. A duplicate (same
 * number of lines, same first and last times) takes its twin's score. A host
 * that fails is skipped for half an hour.
 */
export async function rankSubtitles(
  urls: string[],
  heard: HeardWord[],
  from: RankSources
): Promise<Map<string, number>> {
  const now = from.now ?? Date.now;
  const scores = new Map<string, number>();
  const twins = new Map<string, number>();
  let fetched = 0;
  let different = 0;
  const goodFound = () => [...scores.values()].some((s) => s >= GOOD_ENOUGH);
  const scoreOne = async (url: string) => {
    const kept = await from.kept(url).catch(() => undefined);
    if (kept !== undefined) {
      different++;
      scores.set(url, kept);
      return;
    }
    const host = hostOf(url);
    if ((pausedHosts.get(host) ?? 0) > now()) return;
    if (fetched >= MAX_FETCHED || different >= MAX_RANKED || goodFound())
      return;
    fetched++;
    let cues: SubtitleCue[];
    try {
      cues = parseSubtitle(await from.text(url));
    } catch (error) {
      // A missing or stand-in subtitle is skipped alone; a host in trouble
      // is left alone a while.
      if (
        HOST_TROUBLE.test(
          error instanceof Error ? error.message : String(error)
        )
      )
        pausedHosts.set(host, now() + HOST_PAUSE_MS);
      return;
    }
    if (!cues.length) return;
    const shape = `${cues.length}|${cues[0].startMs}|${cues.at(-1)!.endMs}`;
    let score = twins.get(shape);
    if (score === undefined) {
      score = wordScore(heard, cues);
      twins.set(shape, score);
      different++;
    }
    scores.set(url, score);
    await from.keep(url, score).catch(() => undefined);
  };
  for (let i = 0; i < urls.length; i += AT_ONCE) {
    if (different >= MAX_RANKED || goodFound()) break;
    await Promise.all(urls.slice(i, i + AT_ONCE).map(scoreOne));
  }
  return scores;
}

/** Forgets paused hosts: for tests. */
export const resetPausedHosts = () => pausedHosts.clear();

/**
 * The order to show `urls` in: in English's places, the best scored first,
 * then the unscored as listed, then misfits (when a good one is listed).
 */
export function rankedOrder(
  urls: string[],
  english: (url: string) => boolean,
  scores: ReadonlyMap<string, number>
): { order: string[]; best?: string } {
  const top = Math.max(0, ...scores.values());
  const misfit = (u: string) =>
    top >= GOOD_ENOUGH / 2 && (scores.get(u) ?? 1) < MISFIT;
  const eng = urls.filter(english);
  const scored = eng
    .filter((u) => scores.has(u) && !misfit(u))
    .sort((a, b) => scores.get(b)! - scores.get(a)!);
  const ranked = [
    ...scored,
    ...eng.filter((u) => !scores.has(u)),
    ...eng.filter(misfit),
  ];
  let next = 0;
  const order = urls.map((u) => (english(u) ? ranked[next++] : u));
  const best = scored[0];
  return {
    order,
    best: best && scores.get(best)! >= GOOD_ENOUGH / 2 ? best : undefined,
  };
}
