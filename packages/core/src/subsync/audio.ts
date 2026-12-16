import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appConfig } from '../utils/index.js';
import { withLoopbackUrl } from '../media-info/loopback.js';
import { httpReader } from '../media-info/readers.js';
import {
  AGREE_MS,
  alignSubtitles,
  MIN_AGREE,
  MIN_AGREE_RESCALED,
  PAST_END_MS,
  SAMPLE_RATE as RATE,
  WHOLE_LIMIT_MS,
  type Span,
} from './align.js';
import type { RetimePlan } from './plan.js';
import { transcribe, wordSyncEnabled, type HeardWord } from './words.js';

/*
 * When a file has no subtitle of its own, its speech stands in: a few short
 * stretches of its audio, spread across it, are fetched by range and run
 * through a speech detector (Silero VAD), and a subtitle is matched against
 * when people talk. Only stretches are read, so a whole episode costs a few
 * tens of megabytes and seconds, not the whole file.
 */

/** Where in the file the stretches start, as shares of its length. */
const AT = [0.1, 0.3, 0.5, 0.7, 0.9];
// 20 s, not 30: the audio comes with its video, so a 1080p file's 30 s
// samples took 13 s to download; a third fewer bytes.
const STRETCH_S = 20;
/** Silero's frame at 16 kHz, and the samples of the frame before it it is shown. */
const FRAME = 512;
const CONTEXT = 64;
const FRAME_MS = (FRAME / RATE) * 1000;
/**
 * Speech starts above `ON` and ends below `OFF`: low, as lapse finds, since
 * the matching forgives noise taken for speech better than missed speech.
 */
const ON = 0.3;
const OFF = 0.2;
/** Quiet audio is raised until its loud end (90th percentile) reaches this, at most `MAX_BOOST` times. */
const LOUD_RMS = 0.1;
const MAX_BOOST = 12;
const MIN_SPEECH_MS = 250;
/** Shorter pauses don't end speech. */
const MIN_PAUSE_MS = 100;
// The whole's search (WHOLE_LIMIT_MS in align.ts) is no wider than an intro or
// a recap: a wider one lets a dense subtitle fit five samples by chance (seen:
// sped up 4% and moved 162 s).
/** How far one stretch may be from the whole's delay. */
const STRETCH_LIMIT_MS = 5000;
const FFMPEG_TIMEOUT_MS = 30_000;

export type AudioSyncMode = 'off' | 'measure' | 'on';

/**
 * `SUBTITLE_AUDIO_SYNC`: `on` retimes files without a subtitle of their own
 * to their speech; `measure` (the default) only logs what it would do, and how
 * it compares with the file's own subtitle where there is one; `off` skips it.
 */
export function audioSyncMode(): AudioSyncMode {
  const mode = process.env.SUBTITLE_AUDIO_SYNC?.toLowerCase();
  return mode === 'on' || mode === 'off' ? mode : 'measure';
}

/** One stretch of the file and when people speak in it, in file time. */
export interface SpeechStretch {
  startMs: number;
  endMs: number;
  speech: Span[];
  /** The words heard in it, when transcribing ran. */
  words?: HeardWord[];
}

/** How a speech read went, for logs: transcribing's time, or why it didn't run. */
export interface SpeechRead {
  stretches: SpeechStretch[];
  /** The stretches' audio, kept when they weren't transcribed, to transcribe if needed. */
  samples?: Float32Array[];
  wordsMs?: number;
  wordsError?: string;
}

const MODEL = fileURLToPath(
  new URL('../../../../resources/silero_vad.onnx', import.meta.url)
);
const ffmpegPath = () => process.env.FFMPEG_PATH || 'ffmpeg';

type Ort = typeof import('onnxruntime-node');
let session: Promise<{
  ort: Ort;
  vad: import('onnxruntime-node').InferenceSession;
}> | null = null;

function model() {
  session ??= (async () => {
    const ort = await import('onnxruntime-node');
    const vad = await ort.InferenceSession.create(MODEL, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    return { ort, vad };
  })().catch((error) => {
    session = null;
    throw error;
  });
  return session;
}

/**
 * Silero's speech chance for each frame of every stretch, the stretches run
 * side by side as one batch.
 */
async function speechChances(stretches: Float32Array[]): Promise<number[][]> {
  const { ort, vad } = await model();
  const batch = stretches.length;
  const frames = Math.max(
    0,
    ...stretches.map((s) => Math.floor(s.length / FRAME))
  );
  let state = new ort.Tensor('float32', new Float32Array(2 * batch * 128), [
    2,
    batch,
    128,
  ]);
  const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(RATE)]), []);
  const width = CONTEXT + FRAME;
  const chances = stretches.map(() => [] as number[]);
  for (let f = 0; f < frames; f++) {
    const input = new Float32Array(batch * width);
    stretches.forEach((s, b) => {
      const from = f * FRAME - CONTEXT;
      for (let i = 0; i < width; i++) {
        const at = from + i;
        input[b * width + i] = at >= 0 && at < s.length ? s[at] : 0;
      }
    });
    const out = await vad.run({
      input: new ort.Tensor('float32', input, [batch, width]),
      state,
      sr,
    });
    state = out.stateN as typeof state;
    const p = out.output.data as Float32Array;
    // Only frames inside a stretch's own audio: past it they are zero padding.
    for (let b = 0; b < batch; b++)
      if (f < Math.floor(stretches[b].length / FRAME)) chances[b].push(p[b]);
  }
  return chances;
}

