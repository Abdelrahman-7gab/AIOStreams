import type { Span } from './align.js';

/*
 * Where a subtitle's delay changes partway (a scene added or cut, an ad break,
 * two parts joined), found the way ffsubsync's split aligner finds it:
 * `compute_split_offsets` in ffsubsync/split_aligner.py (MIT,
 * github.com/smacke/ffsubsync), itself alass's idea (github.com/kaegi/alass).
 *
 * Every line may take its own delay, but each change of delay between one
 * line and the next costs `penaltyMs` of overlap. A line's rating at a delay
 * is how much of it the reference's speech covers, less a share of the speech
 * just outside its edges, so a line prefers a block of speech its own size.
 * The reference is a 0/1 signal at 100 Hz, so each rating is two lookups in
 * its running sum, and the whole search is lines × delays.
 */

/** ffsubsync works at 100 Hz: one sample is 10 ms. */
const SAMPLE_MS = 10;
/** ffsubsync's defaults: a change costs 5 s of overlap; the edge term weighs a quarter. */
const PENALTY_MS = 5000;
const LENGTH_PENALTY = 0.25;
/** The guard band outside a line's edges: its own length, at most 2 s. */
const MAX_GUARD_MS = 2000;

export interface SplitOptions {
  /** Delays tried run from `centerMs - limitMs` to `centerMs + limitMs`. */
  centerMs: number;
  limitMs: number;
  /** Spacing of the delays tried. */
  stepMs?: number;
  penaltyMs?: number;
}

/**
 * One delay per line of `target` (in its order, which must be by time), each
 * from the grid around `centerMs`, changing only where the change pays for
 * itself. Lines that show for no time (not dialogue) rate nothing and keep a
 * neighbour's delay. Empty when there is nothing to match.
 */
export function splitDelays(
  reference: Span[],
  target: Span[],
  { centerMs, limitMs, stepMs = 20, penaltyMs = PENALTY_MS }: SplitOptions
): number[] {
  const n = target.length;
  if (!n || !reference.length) return [];
  const endMs = Math.max(...reference.map((r) => r.endMs));
  const samples = Math.ceil(endMs / SAMPLE_MS) + 1;
  const signal = new Uint8Array(samples);
  for (const r of reference) {
    const from = Math.max(0, Math.floor(r.startMs / SAMPLE_MS));
    const to = Math.min(samples, Math.ceil(r.endMs / SAMPLE_MS));
    signal.fill(1, from, to);
  }
  // cumsum[k] = speech in samples [0, k); flat beyond both ends.
  const cumsum = new Float64Array(samples + 1);
  for (let k = 0; k < samples; k++) cumsum[k + 1] = cumsum[k] + signal[k];
  const total = cumsum[samples];
  // The running sum at a fractional sample: exact, since the signal is a step.
  const at = (pos: number) => {
    if (pos <= 0) return 0;
    if (pos >= samples) return total;
    const lo = Math.floor(pos);
    return cumsum[lo] + signal[lo] * (pos - lo);
  };

  const steps = Math.max(1, Math.round(limitMs / stepMs));
  const count = 2 * steps + 1;
  const offsets = new Float64Array(count);
  for (let o = 0; o < count; o++)
    offsets[o] = (centerMs + (o - steps) * stepMs) / SAMPLE_MS;
  const penalty = penaltyMs / SAMPLE_MS;

  const rating = (i: number, out: Float64Array) => {
    const start = target[i].startMs / SAMPLE_MS;
    const end = target[i].endMs / SAMPLE_MS;
    if (!(end > start)) return out.fill(0);
    const guard = Math.min(end - start, MAX_GUARD_MS / SAMPLE_MS);
    for (let o = 0; o < count; o++) {
      const s = start + offsets[o];
      const e = end + offsets[o];
      const cs = at(s);
      const ce = at(e);
      const before = cs - at(s - guard);
      const after = at(e + guard) - ce;
      out[o] = ce - cs - LENGTH_PENALTY * (before + after);
    }
    return out;
  };

  // dp[o]: the best total for lines 0..i with line i at offset o. back[i][o]
  // is -1 where line i kept line i-1's offset, else the offset it jumped from.
  let dp = rating(0, new Float64Array(count));
  const row = new Float64Array(count);
  const back: Int16Array[] = [new Int16Array(0)];
  for (let i = 1; i < n; i++) {
    let best = 0;
    for (let o = 1; o < count; o++) if (dp[o] > dp[best]) best = o;
    const jump = dp[best] - penalty;
    rating(i, row);
    const from = new Int16Array(count);
    const next = new Float64Array(count);
    for (let o = 0; o < count; o++) {
      const jumped = jump > dp[o];
      from[o] = jumped ? best : -1;
      next[o] = row[o] + (jumped ? jump : dp[o]);
    }
    back.push(from);
    dp = next;
  }
  let cur = 0;
  for (let o = 1; o < count; o++) if (dp[o] > dp[cur]) cur = o;
  const chosen = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    chosen[i] = Math.round(offsets[cur] * SAMPLE_MS);
    if (i > 0 && back[i][cur] >= 0) cur = back[i][cur];
  }
  return chosen;
}

/** The delays of `delays`' runs at least `minLines` long, in order of appearance. */
export function runDelays(delays: number[], minLines: number): number[] {
  const found: number[] = [];
  let start = 0;
  for (let i = 1; i <= delays.length; i++) {
    if (i < delays.length && delays[i] === delays[start]) continue;
    if (i - start >= minLines && !found.includes(delays[start]))
      found.push(delays[start]);
    start = i;
  }
  return found;
}
