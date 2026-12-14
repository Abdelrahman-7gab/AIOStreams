import { fileURLToPath } from 'node:url';
import type { OfflineRecognizer } from 'sherpa-onnx-node';
import {
  AGREE_MS,
  MIN_AGREE,
  MIN_AGREE_RESCALED,
  PAST_END_MS,
  RATIOS,
  SAMPLE_RATE,
  WHOLE_LIMIT_MS,
} from './align.js';
import { plainCueText, type SubtitleCue } from './cues.js';
import type { RetimePlan } from './plan.js';

/*
 * Timing by words, for files whose speech alone doesn't settle it (music,
 * people talking over each other): the speech stretches are transcribed by a
 * small English model (NVIDIA Parakeet 110M, through sherpa-onnx) and the
 * words heard are found in the subtitle's text. One word can be said many
 * times, but many words heard in a stretch only agree on one shift.
 */

/** A word heard in the file, and when it starts, in file time. */
export interface HeardWord {
  word: string;
  atMs: number;
}

/** A stretch of the file and the words heard in it. */
export interface WordStretch {
  startMs: number;
  words: HeardWord[];
}

/** How a subtitle lines up with the words heard, for logs and plans. */
export interface WordMatch {
  plan: RetimePlan | null;
  /** Each stretch's delay, or null where its words agreed on none clearly. */
  stretches: (number | null)[];
  agreeing: number;
  /** Words heard in all, and how many of them the subtitle has. */
  heard: number;
  known: number;
}

/** `SUBTITLE_WORD_SYNC=off` skips transcribing; on by default with speech sync. */
export const wordSyncEnabled = () =>
  process.env.SUBTITLE_WORD_SYNC?.toLowerCase() !== 'off';

const MODEL_DIR = fileURLToPath(
  new URL('../../../../resources/parakeet/', import.meta.url)
);

let recognizer: Promise<OfflineRecognizer> | null = null;

function asr(): Promise<OfflineRecognizer> {
  recognizer ??= (async () => {
    const mod = await import('sherpa-onnx-node');
    const { OfflineRecognizer } =
      (mod as unknown as { default?: typeof mod }).default ?? mod;
    return OfflineRecognizer.createAsync({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        nemoCtc: { model: `${MODEL_DIR}model.int8.onnx` },
        tokens: `${MODEL_DIR}tokens.txt`,
        // One thread per stretch, the stretches side by side: on the server's
        // four cores five stretches took 1.5 s, against 3.2 s one at a time.
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
    });
  })().catch((error) => {
    recognizer = null;
    throw error;
  });
  return recognizer;
}

/** A word as both sides are compared: lower case, letters and digits only. */
export const normalWord = (word: string) =>
  word.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The model's tokens joined into words: a token starting with a space starts one. */
export function wordsOf(
  tokens: string[],
  timestamps: number[],
  offsetMs: number
): HeardWord[] {
  const words: HeardWord[] = [];
  let word = '';
  let atMs: number | null = 0;
  const flush = () => {
    const normal = normalWord(word);
    // A word the model gave no time for can't vote on a shift: skipped.
    if (normal && atMs !== null) words.push({ word: normal, atMs });
  };
  tokens.forEach((token, i) => {
    if (!word || token.startsWith(' ')) {
      flush();
      word = token;
      const at = timestamps[i];
      atMs =
        typeof at === 'number' && Number.isFinite(at)
          ? offsetMs + at * 1000
          : null;
    } else word += token;
  });
  flush();
  return words;
}

/**
 * The words heard in each of `audio` (16 kHz mono), side by side, each
 * stretch starting at `startsMs` in the file.
 */
export async function transcribe(
  audio: Float32Array[],
  startsMs: number[]
): Promise<HeardWord[][]> {
  const run = await asr();
  return Promise.all(
    audio.map(async (samples, i) => {
      const stream = run.createStream();
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
      const result = await run.decodeAsync(stream);
      return wordsOf(result.tokens, result.timestamps, startsMs[i]);
    })
  );
}

/** Shifts further than `WHOLE_LIMIT_MS` aren't looked for. */
const LIMIT_MS = WHOLE_LIMIT_MS;
const BIN_MS = 100;
/** Bins either side a peak gathers: word times inside a line are estimates. */
const SPREAD_BINS = 3;
/** Words shorter than this or said more often than `MAX_SAID` times match too much to tell. */
const MIN_LETTERS = 3;
const MAX_SAID = 8;
/** A stretch's peak: this many words agreeing, and twice any other shift. */
const MIN_SCORE = 3;
const MIN_LEAD = 2;
/** Another shift closer than this is the same one, blurred. */
const APART_MS = 1500;