/** Frames' speech chances as spans of speech, `offsetMs` added. */
export function speechSpans(
  chances: number[],
  offsetMs: number,
  on = ON,
  off = OFF
): Span[] {
  const spans: Span[] = [];
  let start = -1;
  let quietSince = -1;
  const close = (endFrame: number) => {
    const startMs = start * FRAME_MS;
    const endMs = endFrame * FRAME_MS;
    // Spans only close after a pause of `MIN_PAUSE_MS`, so none need joining.
    if (endMs - startMs >= MIN_SPEECH_MS)
      spans.push({ startMs: startMs + offsetMs, endMs: endMs + offsetMs });
    start = -1;
  };
  chances.forEach((p, f) => {
    if (start < 0) {
      if (p >= on) {
        start = f;
        quietSince = -1;
      }
    } else if (p < off) {
      if (quietSince < 0) quietSince = f;
      if ((f - quietSince) * FRAME_MS >= MIN_PAUSE_MS) close(quietSince);
    } else quietSince = -1;
  });
  if (start >= 0) close(quietSince >= 0 ? quietSince : chances.length);
  return spans;
}

/** Stricter thresholds, for music or shouting heard as one long stretch of talk. */
const STRICTER = [
  [0.5, 0.35],
  [0.7, 0.5],
  [0.85, 0.7],
] as const;
/** Longer than any line: a span like this is noise joined to speech. */
const RUN_ON_MS = 8000;

const runsOn = (spans: Span[]) =>
  spans.some((s) => s.endMs - s.startMs > RUN_ON_MS);

/**
 * A stretch's speech, cut at stricter thresholds while it is a run-on block
 * (Hell's Kitchen: 1 span of 13 s in one stretch, nothing to align). A cut that
 * leaves fewer than 2 spans is passed over for the next stricter one.
 */
export function stretchSpeech(chances: number[], offsetMs: number): Span[] {
  let spans = speechSpans(chances, offsetMs);
  for (const [on, off] of STRICTER) {
    if (!runsOn(spans)) break;
    const stricter = speechSpans(chances, offsetMs, on, off);
    if (stricter.length >= 2) spans = stricter;
  }
  return spans;
}

function run(path: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(path, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => (err = (err + b).slice(-500)));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else
        reject(
          new Error(
            `${path} ${timedOut ? `timed out after ${timeoutMs} ms` : `ended with ${code}`}: ${err.trim()}`
          )
        );
    });
  });
}

/**
 * Only http(s) and file urls reach ffmpeg and ffprobe: anything else, a value
 * starting with '-' above all, would be read as an option.
 */
function safeUrl(url: string): boolean {
  return /^(https?|file):[/][/]/i.test(url);
}

function durationOf(url: string, ffprobe: string): Promise<number | null> {
  return new Promise((resolve) => {
    if (!safeUrl(url)) return resolve(null);
    execFile(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=nw=1:nk=1',
        url,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
      (error, stdout) => {
        const s = Number(String(stdout).trim());
        resolve(!error && s > 0 ? s : null);
      }
    );
  });
}

/** A stretch of audio as 16 kHz mono samples. */
async function stretchAudio(url: string, fromS: number): Promise<Float32Array> {
  if (!safeUrl(url)) throw new Error('Not an http(s) or file url');
  const pcm = await run(
    ffmpegPath(),
    [
      ...['-nostdin', '-hide_banner', '-loglevel', 'error'],
      ...['-ss', fromS.toFixed(3), '-t', String(STRETCH_S), '-i', url],
      ...['-map', '0:a:0', '-vn', '-sn', '-dn'],
      ...['-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'],
    ],
    FFMPEG_TIMEOUT_MS
  );
  const samples = new Float32Array(pcm.length >> 1);
  for (let i = 0; i < samples.length; i++)
    samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return normalised(samples);
}

