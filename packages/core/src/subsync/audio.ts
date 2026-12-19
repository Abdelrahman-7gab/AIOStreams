import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appConfig } from '../utils/index.js';
import { iso6392ToIso6391 } from '../utils/languages.js';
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
  /** Which audio track was heard and why, for logs. */
  audio?: string;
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

/** One of a file's audio tracks, as ffprobe describes it. */
export interface AudioTrack {
  /** The stream's index in the file, as `-map 0:<index>` names it. */
  index: number;
  language?: string;
  title?: string;
  isDefault: boolean;
  /** Flagged as the title's original language. */
  original: boolean;
  /** Flagged as a dub. */
  dub: boolean;
  /** Commentary or audio description: no one in the film says these words. */
  extra: boolean;
}

/** ISO 639-2/B codes whose 639-2/T twin is the one the tables know. */
const BIBLIOGRAPHIC: Record<string, string> = {
  ger: 'de', fre: 'fr', chi: 'zh', dut: 'nl', cze: 'cs', rum: 'ro',
  gre: 'el', per: 'fa', alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my',
  geo: 'ka', ice: 'is', mac: 'mk', mao: 'mi', may: 'ms', slo: 'sk',
  tib: 'bo', wel: 'cy',
}; // prettier-ignore

/** A language tag (`en`, `eng`, `pt-BR`) as its two-letter code; undefined when unknown. */
export function languageCode(tag: string | undefined): string | undefined {
  const base = tag?.trim().toLowerCase().split(/[-_]/)[0];
  if (!base || base === 'und' || base === 'mul' || base === 'zxx')
    return undefined;
  if (base.length === 2) return base;
  if (base.length !== 3) return undefined;
  return BIBLIOGRAPHIC[base] ?? iso6392ToIso6391(base);
}

const EXTRA_TITLE = /comment|descri|narrat/i;
/** "AD" only in capitals: a plain "ad" in a title is no audio description. */
const AD_TITLE = /\bAD\b/;
/** "Dub", "Dubbed", "Dubbing", not "Dublin" or "Dubai". */
const DUB_TITLE = /\bdub(?:bed|bing|s)?\b/i;

/**
 * The track whose speech the subtitles were written to: the original
 * performance, not a dub, a commentary or an audio description. A track
 * flagged original wins; then one in the title's original language
 * (`originalLanguage`, when known); then, past dubs, the default track, else
 * the first, as ffmpeg's own pick would be.
 */
export function pickAudioTrack(
  tracks: AudioTrack[],
  originalLanguage?: string
): { track: AudioTrack; why: string } | undefined {
  if (!tracks.length) return undefined;
  const isExtra = (t: AudioTrack) =>
    t.extra ||
    (!!t.title && (EXTRA_TITLE.test(t.title) || AD_TITLE.test(t.title)));
  const isDub = (t: AudioTrack) =>
    t.dub || (!!t.title && DUB_TITLE.test(t.title));
  const plain = tracks.filter((t) => !isExtra(t));
  const usable = plain.length ? plain : tracks;
  const flagged = usable.find((t) => t.original);
  if (flagged) return { track: flagged, why: 'flagged original' };
  const wanted = languageCode(originalLanguage);
  if (wanted) {
    const same = usable.filter((t) => languageCode(t.language) === wanted);
    const pick = same.find((t) => !isDub(t)) ?? same[0];
    if (pick) return { track: pick, why: 'original language' };
  }
  const undubbed = usable.filter((t) => !isDub(t));
  const from = undubbed.length ? undubbed : usable;
  const byDefault = from.find((t) => t.isDefault);
  if (byDefault) return { track: byDefault, why: 'default' };
  return { track: from[0], why: 'first' };
}

/** A file's length in seconds and its audio tracks; null when it can't be probed. */
async function probeAudio(
  url: string,
  ffprobe: string
): Promise<{ seconds: number; tracks: AudioTrack[] } | null> {
  if (!safeUrl(url)) return null;
  return new Promise((resolve) => {
    execFile(
      ffprobe,
      [
        ...['-v', 'error', '-select_streams', 'a'],
        '-show_entries',
        'format=duration:stream=index:stream_tags=language,title:stream_disposition=default,original,dub,comment,visual_impaired',
        ...['-of', 'json', url],
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 1 << 20 },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          const info = JSON.parse(String(stdout)) as {
            format?: { duration?: string };
            streams?: {
              index: number;
              tags?: Record<string, string>;
              disposition?: Record<string, number>;
            }[];
          };
          const seconds = Number(info.format?.duration);
          if (!(seconds > 0)) return resolve(null);
          const tag = (s: { tags?: Record<string, string> }, key: string) =>
            Object.entries(s.tags ?? {}).find(
              ([k]) => k.toLowerCase() === key
            )?.[1];
          const tracks = (info.streams ?? []).map((s) => {
            const d = s.disposition ?? {};
            return {
              index: s.index,
              language: tag(s, 'language'),
              title: tag(s, 'title'),
              isDefault: d.default === 1,
              original: d.original === 1,
              dub: d.dub === 1,
              extra: d.comment === 1 || d.visual_impaired === 1,
            };
          });
          resolve({ seconds, tracks });
        } catch {
          resolve(null);
        }
      }
    );
  });
}

