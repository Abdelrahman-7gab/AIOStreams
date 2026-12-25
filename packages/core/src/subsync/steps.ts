import type { Span } from './align.js';
import type { RetimePlan } from './plan.js';
import {
  planLineRetime,
  retimeAt,
  retimeTimeline,
  withinOneSecond,
  type CueInterval,
} from './subsyncer/line-retime.js';

/**
 * A translated subtitle whose delay jumps in steps (ad breaks cut from the
 * file, or put in), timed by SubSyncer's step-wise retime
 * (src/verify/line-retime.ts): a Viterbi pass over where each stretch's
 * pattern of speech and silence lines up on a 0.5 s grid, which survives a
 * translation merging and splitting lines. Kept only as SubSyncer keeps it:
 * once moved, the subtitle must be within a second of every trusted track, in
 * every third of the file, well beyond chance. Null when it isn't.
 */
export function planSteps(
  subtitle: Span[],
  trusted: Span[][]
): (RetimePlan & { steps: number; matched: number }) | null {
  const refs = trusted.filter((r) => r.length);
  if (!refs.length) return null;
  // Lines that say no one speaks (zero length) line up with nothing.
  const spoken = subtitle.filter((s) => s.endMs > s.startMs);
  const starts = spoken.map((s) => s.startMs / 1000);
  const cues: CueInterval[] = spoken.map((s) => ({
    start: s.startMs / 1000,
    end: s.endMs / 1000,
  }));
  const refOf = (r: Span[]) => {
    const sorted = r
      .filter((s) => s.endMs > s.startMs)
      .sort((a, b) => a.startMs - b.startMs);
    return {
      starts: sorted.map((s) => s.startMs / 1000),
      cues: sorted.map((s) => ({
        start: s.startMs / 1000,
        end: s.endMs / 1000,
      })),
    };
  };
  const [main, ...others] = refs.map(refOf);
  const plan = planLineRetime(starts, main.starts, {
    cues,
    referenceCues: main.cues,
  });
  if (!plan) return null;
  const moved = retimeTimeline(starts, plan);
  if (![main, ...others].every((r) => withinOneSecond(moved, r.starts)))
    return null;
  // Every line, spoken or not, moves by the step its start falls in.
  const delays = subtitle.map((s) =>
    Math.round(retimeAt(plan, s.startMs / 1000) * 1000 - s.startMs)
  );
  const parts = plan.segments.map((seg) => {
    const from = subtitle.findIndex((s) => s.startMs / 1000 >= seg.from - 1e-6);
    return {
      fromLine: Math.max(0, from),
      delayMs: Math.round(seg.delta * 1000),
    };
  });
  return {
    ratio: 1,
    delays,
    parts,
    fit: plan.matched,
    chance: 0,
    steps: plan.segments.length,
    matched: plan.matched,
  };
}