/** When each word of `cues` is said, estimated: placed evenly from its line's start. */
function wordTimes(cues: SubtitleCue[]): Map<string, number[]> {
  const times = new Map<string, number[]>();
  for (const cue of cues) {
    const words = plainCueText(cue.text)
      .split(/\s+/)
      .map(normalWord)
      .filter(Boolean);
    const length = Math.max(0, cue.endMs - cue.startMs);
    words.forEach((word, k) => {
      if (word.length < MIN_LETTERS) return;
      const at = cue.startMs + (k / words.length) * length;
      const list = times.get(word);
      if (list) list.push(at);
      else times.set(word, [at]);
    });
  }
  return times;
}

/** The shift the words of one stretch agree on at `ratio`, or null. */
function stretchDelay(
  words: HeardWord[],
  times: Map<string, number[]>,
  ratio: number
): { delayMs: number; score: number } | null {
  const bins = new Map<number, number>();
  const deltas: number[] = [];
  for (const { word, atMs } of words) {
    // Only where this word could be said for a shift within `LIMIT_MS`; a word
    // said all through an episode can still be rare there.
    const said = (times.get(word) ?? []).filter(
      (at) => Math.abs(atMs - at * ratio) <= LIMIT_MS
    );
    if (!said.length || said.length > MAX_SAID) continue;
    // A vote for each place: the right shift gathers one from every word
    // that matches, the wrong ones spread across thousands of bins.
    for (const at of said) {
      const delta = atMs - at * ratio;
      const bin = Math.round(delta / BIN_MS);
      bins.set(bin, (bins.get(bin) ?? 0) + 1);
      deltas.push(delta);
    }
  }
  const scoreAt = (bin: number) => {
    let sum = 0;
    for (let b = bin - SPREAD_BINS; b <= bin + SPREAD_BINS; b++)
      sum += bins.get(b) ?? 0;
    return sum;
  };
  let peak = 0;
  let best = 0;
  for (const bin of bins.keys()) {
    const score = scoreAt(bin);
    if (score > best) [peak, best] = [bin, score];
  }
  if (best < MIN_SCORE) return null;
  const apart = APART_MS / BIN_MS;
  let runner = 0;
  for (const bin of bins.keys())
    if (Math.abs(bin - peak) > apart) runner = Math.max(runner, scoreAt(bin));
  if (best < MIN_LEAD * runner) return null;
  const near = deltas.filter(
    (d) => Math.abs(d - peak * BIN_MS) <= (SPREAD_BINS + 0.5) * BIN_MS
  );
  const delayMs = near.reduce((sum, d) => sum + d, 0) / near.length;
  return { delayMs, score: best };
}

/**
 * How to retime `cues` to the words heard in `stretches`: one frame rate and
 * one delay, kept only when enough stretches each find the same one clearly
 * (one more for a frame-rate change), and the subtitle then still ends
 * inside the file (`fileEndMs`).
 */
export function planFromWords(
  stretches: WordStretch[],
  cues: SubtitleCue[],
  fileEndMs: number
): WordMatch {
  const times = wordTimes(cues);
  const heard = stretches.reduce((sum, s) => sum + s.words.length, 0);
  const known = stretches.reduce(
    (sum, s) => sum + s.words.filter((w) => times.has(w.word)).length,
    0
  );
  // Ratio 1 first: it is the result when no hypothesis passes, and wins ties.
  const ratios = [1, ...RATIOS.filter((r) => r !== 1)];
  const lastLine = Math.max(...cues.map((c) => c.endMs));
  let fallback: WordMatch | null = null;
  let best: WordMatch | null = null;
  for (const ratio of ratios) {
    const minAgree = ratio === 1 ? MIN_AGREE : MIN_AGREE_RESCALED;
    const found = stretches.map((s) => stretchDelay(s.words, times, ratio));
    const delays = found.map((f) => (f ? Math.round(f.delayMs) : null));
    const clear = delays.filter((d): d is number => d !== null);
    const middle = [...clear].sort((a, b) => a - b)[clear.length >> 1] ?? 0;
    const agreeing = clear.filter((d) => Math.abs(d - middle) <= AGREE_MS);
    const match: WordMatch = {
      plan: null,
      stretches: delays,
      agreeing: agreeing.length,
      heard,
      known,
    };
    if (ratio === 1) fallback = match;
    if (agreeing.length < minAgree) continue;
    const delayMs = Math.round(
      agreeing.reduce((a, b) => a + b, 0) / agreeing.length
    );
    if (lastLine * ratio + delayMs > fileEndMs + PAST_END_MS) continue;
    // The most stretches agreeing wins, the earlier hypothesis on a tie.
    if (best && agreeing.length <= best.agreeing) continue;
    match.plan = {
      ratio,
      delays: cues.map(() => delayMs),
      parts: [{ fromLine: 0, delayMs }],
      fit: agreeing.length / stretches.length,
      chance: 0,
    };
    best = match;
  }
  return best ?? fallback!;
}