/** `-map`'s argument for `track`, the first audio track when there is none. */
const mapOf = (track: AudioTrack | undefined) =>
  track ? `0:${track.index}` : '0:a:0';

/** For logs: which track was heard, and why it was chosen. */
const describe = (
  pick: { track: AudioTrack; why: string } | undefined,
  count: number
) =>
  pick
    ? `${pick.track.language ?? '?'} (${pick.why}, ${count} track${count === 1 ? '' : 's'})`
    : undefined;

/** A stretch of audio as 16 kHz mono samples. */
async function stretchAudio(
  url: string,
  fromS: number,
  map = '0:a:0'
): Promise<Float32Array> {
  if (!safeUrl(url)) throw new Error('Not an http(s) or file url');
  const pcm = await run(
    ffmpegPath(),
    [
      ...['-nostdin', '-hide_banner', '-loglevel', 'error'],
      ...['-ss', fromS.toFixed(3), '-t', String(STRETCH_S), '-i', url],
      ...['-map', map, '-vn', '-sn', '-dn'],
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
  words = wordSyncEnabled(),
  originalLanguage?: string
): Promise<SpeechRead | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    // The probe's reader: it checks the answer is the file, not an error clip.
    const file = await httpReader(url, abort.signal, {}, SPEECH_READ_CAP);
    const ffprobe = appConfig.mediaInfo.ffprobePath;
    return await withLoopbackUrl(file, (local) =>
      speechAt(local, ffprobe, words, originalLanguage)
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
  words = wordSyncEnabled(),
  originalLanguage?: string
): Promise<SpeechRead | null> {
  const probed = await probeAudio(url, ffprobe);
  const seconds = probed?.seconds;
  if (!probed || !seconds || seconds < STRETCH_S * AT.length) return null;
  const pick = pickAudioTrack(probed.tracks, originalLanguage);
  const audioTrack = describe(pick, probed.tracks.length);
  const starts = AT.map((share) =>
    Math.max(0, Math.min(seconds - STRETCH_S, seconds * share))
  );
  // Each stretch is transcribed as soon as it arrives, while the others download.
  const started = Date.now();
  const reads = starts.map(async (s) => {
    const samples = await stretchAudio(url, s, mapOf(pick?.track));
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
  if (!words)
    return {
      stretches,
      samples: audio.map((a) => a.samples),
      audio: audioTrack,
    };
  try {
    const heard = await Promise.all(audio.map((a) => a.heard!));
    heard.forEach((w, i) => (stretches[i].words = w));
    return { stretches, wordsMs: Date.now() - started, audio: audioTrack };
  } catch (error) {
    return {
      stretches,
      wordsError: error instanceof Error ? error.message : String(error),
      audio: audioTrack,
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
  timeoutMs: number,
  originalLanguage?: string
): Promise<SpeechStretch[]> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const file = await httpReader(url, abort.signal, {}, SPEECH_READ_CAP);
    return await withLoopbackUrl(file, async (local) => {
      // The same track the first read heard: the same tracks give the same
      // pick. Without them the pick could differ, so nothing is read.
      const probed = await probeAudio(local, appConfig.mediaInfo.ffprobePath);
      if (!probed?.tracks.length)
        throw new Error('could not list the audio tracks');
      const map = mapOf(pickAudioTrack(probed.tracks, originalLanguage)?.track);
      const audio = await Promise.all(
        startsMs.map((ms) => stretchAudio(local, ms / 1000, map))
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
  /** Speech spans left out for having no words heard in them. */
  dropped?: number;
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
  const { kept, dropped } = gateByWords(stretches);
  // The same frame rate first; another only when that finds nothing.
  const plain = matchSpeech(kept, target, [1], MIN_AGREE);
  if (plain.plan) return { ...plain, dropped };
  const rescaled = matchSpeech(kept, target, undefined, MIN_AGREE_RESCALED);
  return { ...(rescaled.plan ? rescaled : plain), dropped };
}

/** A stretch needs this many words heard before its silent-of-words speech is doubted. */
const MIN_GATE_WORDS = 8;
/** Speech this long with no word heard in it is music, singing or a crowd. */
const WORDLESS_MS = 1500;
/** A word this close to a span's edges still counts as in it. */
const WORD_SLACK_MS = 300;

/**
 * Speech the detector heard but the transcriber found no words in, left out
 * (lapse's gate, in place of ffsubsync's second detector): the speech
 * detector hears voices, music and crowds alike, and two such stretches can
 * outvote the rest. Only in stretches where words were heard at all, so a
 * language the transcriber doesn't know loses nothing, and only long spans,
 * as short words are easily missed.
 */
export function gateByWords(stretches: SpeechStretch[]): {
  kept: SpeechStretch[];
  dropped: number;
} {
  let dropped = 0;
  const kept = stretches.map((s) => {
    const words = s.words;
    if (!words || words.length < MIN_GATE_WORDS) return s;
    const speech = s.speech.filter((span) => {
      if (span.endMs - span.startMs < WORDLESS_MS) return true;
      const heard = words.some(
        (w) =>
          w.atMs >= span.startMs - WORD_SLACK_MS &&
          w.atMs <= span.endMs + WORD_SLACK_MS
      );
      if (!heard) dropped++;
      return heard;
    });
    return speech.length === s.speech.length ? s : { ...s, speech };
  });
  return { kept, dropped };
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