/** `samples` raised so quietly mixed dialogue reaches Silero at a usual level (lapse's gain step). */
export function normalised(samples: Float32Array): Float32Array {
  const rms: number[] = [];
  for (let at = 0; at + FRAME <= samples.length; at += FRAME) {
    let sum = 0;
    for (let i = at; i < at + FRAME; i++) sum += samples[i] * samples[i];
    rms.push(Math.sqrt(sum / FRAME));
  }
  if (!rms.length) return samples;
  rms.sort((a, b) => a - b);
  const loud = rms[Math.floor(rms.length * 0.9)];
  const boost =
    loud > 0 ? Math.min(MAX_BOOST, Math.max(1, LOUD_RMS / loud)) : 1;
  if (boost === 1) return samples;
  for (let i = 0; i < samples.length; i++)
    samples[i] = Math.max(-1, Math.min(1, samples[i] * boost));
  return samples;
}

/**
 * Bytes the five stretches may read: audio is interleaved with the video, so
 * 20 s of a high-bitrate film is tens of MB, plus ffmpeg's read-ahead. The
 * probe's 96 MB stopped them on 1080p files (seen 2026-12-13).
 */
const SPEECH_READ_CAP = 600 * 1024 * 1024;

/**
 * When people speak in stretches spread across the file at `url`; null when
 * it can't be read or isn't long enough to sample. `timeoutMs` bounds it all.
 */
export async function readSpeech(
  url: string,
  timeoutMs: number,
  words = wordSyncEnabled()
): Promise<SpeechRead | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    // The probe's reader: it checks the answer is the file, not an error clip.
    const file = await httpReader(url, abort.signal, {}, SPEECH_READ_CAP);
    const ffprobe = appConfig.mediaInfo.ffprobePath;
    return await withLoopbackUrl(file, (local) =>
      speechAt(local, ffprobe, words)
    );
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** `readSpeech` for a file ffmpeg can seek in at `url`. */
export async function speechAt(
  url: string,
  ffprobe: string,
  words = wordSyncEnabled()
): Promise<SpeechRead | null> {
  const seconds = await durationOf(url, ffprobe);
  if (!seconds || seconds < STRETCH_S * AT.length) return null;
  const starts = AT.map((share) =>
    Math.max(0, Math.min(seconds - STRETCH_S, seconds * share))
  );
  // Each stretch is transcribed as soon as it arrives, while the others download.
  const started = Date.now();
  const reads = starts.map(async (s) => {
    const samples = await stretchAudio(url, s);
    const heard = words
      ? transcribe([samples], [s * 1000]).then(([w]) => w)
      : undefined;
    // Awaited later; if another stretch fails first it is dropped, not unhandled.
    heard?.catch(() => {});
    return { samples, heard };
  });
  const audio = await Promise.all(reads);
  const chances = await speechChances(audio.map((a) => a.samples));
  const stretches: SpeechStretch[] = starts.map((s, i) => ({
    startMs: s * 1000,
    endMs: s * 1000 + (audio[i].samples.length / RATE) * 1000,
    speech: stretchSpeech(chances[i], s * 1000),
  }));
  if (!words) return { stretches, samples: audio.map((a) => a.samples) };
  try {
    const heard = await Promise.all(audio.map((a) => a.heard!));
    heard.forEach((w, i) => (stretches[i].words = w));
    return { stretches, wordsMs: Date.now() - started };
  } catch (error) {
    return {
      stretches,
      wordsError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Stretches starting at `startsMs` in the file at `url`, with their speech and
 * the words heard in them: extra samples where a repair needs them.
 */
export async function readStretches(
  url: string,
  startsMs: number[],
  timeoutMs: number
): Promise<SpeechStretch[]> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const file = await httpReader(url, abort.signal, {}, SPEECH_READ_CAP);
    return await withLoopbackUrl(file, async (local) => {
      const audio = await Promise.all(
        startsMs.map((ms) => stretchAudio(local, ms / 1000))
      );
      const [chances, words] = await Promise.all([
        speechChances(audio),
        transcribe(audio, startsMs),
      ]);
      return startsMs.map((ms, i) => ({
        startMs: ms,
        endMs: ms + (audio[i].length / RATE) * 1000,
        speech: stretchSpeech(chances[i], ms),
        words: words[i],
      }));
    });
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** The file's length, from where its last stretch starts (shares `AT`). */
export function fileEndOf(stretches: SpeechStretch[]): number {
  const last = stretches.at(-1);
  // A short file's last stretch starts earlier than `AT` says, ending at its end.
  return last
    ? Math.max(last.startMs / AT[AT.length - 1], last.endMs)
    : Infinity;
}

/** How a subtitle lines up with the file's speech, for logs. */
export interface SpeechMatch {
  plan: RetimePlan | null;
  /** Each stretch's delay from the whole's, or null where it matched nothing clearly. */
  stretches: (number | null)[];
  agreeing: number;
  /** How many had to agree for a plan: one more for a frame-rate change. */
  needed: number;
}

/** Past this a speech shift needs its words to back it. */
export const DOUBTFUL_SHIFT_MS = 30_000;

/**
 * A speech plan that only just passed: no more stretches agreeing than it
 * needed, or a shift of over 30 s. Each stretch only looks within seconds of
 * the whole file's delay, so in dense dialogue three can agree on a wrong one
 * (Modern Family S05E15: -77 s, though no one shift fits that subtitle).
 */
export function speechDoubtful(match: SpeechMatch): boolean {
  if (!match.plan) return false;
  return (
    match.agreeing <= match.needed ||
    Math.abs(match.plan.parts[0].delayMs) > DOUBTFUL_SHIFT_MS
  );
}

/** What a doubtful speech plan came to, and why, for logs. */
export type Doubt =
  'words confirm' | 'words differ' | 'words found nothing' | 'not english';

/**
 * A doubtful speech plan, settled by the subtitle's words: kept when they
 * find the same shift, replaced by theirs when they find another, and the
 * subtitle left as it is when they find none or it isn't English (the
 * transcriber only knows English).
 */
export function settleDoubtful(
  speech: RetimePlan,
  english: boolean,
  words: RetimePlan | null
): { plan: RetimePlan | null; doubt: Doubt } {
  if (!english) return { plan: null, doubt: 'not english' };
  if (!words) return { plan: null, doubt: 'words found nothing' };
  const same =
    Math.abs(words.ratio - speech.ratio) < 1e-9 &&
    Math.abs(words.parts[0].delayMs - speech.parts[0].delayMs) <= AGREE_MS;
  return same
    ? { plan: speech, doubt: 'words confirm' }
    : { plan: words, doubt: 'words differ' };
}

/**
 * How to retime `target` to the speech heard in `stretches`: one frame rate
 * and one delay, kept only when at least `MIN_AGREE` stretches, spread across
 * the file, each clearly find the same delay. A subtitle that drifts, was cut
 * differently or matches nothing gets no plan.
 */
export function planFromSpeech(
  stretches: SpeechStretch[],
  target: Span[]
): SpeechMatch {
  // The same frame rate first; another only when that finds nothing.
  const plain = matchSpeech(stretches, target, [1], MIN_AGREE);
  if (plain.plan) return plain;
  const rescaled = matchSpeech(
    stretches,
    target,
    undefined,
    MIN_AGREE_RESCALED
  );
  return rescaled.plan ? rescaled : plain;
}

function matchSpeech(
  stretches: SpeechStretch[],
  target: Span[],
  ratios: readonly number[] | undefined,
  minAgree: number
): SpeechMatch {
  const heard = stretches.flatMap((s) => s.speech);
  const whole = alignSubtitles(heard, target, WHOLE_LIMIT_MS, ratios);
  if (!whole)
    return { plan: null, stretches: [], agreeing: 0, needed: minAgree };
  const moved = target.map((l) => ({
    startMs: l.startMs * whole.ratio + whole.delayMs,
    endMs: l.endMs * whole.ratio + whole.delayMs,
  }));
  const found = stretches.map((s) => {
    if (s.speech.length < 3) return null;
    const local = alignSubtitles(s.speech, moved, STRETCH_LIMIT_MS, [1]);
    return local?.confident ? local.delayMs : null;
  });
  const clear = found.filter((d): d is number => d !== null);
  const middle = [...clear].sort((a, b) => a - b)[clear.length >> 1] ?? 0;
  const agreeing = clear.filter((d) => Math.abs(d - middle) <= AGREE_MS);
  if (agreeing.length < minAgree)
    return {
      plan: null,
      stretches: found,
      agreeing: agreeing.length,
      needed: minAgree,
    };
  const delayMs =
    whole.delayMs +
    Math.round(agreeing.reduce((a, b) => a + b, 0) / agreeing.length);
  const fileEndMs = fileEndOf(stretches);
  const lastLine = Math.max(...target.map((l) => l.endMs));
  if (lastLine * whole.ratio + delayMs > fileEndMs + PAST_END_MS)
    return {
      plan: null,
      stretches: found,
      agreeing: agreeing.length,
      needed: minAgree,
    };
  return {
    plan: {
      ratio: whole.ratio,
      delays: target.map(() => delayMs),
      parts: [{ fromLine: 0, delayMs }],
      fit: agreeing.length / stretches.length,
      chance: 0,
    },
    stretches: found,
    agreeing: agreeing.length,
    needed: minAgree,
  };
}
