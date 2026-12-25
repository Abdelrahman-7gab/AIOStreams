import { createHash } from 'node:crypto';
import { subtitleFailureOf } from '../jellyfin/broken-subtitles.js';
import {
  Cache,
  createLogger,
  makeRequest,
  readBodyCapped,
} from '../utils/index.js';
import { tagLanguage } from '../utils/languages.js';
import type { Span } from './align.js';
import { planRetime, type PlanNote, type RetimePlan } from './plan.js';
import { finalUrl, rangeReader, selfRouted } from './reader.js';
import {
  audioSyncMode,
  fileEndOf,
  planFromSpeech,
  settleDoubtful,
  speechDoubtful,
  type Doubt,
  readSpeech,
  readStretches,
  type SpeechMatch,
  type SpeechStretch,
} from './audio.js';
import { parseSubtitle, type SubtitleCue } from './cues.js';
import {
  planFromWords,
  transcribe,
  wordSyncEnabled,
  type WordMatch,
} from './words.js';
import { applyPlan, readTimes, type TimedBody } from './retime.js';
import { checkParts, MAX_EXTRA, partsWanting, rankSubtitles } from './rank.js';
import { readMovieHash } from './movie-hash.js';
import { planSteps } from './steps.js';
import { pickReference, readFileTimings } from './timings.js';

const logger = createLogger('subsync');

const OFFERED_TTL_S = 6 * 3600;
const LINK_TTL_S = 24 * 3600;
/**
 * What a sync worked out for a file never changes, so it is kept on disk (the
 * SQL cache) for good: a resume, a rewatch or a deploy finds it done. Not
 * unbounded: the shared SQL cache holds at most SQL_CACHE_MAX_SIZE rows
 * (100k by default) and drops the least recently used ones past that.
 */
const FOREVER_S = 10 * 365 * 24 * 3600;
/** A file's own track timings and its speech. */
const REFERENCE_TTL_S = FOREVER_S;
/** A file without usable timings is asked again after this, in case a read failed. */
const NO_REFERENCE_TTL_S = 3600;
const FILE_TIMEOUT_MS = 20_000;
const SUBTITLE_TIMEOUT_MS = 20_000;
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
/** Fewer lines than this is a placeholder (such as "translating…"), not a subtitle. */
const MIN_LINES = 30;
/** Delays smaller than this leave a subtitle as it is. */
const IN_SYNC_MS = 150;
const MAX_OFFERED = 300;
/** How long a subtitle request waits for its sync in 'on' mode before sending the subtitle as it is. */
const ON_REQUEST_MS = 12_000;

/** On unless `SUBTITLE_SYNC_ENABLED=false`. */
export function subtitleSyncEnabled(): boolean {
  return process.env.SUBTITLE_SYNC_ENABLED?.toLowerCase() !== 'false';
}

/** A file this server offered a user for a title: its playback link and what Stremio knows it by. */
export interface OfferedFile {
  url: string;
  filename?: string;
  size?: number;
  /** The title's original language (`en`, `ja`), when known: its audio track is the one heard. */
  originalLanguage?: string;
}

/** A synced subtitle link: the subtitle it retimes and the file it is timed to. */
export interface SyncLink {
  subtitleUrl: string;
  fileUrl: string;
  /** What the file's timings are kept under, the same for every link to it. */
  fileKey: string;
  /** The title's original language, when known. */
  originalLanguage?: string;
}

/*
 * Kept in memory only, each within a byte budget (256 MB in all), dropping the
 * least recently used past it and every entry once its time is up.
 */
const MB = 1024 * 1024;
/** Strings count two bytes a character, as V8 may hold them. */
const textBytes = (...texts: (string | undefined)[]) =>
  texts.reduce((sum, t) => sum + (t?.length ?? 0) * 2, 64);

const offered = () =>
  Cache.getInstance<string, OfferedFile[]>(
    'subsync-offered',
    64 * MB,
    'memory',
    {
      sizeOf: (files: OfferedFile[]) =>
        files.reduce((sum, f) => sum + textBytes(f.url, f.filename), 64),
    }
  );
// Links carry credentialed URLs, so they stay in memory and expire in a day.
// They are made again whenever subtitles are listed, and a synced body is
// found by its token (a hash of the subtitle and file), so a restart loses nothing.
const links = () =>
  Cache.getInstance<string, SyncLink>('subsync-links', 32 * MB, 'memory', {
    sizeOf: (link: SyncLink) =>
      textBytes(link.subtitleUrl, link.fileUrl, link.fileKey),
  });
const references = () =>
  Cache.getInstance<string, Span[] | 'none'>(
    'subsync-reference',
    undefined,
    'sql'
  );
const synced = () =>
  Cache.getInstance<string, { body: string; contentType: string }>(
    'subsync-body',
    undefined,
    'sql'
  );

const speeches = () =>
  Cache.getInstance<string, SpeechStretch[] | 'none'>(
    'subsync-speech',
    undefined,
    'sql'
  );

/** Extra stretches of a file's speech, read where a repair had none. */
const extraSpeeches = () =>
  Cache.getInstance<string, SpeechStretch[]>(
    'subsync-speech-extra',
    undefined,
    'sql'
  );
const readingExtra = new Map<string, Promise<void>>();
/** Files read for extra speech at once. */
const MAX_EXTRA_READS = 1;

/**
 * The extra stretches kept for `link`'s file, and whether more are being read:
 * those of `wanted` not read yet start in the background (once per file,
 * `MAX_EXTRA` in all) and are kept with the file for later asks.
 */
async function extraSpeechFor(
  link: SyncLink,
  wanted: number[]
): Promise<{ extra: SpeechStretch[]; reading: boolean }> {
  const extra =
    (await extraSpeeches()
      .get(link.fileKey)
      .catch(() => undefined)) ?? [];
  if (readingExtra.has(link.fileKey)) return { extra, reading: true };
  const fresh = wanted
    .filter((ms) => !extra.some((s) => Math.abs(s.startMs - ms) < 1000))
    .slice(0, Math.max(0, MAX_EXTRA - extra.length));
  if (!fresh.length || readingExtra.size >= MAX_EXTRA_READS)
    return { extra, reading: false };
  const started = Date.now();
  const work = readStretches(
    selfRouted(link.fileUrl),
    fresh,
    SPEECH_TIMEOUT_MS,
    link.originalLanguage
  )
    .then(async (read) => {
      await extraSpeeches().set(
        link.fileKey,
        [...extra, ...read],
        SPEECH_TTL_S
      );
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          at: fresh.map((ms) => `${Math.round(ms / 1000)}s`),
          words: read.map((s) => s.words?.length ?? 0),
          ms: Date.now() - started,
        },
        'read extra speech where a repair had none'
      );
    })
    .catch((error) =>
      logger.warn(
        {
          fileKey: link.fileKey.slice(0, 12),
          error: error instanceof Error ? error.message : String(error),
        },
        'could not read extra speech'
      )
    )
    .finally(() => readingExtra.delete(link.fileKey));
  readingExtra.set(link.fileKey, work);
  return { extra, reading: true };
}

/** Where the file's chapters start: likely places for a cut. */
const chapterMarks = () =>
  Cache.getInstance<string, number[]>('subsync-chapters', undefined, 'sql');

/** An English subtitle's lines, timed to its file: what other languages are timed against. */
const englishTimings = () =>
  Cache.getInstance<string, Span[] | 'none'>(
    'subsync-english',
    undefined,
    'sql'
  );

/** The subtitles listed for a file, for finding an English one to time others by. */
const listedSubtitles = () =>
  Cache.getInstance<string, ListedSubtitle[]>(
    'subsync-listed',
    8 * MB,
    'memory',
    {
      sizeOf: (list: ListedSubtitle[]) =>
        list.reduce((sum, l) => sum + textBytes(l.url), 64),
    }
  );

export interface ListedSubtitle {
  url: string;
  english: boolean;
}
const MAX_LISTED = 40;

/** Subtitle texts by URL, for scoring: a listed file doesn't change. */
const subtitleTexts = () =>
  Cache.getInstance<string, string>('subsync-text', undefined, 'sql');
/** How well each subtitle fits a file's words, by file and subtitle. */
const wordScores = () =>
  Cache.getInstance<string, number>('subsync-score', undefined, 'sql');
const TEXT_TTL_S = 30 * 24 * 3600;
/** Each file's English subtitles scored by its words, for ordering its list. */
const rankings = new Map<string, Map<string, number>>();
const MAX_RANKINGS = 500;
const ranking = new Map<string, Promise<void>>();

/**
 * Scores `fileKey`'s listed English subtitles by the words heard in it, when
 * they have been and it has no subtitle of its own. Never throws.
 */
function rankListed(fileKey: string): Promise<void> {
  const running = ranking.get(fileKey);
  if (running) return running;
  const work = (async () => {
    const own = await references().get(fileKey);
    if (own && own !== 'none') return;
    const speech = await speeches().get(fileKey);
    const heard =
      speech && speech !== 'none' ? speech.flatMap((s) => s.words ?? []) : [];
    const listed = (await listedSubtitles().get(fileKey)) ?? [];
    const urls = listed
      .filter((l) => l.english && checkedAhead(l.url))
      .map((l) => l.url);
    if (!heard.length || urls.length < 2) return;
    const scores = await rankSubtitles(urls, heard, {
      text: async (url) => {
        const kept = await subtitleTexts().get(hash(url));
        if (kept) return kept;
        const text = new TextDecoder().decode((await fetchSubtitle(url)).body);
        if (subtitleFailureOf(text)) throw new Error('not a subtitle');
        await subtitleTexts().set(hash(url), text, TEXT_TTL_S);
        return text;
      },
      kept: (url) => wordScores().get(`${fileKey}|${hash(url)}`),
      keep: (url, score) =>
        wordScores().set(`${fileKey}|${hash(url)}`, score, REFERENCE_TTL_S),
    });
    if (rankings.size >= MAX_RANKINGS)
      rankings.delete(rankings.keys().next().value!);
    rankings.set(fileKey, scores);
    logger.info(
      {
        fileKey: fileKey.slice(0, 12),
        scores: [...scores].map(
          ([url, score]) => `${subtitleLogId(url)}=${Math.round(score * 100)}%`
        ),
      },
      'scored the file’s English subtitles by its words'
    );
  })()
    .catch((error) =>
      logger.debug({ err: error }, 'could not score the subtitles')
    )
    .finally(() => ranking.delete(fileKey));
  ranking.set(fileKey, work);
  return work;
}

/** Scores `file`'s listed English subtitles by its words, once heard. */
export const rankFileSubtitles = (file: OfferedFile) =>
  rankListed(fileKeyOf(file));

const videoHashes = () =>
  Cache.getInstance<string, string>('subsync-videohash', undefined, 'sql');
const HASH_TIMEOUT_MS = 3000;
/** A file whose ends couldn't be read is not read again for this long. */
const NO_HASH_TTL_S = 6 * 3600;
/** Files whose ends couldn't be read this run, until when. */
const unhashable = new Map<string, number>();
const hashing = new Map<string, Promise<string | undefined>>();
/** Fingerprints had this run, for a listing that can't wait for one. */
const knownHashes = new Map<string, string>();
const MAX_KNOWN_HASHES = 2000;

/** `file`'s fingerprint if already had, without waiting. */
export const knownVideoHash = (file: OfferedFile) =>
  knownHashes.get(fileKeyOf(file));

/**
 * `file`'s OpenSubtitles fingerprint, for subtitle add-ons: read from its two
 * ends once (3 s at most) and kept. Undefined while it can't be had.
 */
export function fileVideoHash(
  file: OfferedFile,
  read: (url: string, size: number) => Promise<string | null> = async (
    url,
    size
  ) =>
    readMovieHash(
      rangeReader(await finalUrl(url, HASH_TIMEOUT_MS), HASH_TIMEOUT_MS),
      size
    )
): Promise<string | undefined> {
  const size = file.size;
  if (!size) return Promise.resolve(undefined);
  const key = fileKeyOf(file);
  if ((unhashable.get(key) ?? 0) > Date.now())
    return Promise.resolve(undefined);
  const running = hashing.get(key);
  if (running) return running;
  const work = (async () => {
    const kept = await videoHashes()
      .get(key)
      .catch(() => undefined);
    const known = (hash: string) => {
      if (knownHashes.size >= MAX_KNOWN_HASHES)
        knownHashes.delete(knownHashes.keys().next().value!);
      knownHashes.set(key, hash);
      return hash;
    };
    if (kept === 'none') return undefined;
    if (kept) return known(kept);
    const hash = await Promise.race([
      read(file.url, size),
      new Promise<null>((done) =>
        setTimeout(done, HASH_TIMEOUT_MS * 2, null).unref()
      ),
    ]).catch(() => null);
    if (!hash) {
      if (unhashable.size >= MAX_KNOWN_HASHES)
        unhashable.delete(unhashable.keys().next().value!);
      unhashable.set(key, Date.now() + NO_HASH_TTL_S * 1000);
      await videoHashes()
        .set(key, 'none', NO_HASH_TTL_S)
        .catch(() => undefined);
      return undefined;
    }
    await videoHashes()
      .set(key, hash, REFERENCE_TTL_S)
      .catch(() => undefined);
    return known(hash);
  })().finally(() => hashing.delete(key));
  hashing.set(key, work);
  return work;
}

/** `file`'s English subtitles' scores, once scored. */
export const subtitleRanking = (file: OfferedFile) =>
  rankings.get(fileKeyOf(file));

/** English subtitles tried by their words for a file that has none timed yet. */
const MAX_ENGLISH_TRIES = 3;

/** Remembers the subtitles listed for `file`, so one in another language can be timed by an English one. */
export async function rememberSubtitles(
  file: OfferedFile,
  list: ListedSubtitle[]
): Promise<void> {
  // English ones are timed against and ranked; the others are kept to know
  // a subtitle is in another language, which is timed to the synced English.
  const linked = list.filter((l) => /^https?:\/\//.test(l.url));
  const english = linked.filter((l) => l.english).slice(0, MAX_LISTED);
  const others = linked.filter((l) => !l.english).slice(0, MAX_LISTED);
  if (!(english.length + others.length) || !(file.filename || file.size))
    return;
  await listedSubtitles().set(
    fileKeyOf(file),
    [...english, ...others],
    LINK_TTL_S
  );
}

const outcomes = () =>
  Cache.getInstance<string, SyncOutcome>('subsync-outcome', undefined, 'sql');

const hash = (text: string) =>
  createHash('sha256').update(text).digest('base64url').slice(0, 32);

const titleKey = (scope: string, type: string, id: string) =>
  `${scope}|${type}|${id}`;

/** Remembers the files offered for a title, for the subtitle request that follows a play. */
export async function rememberOffered(
  scope: string,
  type: string,
  id: string,
  files: OfferedFile[]
): Promise<void> {
  const usable = files.filter((f) => f.url && (f.filename || f.size));
  if (!usable.length) return;
  await offered().set(
    titleKey(scope, type, id),
    usable.slice(0, MAX_OFFERED),
    OFFERED_TTL_S
  );
}

const baseName = (name: string) => {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    // Already plain.
  }
  return decoded.split(/[\\/]/).pop()!.trim().toLowerCase();
};

/** The offered file a subtitle request's file name and size name, if any. */
export async function findOffered(
  scope: string,
  type: string,
  id: string,
  playing: { filename?: string; size?: number }
): Promise<OfferedFile | undefined> {
  const files = await offered().get(titleKey(scope, type, id));
  if (!files?.length) return undefined;
  const name = playing.filename ? baseName(playing.filename) : undefined;
  const sameName = (f: OfferedFile) =>
    !!name && !!f.filename && baseName(f.filename) === name;
  const sameSize = (f: OfferedFile) =>
    !!playing.size && !!f.size && f.size === playing.size;
  return (
    files.find((f) => sameName(f) && sameSize(f)) ??
    files.find(sameSize) ??
    files.find(sameName)
  );
}

const fileKeyOf = (file: OfferedFile) =>
  hash(
    file.size && file.filename
      ? `${baseName(file.filename)}|${file.size}`
      : file.url
  );

/**
 * Starts reading what `file` is timed by as it starts playing, so its
 * subtitles find it ready: its own subtitle, else its speech.
 */
export async function prepareFile(
  file: OfferedFile,
  opts: { subtitleComing?: boolean } = {}
): Promise<void> {
  const link: SyncLink = {
    subtitleUrl: '',
    fileUrl: file.url,
    fileKey: fileKeyOf(file),
    originalLanguage: file.originalLanguage,
  };
  const reference = await referenceFor(link);
  // Measuring reads every file at play; in use, only when a subtitle will need
  // it: the player turns one on by itself, so the read starts with the video.
  if (
    !reference &&
    (audioSyncMode() === 'measure' ||
      (audioSyncMode() === 'on' && opts.subtitleComing))
  )
    await speechFor(link);
  // The file's own track is in time with its video, so speech should find no
  // shift: how far it lands from 0 is its error, with no subtitle picked.
  else if (reference && audioSyncMode() === 'measure')
    await measureSpeech(
      { ...link, subtitleUrl: OWN_TRACK },
      reference,
      IN_TIME
    );
}

const OWN_TRACK = 'own-track';
const IN_TIME: RetimePlan = {
  ratio: 1,
  delays: [],
  parts: [{ fromLine: 0, delayMs: 0 }],
  fit: 1,
  chance: 0,
};

/** A token for a synced link to `subtitleUrl` timed to `file`. */
export async function createSyncLink(
  subtitleUrl: string,
  file: OfferedFile
): Promise<{ token: string; link: SyncLink }> {
  const fileKey = fileKeyOf(file);
  const token = hash(`${subtitleUrl}|${fileKey}`);
  const link: SyncLink = {
    subtitleUrl,
    fileUrl: file.url,
    fileKey,
    ...(file.originalLanguage && { originalLanguage: file.originalLanguage }),
  };
  await links().set(token, link, LINK_TTL_S);
  return { token, link };
}

export const getSyncLink = (token: string) => links().get(token);

const loading = new Map<string, Promise<Span[] | null>>();

/** The file's own subtitle timings, read once per file however many ask. */
export function referenceFor(link: SyncLink): Promise<Span[] | null> {
  const running = loading.get(link.fileKey);
  if (running) return running;
  const load = (async () => {
    const kept = await references().get(link.fileKey);
    if (kept) return kept === 'none' ? null : kept;
    const started = Date.now();
    let reference: Span[] | null = null;
    try {
      const url = await finalUrl(link.fileUrl, FILE_TIMEOUT_MS);
      const why: string[] = [];
      const chaptersMs: number[] = [];
      const tracks = await readFileTimings(
        url,
        FILE_TIMEOUT_MS,
        why,
        chaptersMs
      );
      reference = tracks ? pickReference(tracks) : null;
      if (reference && chaptersMs.length)
        await chapterMarks()
          .set(link.fileKey, chaptersMs, REFERENCE_TTL_S)
          .catch(() => undefined);
      // Info: which files have no subtitle of their own to time against.
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          tracks:
            tracks?.map(
              (t) =>
                `${t.number}:${t.language ?? '?'}:${t.kind}:${t.lines.length}`
            ) ??
            (why.join('; ') || 'unreadable container'),
          referenceLines: reference?.length ?? 0,
          chapters: chaptersMs.length || undefined,
          ms: Date.now() - started,
        },
        'read the file’s subtitle timings'
      );
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'could not read the file’s subtitle timings'
      );
    }
    await references().set(
      link.fileKey,
      reference ?? 'none',
      reference ? REFERENCE_TTL_S : NO_REFERENCE_TTL_S
    );
    return reference;
  })().finally(() => loading.delete(link.fileKey));
  loading.set(link.fileKey, load);
  return load;
}

const SPEECH_TTL_S = REFERENCE_TTL_S;
/** How long a subtitle timed while extra speech is read is kept. */
const PROVISIONAL_S = 2 * 60;
const SPEECH_TIMEOUT_MS = 90_000;
/** Files read for their speech at once; more wait for a later request. */
const MAX_SPEECH_READS = 2;
const readingSpeech = new Map<string, Promise<SpeechStretch[] | null>>();
/**
 * Audio of files read without transcribing (in use, words only when speech
 * timing can't decide), kept a while for that: about 6 MB each.
 */
const heldAudio = new Map<string, { samples: Float32Array[]; until: number }>();
const HOLD_MS = 15 * 60_000;
const MAX_HELD = 4;
const transcribing = new Map<string, Promise<SpeechStretch[] | null>>();

/** When people speak in the file `link` names, read once per file however many ask. */
export async function speechFor(
  link: SyncLink
): Promise<SpeechStretch[] | null> {
  const kept = await speeches().get(link.fileKey);
  if (kept) return kept === 'none' ? null : kept;
  const running = readingSpeech.get(link.fileKey);
  if (running) return running;
  if (readingSpeech.size >= MAX_SPEECH_READS) return null;
  const load = (async () => {
    const started = Date.now();
    let speech: SpeechStretch[] | null = null;
    try {
      const read = await readSpeech(
        selfRouted(link.fileUrl),
        SPEECH_TIMEOUT_MS,
        wordSyncEnabled() && audioSyncMode() === 'measure',
        link.originalLanguage
      );
      speech = read?.stretches ?? null;
      if (speech && read?.samples && wordSyncEnabled())
        holdAudio(link.fileKey, read.samples);
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          stretches: speech?.map(
            (s) =>
              `${Math.round(s.startMs / 1000)}s:${s.speech.length} spans:${Math.round(
                s.speech.reduce((sum, x) => sum + x.endMs - x.startMs, 0) / 1000
              )}s speech`
          ),
          audio: read?.audio,
          words: speech?.map((s) => s.words?.length ?? 0),
          wordsMs: read?.wordsMs,
          wordsError: read?.wordsError,
          ms: Date.now() - started,
        },
        'read the file’s speech'
      );
    } catch (error) {
      logger.warn(
        {
          fileKey: link.fileKey.slice(0, 12),
          error: error instanceof Error ? error.message : String(error),
          ms: Date.now() - started,
        },
        'could not read the file’s speech'
      );
    }
    await speeches().set(
      link.fileKey,
      speech ?? 'none',
      speech ? SPEECH_TTL_S : NO_REFERENCE_TTL_S
    );
    return speech;
  })().finally(() => readingSpeech.delete(link.fileKey));
  readingSpeech.set(link.fileKey, load);
  return load;
}

function holdAudio(fileKey: string, samples: Float32Array[]) {
  const now = Date.now();
  for (const [key, held] of heldAudio)
    if (held.until < now) heldAudio.delete(key);
  if (heldAudio.size >= MAX_HELD)
    heldAudio.delete(heldAudio.keys().next().value!);
  heldAudio.set(fileKey, { samples, until: now + HOLD_MS });
}

/**
 * `speech` with the words heard in it: transcribed from the held audio the
 * first time a subtitle needs them, once per file. Null when they can't be.
 */
function wordsFor(
  link: SyncLink,
  speech: SpeechStretch[]
): Promise<SpeechStretch[] | null> {
  if (speech.some((s) => s.words)) return Promise.resolve(speech);
  if (!wordSyncEnabled()) return Promise.resolve(null);
  const running = transcribing.get(link.fileKey);
  if (running) return running;
  const held = heldAudio.get(link.fileKey);
  if (held && held.until < Date.now()) heldAudio.delete(link.fileKey);
  const work = (async () => {
    const started = Date.now();
    try {
      let heard: SpeechStretch[] | null;
      if (held && held.until >= Date.now()) {
        const words = await transcribe(
          held.samples,
          speech.map((s) => s.startMs)
        );
        heard = speech.map((s, i) => ({ ...s, words: words[i] }));
      } else {
        // Its audio is gone (a restart, or read long ago): read again, with words.
        const read = await readSpeech(
          selfRouted(link.fileUrl),
          SPEECH_TIMEOUT_MS,
          true,
          link.originalLanguage
        );
        heard = read?.stretches.some((s) => s.words) ? read.stretches : null;
      }
      if (!heard) return null;
      const words = heard.map((s) => s.words ?? []);
      heldAudio.delete(link.fileKey);
      await speeches().set(link.fileKey, heard, SPEECH_TTL_S);
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          words: words.map((w) => w.length),
          ms: Date.now() - started,
        },
        'transcribed the file’s speech'
      );
      void rankListed(link.fileKey);
      return heard;
    } catch (error) {
      logger.warn(
        {
          fileKey: link.fileKey.slice(0, 12),
          error: error instanceof Error ? error.message : String(error),
        },
        'could not transcribe the file’s speech'
      );
      return null;
    }
  })().finally(() => transcribing.delete(link.fileKey));
  transcribing.set(link.fileKey, work);
  return work;
}

/** Subtitles already measured against a file's speech, so each is logged once. */
const measured = new Set<string>();
const alreadyMeasured = (link: SyncLink) =>
  measured.has(`${link.fileKey}|${link.subtitleUrl}`);

/**
 * Logs how `target` lines up with the file's speech and, where the file has
 * its own subtitle, how far that is from the plan its own subtitle gave: what
 * shows whether timing by speech can be trusted.
 */
async function measureSpeech(
  link: SyncLink,
  target: Span[],
  filePlan: RetimePlan | null | undefined,
  cues?: SubtitleCue[]
): Promise<{ speech: SpeechMatch; words: WordMatch | null } | null> {
  const key = `${link.fileKey}|${link.subtitleUrl}`;
  if (measured.has(key)) return null;
  const speech = await speechFor(link);
  // Not had (busy or unreadable): measured again at its next request.
  if (!speech || measured.has(key)) return null;
  if (measured.size > 2000) measured.clear();
  measured.add(key);
  const match = planFromSpeech(speech, target);
  const heard = match.plan && {
    ratio: Math.round(match.plan.ratio * 1e5) / 1e5,
    delayMs: match.plan.parts[0].delayMs,
  };
  const startedWords = Date.now();
  const words =
    cues?.length && speech.some((s) => s.words?.length)
      ? planFromWords(
          speech.map((s) => ({ startMs: s.startMs, words: s.words ?? [] })),
          cues,
          fileEndOf(speech)
        )
      : null;
  const byWords = words?.plan && {
    ratio: Math.round(words.plan.ratio * 1e5) / 1e5,
    delayMs: words.plan.parts[0].delayMs,
  };
  const own =
    filePlan === undefined
      ? 'no file subtitle'
      : filePlan && {
          ratio: Math.round(filePlan.ratio * 1e5) / 1e5,
          delaysMs: filePlan.parts.map((p) => Math.round(p.delayMs)),
        };
  logger.info(
    {
      mode: audioSyncMode(),
      fileKey: link.fileKey.slice(0, 12),
      track:
        link.subtitleUrl === OWN_TRACK
          ? 'the file’s own track'
          : subtitleLogId(link.subtitleUrl),
      bySpeech: heard ?? 'no clear match',
      stretches: match.stretches,
      agreeing: `${match.agreeing}/${speech.length}`,
      byFileSubtitle: own ?? 'no clear match',
      differenceMs:
        heard && filePlan && filePlan.parts.length === 1
          ? Math.round(heard.delayMs - filePlan.parts[0].delayMs)
          : undefined,
      byWords: words
        ? (byWords ?? 'no clear match')
        : cues?.length
          ? 'no words heard'
          : 'no subtitle text',
      wordStretches: words?.stretches,
      wordsAgreeing: words && `${words.agreeing}/${speech.length}`,
      // Words heard, and how many of them the subtitle has: low for another
      // language or another episode.
      wordsKnown: words && `${words.known}/${words.heard}`,
      wordsDifferenceMs:
        byWords && filePlan && filePlan.parts.length === 1
          ? Math.round(byWords.delayMs - filePlan.parts[0].delayMs)
          : undefined,
      wordsMatchMs: words ? Date.now() - startedWords : undefined,
    },
    'measured a subtitle against the file’s speech'
  );
  return { speech: match, words };
}

export interface SubtitleAnswer {
  /** Bytes as the client gets them: the subtitle's own, with only the times changed. */
  body: Buffer;
  contentType: string;
  synced: boolean;
  /** An addon's stand-in for a failed download, not a subtitle. */
  failure?: 'permanent' | 'temporary';
  /** Another English subtitle of the file, sent because the one asked for doesn't fit it. */
  substitute?: boolean;
}

/** English subtitles of the file looked at for one to send instead. */
const MAX_SUBSTITUTE_TRIES = 6;

/**
 * Another English subtitle of `link`'s file already found to fit it, retimed
 * or in time, to send in place of an English one that fits nothing: the
 * viewer asked for English, and an English subtitle in time beats one that
 * isn't. Only subtitles judged before (their listing checks them), so it costs
 * no more than a few lookups.
 */
async function substituteEnglish(
  link: SyncLink
): Promise<SubtitleAnswer | null> {
  const listed =
    (await listedSubtitles()
      .get(link.fileKey)
      .catch(() => undefined)) ?? [];
  const self = listed.find((l) => l.url === link.subtitleUrl);
  if (!self?.english) return null;
  const others = listed
    .filter((l) => l.english && l.url !== link.subtitleUrl)
    .slice(0, MAX_SUBSTITUTE_TRIES);
  for (const other of others) {
    const token = hash(`${other.url}|${link.fileKey}`);
    const outcome = await outcomes()
      .get(token)
      .catch(() => undefined);
    if (outcome !== 'retimed' && outcome !== 'in-time') continue;
    try {
      // A retimed one only as retimed: its outcome can be kept before its
      // text, or outlive it, and the original isn't in time.
      const kept =
        outcome === 'retimed'
          ? await synced()
              .get(token)
              .catch(() => undefined)
          : undefined;
      if (outcome === 'retimed' && !kept) continue;
      const answer = kept
        ? {
            body: Buffer.from(kept.body, 'latin1'),
            contentType: kept.contentType,
          }
        : await fetchSubtitle(other.url);
      if (subtitleFailureOf(answer.body.toString('latin1'))) continue;
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          asked: subtitleLogId(link.subtitleUrl),
          sent: subtitleLogId(other.url),
          outcome,
        },
        'sent another English subtitle that fits the file in place of one that doesn’t'
      );
      return { ...answer, synced: true, substitute: true };
    } catch {
      /* the next one */
    }
  }
  logger.info(
    {
      fileKey: link.fileKey.slice(0, 12),
      asked: subtitleLogId(link.subtitleUrl),
      looked: others.length,
    },
    'no other English subtitle known to fit: sent the one asked for as it is'
  );
  return null;
}

async function fetchSubtitle(url: string) {
  const res = await makeRequest(url, {
    timeout: SUBTITLE_TIMEOUT_MS,
    method: 'GET',
    ignoreRecursion: true,
  });
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new Error(`the subtitle answered ${res.status}`);
  }
  const body = await readBodyCapped(res, MAX_SUBTITLE_BYTES);
  return {
    body,
    contentType: res.headers.get('content-type') || 'text/plain; charset=utf-8',
  };
}

/**
 * The subtitle `link` names, retimed to its file's own subtitle when that can
 * be read and they belong together; otherwise the subtitle as it was.
 */
export async function syncedSubtitle(
  token: string,
  link: SyncLink
): Promise<SubtitleAnswer> {
  const kept = await synced().get(token);
  if (kept)
    return {
      body: Buffer.from(kept.body, 'latin1'),
      contentType: kept.contentType,
      synced: true,
    };

  const original = await fetchSubtitle(link.subtitleUrl);
  // Latin-1 maps every byte to one character, so text in any encoding comes
  // back byte for byte; only the ASCII timestamps are rewritten.
  const text = original.body.toString('latin1');
  const failure = subtitleFailureOf(text) ?? undefined;
  if (failure) {
    // A temporary failure is not remembered: the next ask fetches again.
    if (failure === 'permanent')
      await outcomes()
        .set(token, 'notice', outcomeTtl('notice'))
        .catch(() => undefined);
    return { ...original, synced: false, failure };
  }
  const work = (async (): Promise<SubtitleAnswer> => {
    const { body, outcome, provisional } = await judgeToFile(text, link);
    if (outcome === 'notice') noteNotice(link.subtitleUrl, text);
    // Timed before the extra speech it asked for came in: judged again later.
    const keep = (ttl: number) =>
      provisional ? Math.min(ttl, PROVISIONAL_S) : ttl;
    await outcomes()
      .set(token, outcome, keep(outcomeTtl(outcome)))
      .catch(() => undefined);
    if (body === null) {
      if (outcome === 'unmatched') {
        const instead = await substituteEnglish(link);
        if (instead) return instead;
      }
      return { ...original, synced: false };
    }
    await synced().set(
      token,
      { body, contentType: original.contentType },
      keep(FOREVER_S)
    );
    return {
      body: Buffer.from(body, 'latin1'),
      contentType: original.contentType,
      synced: true,
    };
  })();
  if (audioSyncMode() !== 'on') return work;
  // Reading the file's audio can take minutes: past the deadline the subtitle
  // goes out as it was, and the work carries on so a later ask finds it done.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ON_REQUEST_MS);
    timer.unref?.();
  });
  try {
    const answer = await Promise.race([work, late]);
    if (answer) return answer;
  } finally {
    clearTimeout(timer);
  }
  return { ...original, synced: false };
}

/**
 * `text` retimed to the file `link` names, or null when it can't be: too few
 * lines, no readable timings in the file, or a subtitle for something else.
 */
export async function retimeToFile(
  text: string,
  link: SyncLink
): Promise<string | null> {
  return (await judgeToFile(text, link)).body;
}

/** How a subtitle came out against its file. */
export type SyncOutcome =
  /** Moved to match the file. */
  | 'retimed'
  /** Already matched it. */
  | 'in-time'
  /** Matched no timing clearly, so left as it was. */
  | 'unmatched'
  /**
   * A few lines standing in for a subtitle: a provider's error ("quota
   * reached") or a "translating…" placeholder.
   */
  | 'notice'
  /** Unreadable, or its file's own subtitle can't be read. */
  | 'unchecked';

/** Whether `text` is a handful of lines standing in for a subtitle, not a subtitle. */
export function isNotice(text: string): boolean {
  const timed = readTimes(text);
  return !!timed && timed.spans.length < MIN_LINES;
}

/** How a subtitle came out against its file, with what the logs need. */
export interface SubtitleJudgement {
  body: string | null;
  outcome: SyncOutcome;
  lines?: number;
  /** What it was timed against: the file's own subtitle, its speech, or nothing. */
  reference?: 'file subtitle' | 'speech' | 'none';
  plan?: Pick<RetimePlan, 'ratio' | 'fit' | 'chance'> & { delaysMs: number[] };
  /** Timed while more of the file's speech is being read: keep it only a while. */
  provisional?: boolean;
}

/**
 * The subtitle a SubMaker machine translation was made from, which it copies
 * the timings of, or null for anything else.
 */
export function translationSource(url: string): string | null {
  const made = /^(.*)\/translate\/([^/?]+)\/[^/?]+(?:\?.*)?$/.exec(url);
  return made ? `${made[1]}/subtitle/${made[2]}/eng.srt` : null;
}

/**
 * The lines words are matched on: a translation's are in another language
 * than the speech, so its source's, whose timings it shares.
 */
async function wordCues(text: string, link: SyncLink) {
  const source = translationSource(link.subtitleUrl);
  if (source)
    try {
      const { body } = await fetchSubtitle(source);
      return parseSubtitle(new TextDecoder().decode(body));
    } catch {
      /* its own lines then: speech still matches them */
    }
  return parseSubtitle(text);
}

/** `spans` moved as `plan` moves them. */
export function movedBy(spans: Span[], plan: RetimePlan): Span[] {
  return spans.map((s, i) => {
    const delay = plan.delays[i] ?? plan.parts[0].delayMs;
    return {
      startMs: s.startMs * plan.ratio + delay,
      endMs: s.endMs * plan.ratio + delay,
    };
  });
}

/**
 * An English subtitle of `link`'s file timed by the words heard in it: one
 * kept from before, else the first listed one its words time.
 */
async function englishFor(
  link: SyncLink,
  heard: SpeechStretch[] | null
): Promise<Span[] | null> {
  const kept = await englishTimings()
    .get(link.fileKey)
    .catch(() => undefined);
  if (kept) return kept === 'none' ? null : kept;
  if (!heard) return null;
  const listed = (await listedSubtitles().get(link.fileKey)) ?? [];
  const tries = listed
    .filter(
      (l) => l.english && l.url !== link.subtitleUrl && checkedAhead(l.url)
    )
    .slice(0, MAX_ENGLISH_TRIES);
  for (const { url } of tries) {
    try {
      const text = new TextDecoder().decode((await fetchSubtitle(url)).body);
      const timed = readTimes(text);
      if (!timed || timed.spans.length < MIN_LINES) continue;
      const plan = planFromWords(
        heard.map((s) => ({ startMs: s.startMs, words: s.words ?? [] })),
        parseSubtitle(text),
        fileEndOf(heard)
      ).plan;
      if (!plan) continue;
      const spans = movedBy(timed.dialogue, plan);
      await storeEnglish(link.fileKey, spans, 'words');
      return spans;
    } catch {
      /* the next one */
    }
  }
  // None timed: not tried again on every request for an hour.
  if (tries.length)
    await englishTimings()
      .set(link.fileKey, 'none', NO_REFERENCE_TTL_S)
      .catch(() => undefined);
  return null;
}

/** How the kept English timings were made, strongest last. */
const ENGLISH_BY = ['speech', 'words', 'file subtitle'] as const;
type EnglishBy = (typeof ENGLISH_BY)[number];
const englishMadeBy = () =>
  Cache.getInstance<string, EnglishBy>('subsync-english-by', undefined, 'sql');

/**
 * Keeps `spans` as the file's English timings unless ones made a stronger way
 * are kept: a speech-only plan never replaces timings words or the file's own
 * subtitle made. Timings kept before this was recorded were made by words.
 */
async function storeEnglish(
  fileKey: string,
  spans: Span[],
  by: EnglishBy
): Promise<boolean> {
  const kept = await englishTimings()
    .get(fileKey)
    .catch(() => undefined);
  if (kept && kept !== 'none') {
    const keptBy =
      (await englishMadeBy()
        .get(fileKey)
        .catch(() => undefined)) ?? 'words';
    if (ENGLISH_BY.indexOf(keptBy) > ENGLISH_BY.indexOf(by)) return false;
  }
  await englishTimings()
    .set(fileKey, spans, REFERENCE_TTL_S)
    .catch(() => undefined);
  await englishMadeBy()
    .set(fileKey, by, REFERENCE_TTL_S)
    .catch(() => undefined);
  return true;
}

/**
 * Whether hearing the file's words could give English timings: none kept, none
 * found missing within the hour, and an English subtitle to try. Spares a
 * transcription whose result nothing would use.
 */
async function englishWorthHearing(link: SyncLink): Promise<boolean> {
  const kept = await englishTimings()
    .get(link.fileKey)
    .catch(() => undefined);
  if (kept) return false;
  const listed =
    (await listedSubtitles()
      .get(link.fileKey)
      .catch(() => undefined)) ?? [];
  return listed.some(
    (l) => l.english && l.url !== link.subtitleUrl && checkedAhead(l.url)
  );
}

/** How `link`'s subtitle was listed: English, another language, or not listed. */
async function listedAs(
  link: SyncLink
): Promise<'english' | 'other' | undefined> {
  const listed = await listedSubtitles()
    .get(link.fileKey)
    .catch(() => undefined);
  const entry = listed?.find((l) => l.url === link.subtitleUrl);
  return entry ? (entry.english ? 'english' : 'other') : undefined;
}

/**
 * An English subtitle's lines as timed to its file, kept for the file's other
 * languages to be timed against: every subtitle of the file ends up in time
 * with the synced English one.
 */
async function keepEnglish(
  link: SyncLink,
  timed: TimedBody,
  plan: RetimePlan | null,
  by: string
): Promise<void> {
  // Timings made from the kept English add nothing to it.
  if (!plan || !(ENGLISH_BY as readonly string[]).includes(by)) return;
  if ((await listedAs(link)) !== 'english') return;
  const stored = await storeEnglish(
    link.fileKey,
    movedBy(timed.dialogue, plan),
    by as EnglishBy
  );
  if (!stored) return;
  logger.info(
    {
      fileKey: link.fileKey.slice(0, 12),
      track: subtitleLogId(link.subtitleUrl),
      by,
    },
    'kept a synced English subtitle’s timings for the file’s other languages'
  );
}

/**
 * A translated subtitle no plan placed, tried once more as one whose delay
 * jumps in steps (ad breaks) against the tracks trusted for it: kept only when
 * it then sits within a second of each of them throughout. Logged either way.
 */
function stepsFor(
  timed: TimedBody,
  trusted: Span[][],
  link: SyncLink,
  against: string
): RetimePlan | null {
  const started = Date.now();
  let plan: ReturnType<typeof planSteps> = null;
  try {
    plan = planSteps(timed.dialogue, trusted);
  } catch {
    plan = null;
  }
  logger.info(
    {
      fileKey: link.fileKey.slice(0, 12),
      track: subtitleLogId(link.subtitleUrl),
      against,
      tracks: trusted.length,
      steps: plan?.steps,
      delays: plan?.parts.map((p) => p.delayMs),
      matched: plan ? Math.round(plan.matched * 100) / 100 : undefined,
      ms: Date.now() - started,
    },
    plan
      ? 'timed a translated subtitle in steps (ad breaks): within a second of every trusted track'
      : 'a translated subtitle doesn’t fit in steps either: left as it was'
  );
  return plan;
}

/** `text` against the file `link` names: the retimed text, if any, and how it came out. */
export async function judgeToFile(
  text: string,
  link: SyncLink
): Promise<SubtitleJudgement> {
  const timed = readTimes(text);
  if (!timed) return { body: null, outcome: 'unchecked' };
  const lines = timed.spans.length;
  if (lines < MIN_LINES) return { body: null, outcome: 'notice', lines };
  const reference = await referenceFor(link);
  const mode = audioSyncMode();
  const notDialogue = timed.dialogue.filter(
    (d, i) => d.endMs === d.startMs && timed.spans[i].endMs > d.startMs
  ).length;
  const listed = await listedAs(link);
  const none = {
    body: null,
    outcome: 'unchecked' as const,
    lines,
    reference: 'none' as const,
  };
  const bySpeech = async (): Promise<SubtitleJudgement> => {
    // Speech timing first; words (transcribed now) only where it can't decide.
    const speech = await speechFor(link);
    if (!speech) return none;
    const match = planFromSpeech(speech, timed.dialogue);
    let plan = match.plan;
    let by: 'speech' | 'words' | 'english subtitle' | 'steps' | 'nothing' = plan
      ? 'speech'
      : 'nothing';
    // The synced English subtitle a translated one was measured against.
    let englishRef: Span[] | null = null;
    // Another language than English: timed to the synced English subtitle,
    // whose timing speech and words both checked, before speech alone.
    let englishLines: number | undefined;
    if (listed === 'other') {
      const english =
        (await englishFor(link, null)) ??
        ((await englishWorthHearing(link))
          ? await englishFor(link, await wordsFor(link, speech))
          : null);
      englishLines = english?.length;
      englishRef = english;
      const byEnglish = english ? planRetime(english, timed.dialogue) : null;
      logger.info(
        {
          fileKey: link.fileKey.slice(0, 12),
          track: subtitleLogId(link.subtitleUrl),
          englishLines: englishLines ?? 0,
          speech: plan ? Math.round(plan.parts[0].delayMs) : null,
          english: byEnglish ? Math.round(byEnglish.parts[0].delayMs) : null,
          parts: byEnglish?.parts.length,
        },
        byEnglish
          ? 'timed another language to the synced English subtitle'
          : english
            ? 'another language doesn’t match the synced English subtitle: speech decides'
            : 'no synced English subtitle for another language yet: speech decides'
      );
      if (byEnglish) {
        plan = byEnglish;
        by = 'english subtitle';
      }
    }
    const byWords = async (heard: SpeechStretch[] | null) => {
      if (!heard) return null;
      const found = planFromWords(
        heard.map((s) => ({ startMs: s.startMs, words: s.words ?? [] })),
        await wordCues(text, link),
        fileEndOf(heard)
      ).plan;
      // Kept as English timings only for a subtitle listed as English.
      if (found && listed === 'english')
        await storeEnglish(
          link.fileKey,
          movedBy(timed.dialogue, found),
          'words'
        );
      return found;
    };
    // A speech plan that only just passed is checked against the words; an
    // unchecked one leaves the subtitle as it is.
    let doubt: Doubt | undefined;
    if (by === 'speech' && plan && speechDoubtful(match)) {
      const english = listed === 'english';
      const words = english
        ? await byWords(await wordsFor(link, speech))
        : null;
      const settled = settleDoubtful(plan, english, words);
      plan = settled.plan;
      doubt = settled.doubt;
      if (!plan) by = 'nothing';
      else if (plan === words) by = 'words';
    }
    if (!plan && !doubt) {
      const heard = await wordsFor(link, speech);
      plan = await byWords(heard);
      if (plan) by = 'words';
      // Words of another language than the speech: time it by an English
      // subtitle of the same file that its words did time.
      if (!plan) {
        const english = await englishFor(link, heard);
        plan = english ? planRetime(english, timed.dialogue) : null;
        if (plan) by = 'english subtitle';
      }
    }
    // A translation nothing placed, or only doubtfully: maybe its delay jumps
    // in steps (ad breaks), which one delay or a split can't follow.
    if (!plan && listed === 'other' && englishRef) {
      const steps = stepsFor(timed, [englishRef], link, 'english subtitle');
      if (steps) {
        plan = steps;
        by = 'steps';
      }
    }
    // A stretched or many-part plan for an English subtitle checked part by
    // part against the words (English too), when they have been heard.
    let partsOff: string | undefined;
    let provisional = false;
    if (
      plan &&
      (plan.ratio !== 1 || plan.parts.length > 1) &&
      listed === 'english'
    ) {
      let heard: SpeechStretch[] = speech;
      if (!speech.some((s) => s.words)) {
        const kept = await speeches()
          .get(link.fileKey)
          .catch(() => undefined);
        heard = kept && kept !== 'none' ? kept : [];
      }
      // Parts no stretch was read in get a few of their own, in the background.
      const { extra, reading } = await extraSpeechFor(
        link,
        partsWanting(plan, timed.spans, heard)
      );
      provisional = reading;
      const words = [...heard, ...extra].flatMap((s) => s.words ?? []);
      if (words.length) {
        // This subtitle's own lines, paired line for line with its times.
        const check = checkParts(plan, timed.spans, parseSubtitle(text), words);
        if (check.off) {
          partsOff = `${check.off} of ${check.judged}`;
          plan = check.plan;
          if (!plan) by = 'nothing';
        }
      }
    }
    logger.info(
      {
        fileKey: link.fileKey.slice(0, 12),
        track: subtitleLogId(link.subtitleUrl),
        by,
        doubt,
        partsOff,
        provisional: provisional || undefined,
        speechAgreeing: match.agreeing,
        stretchDelays: match.stretches.map((d) =>
          d === null ? null : Math.round(d)
        ),
        wordsDropped: match.dropped || undefined,
        notDialogue: notDialogue || undefined,
        listed,
        ratio: plan && Math.round(plan.ratio * 1e5) / 1e5,
        delayMs: plan && Math.round(plan.parts[0].delayMs),
        parts: plan && plan.parts.length > 1 ? plan.parts.length : undefined,
      },
      'timed a subtitle by the file’s audio'
    );
    if (!provisional) await keepEnglish(link, timed, plan, by);
    if (!plan)
      return {
        body: null,
        outcome: 'unmatched',
        lines,
        reference: 'speech',
        provisional,
      };
    return { ...planned(timed, plan, link, 'speech'), provisional };
  };
  if (!reference) {
    if (mode === 'off') return none;
    if (mode === 'measure') {
      if (!alreadyMeasured(link))
        void wordCues(text, link)
          .then((cues) => measureSpeech(link, timed.dialogue, undefined, cues))
          .catch(() => null);
      return none;
    }
    return bySpeech();
  }
  const why: PlanNote[] = [];
  const cutsMs =
    (await chapterMarks()
      .get(link.fileKey)
      .catch(() => undefined)) ?? [];
  let plan = planRetime(reference, timed.dialogue, why, cutsMs);
  let by: 'file subtitle' | 'english subtitle' | 'steps' | 'nothing' = plan
    ? 'file subtitle'
    : 'nothing';
  if (!plan && listed === 'other') {
    const english = await englishFor(link, null);
    const byEnglish = english ? planRetime(english, timed.dialogue) : null;
    if (byEnglish) {
      plan = byEnglish;
      by = 'english subtitle';
    }
    // Neither placed it: maybe its delay jumps in steps (ad breaks). Kept only
    // within a second of the file's track and the synced English alike.
    if (!plan) {
      const steps = stepsFor(
        timed,
        [reference, ...(english ? [english] : [])],
        link,
        english ? 'file subtitle and english subtitle' : 'file subtitle'
      );
      if (steps) {
        plan = steps;
        by = 'steps';
      }
    }
  }
  const tried = why.at(-1);
  logger.info(
    {
      fileKey: link.fileKey.slice(0, 12),
      track: subtitleLogId(link.subtitleUrl),
      by,
      listed,
      lines,
      notDialogue: notDialogue || undefined,
      chapters: cutsMs.length || undefined,
      cutFinder: tried?.split?.length ? tried.split : undefined,
      changes: tried?.changes,
      clearParts: tried?.clearParts,
      outcome: plan ? undefined : why.map((w) => w.outcome),
      ratio: plan && Math.round(plan.ratio * 1e5) / 1e5,
      delays: plan?.parts.map((p) => Math.round(p.delayMs)),
      fit: plan?.fit ?? tried?.fit,
      chance: plan?.chance ?? tried?.chance,
    },
    'timed a subtitle by the file’s own subtitle'
  );
  await keepEnglish(link, timed, plan, by);
  // Only to measure: a file with its own track never needs its speech.
  if (mode === 'measure' && !alreadyMeasured(link))
    void wordCues(text, link)
      .then((cues) => measureSpeech(link, timed.dialogue, plan, cues))
      .catch(() => null);
  // A track of another language or cut than the subtitle's (a French track
  // on a MULTI release) can fail to place a subtitle the speech still can.
  // Speech still being read, or no read free: judged again soon, not kept.
  let waitingForAudio = false;
  if (!plan && mode === 'on') {
    logger.info(
      {
        fileKey: link.fileKey.slice(0, 12),
        track: subtitleLogId(link.subtitleUrl),
      },
      'the file’s own subtitle can’t place it: trying its audio'
    );
    const heard = await bySpeech();
    if (heard.body !== null || heard.outcome === 'in-time') return heard;
    waitingForAudio = !!heard.provisional || heard.outcome === 'unchecked';
  }
  if (!plan) {
    logger.debug(
      {
        subtitle: subtitleLogId(link.subtitleUrl),
        lines: timed.spans.length,
        why,
      },
      'the subtitle doesn’t match this file'
    );
    return {
      body: null,
      outcome: 'unmatched',
      lines,
      reference: 'file subtitle',
      provisional: waitingForAudio || undefined,
    };
  }
  return planned(timed, plan, link, 'file subtitle');
}

/** `timed` retimed by `plan`, unless it already matches. */
function planned(
  timed: TimedBody,
  plan: RetimePlan,
  link: SyncLink,
  reference: 'file subtitle' | 'speech'
): SubtitleJudgement {
  const lines = timed.spans.length;
  // Already in time: moving lines by less than a frame or two changes nothing anyone sees.
  if (
    plan.ratio === 1 &&
    plan.parts.every((p) => Math.abs(p.delayMs) < IN_SYNC_MS)
  ) {
    logger.debug(
      { subtitle: subtitleLogId(link.subtitleUrl), reference, fit: plan.fit },
      'the subtitle is already in time with this file'
    );
    return {
      body: null,
      outcome: 'in-time',
      lines,
      reference,
      plan: planSummary(plan),
    };
  }
  logger.debug(
    {
      subtitle: subtitleLogId(link.subtitleUrl),
      reference,
      ratio: plan.ratio,
      parts: plan.parts,
      fit: plan.fit,
      chance: plan.chance,
    },
    'retimed a subtitle to its file'
  );
  return {
    body: applyPlan(timed, plan),
    outcome: 'retimed',
    lines,
    reference,
    plan: planSummary(plan),
  };
}

/**
 * Links whose subtitle is made when asked for, such as a machine translation:
 * fetching one to check it would start the work and spend its quota.
 */
const ON_DEMAND =
  /\/(?:translate|auto|learn|xsync|xembedded|file-translate|sync-subtitles|auto-subtitles)\//i;

export const madeOnDemand = (url: string) => ON_DEMAND.test(url);

/**
 * Subtitles whose every download counts against a small quota on the
 * provider's key: SubDL's. Checking them ahead would spend it on subtitles
 * nobody opens, so they are checked only when opened.
 */
const QUOTA_LIMITED = /(?:^|[/_-])subdl[_-]/i;

/** Whether a list may fetch this subtitle ahead of time to check it. */
export const checkedAhead = (url: string) =>
  !madeOnDemand(url) && !QUOTA_LIMITED.test(url);

/** How long a quota-limited provider is taken as spent after it answers with a quota notice. */
const QUOTA_PAUSE_MS = 60 * 60 * 1000;
/** How long a notice's outcome is kept for its subtitle. */
const NOTICE_TTL_S = 3600;
let quotaSpentUntil = 0;

/** Records a quota-limited provider answering with a quota notice instead of its subtitle. */
export function noteNotice(url: string, text: string, now = Date.now()) {
  if (QUOTA_LIMITED.test(url) && /quota|\b429\b/i.test(text))
    quotaSpentUntil = now + QUOTA_PAUSE_MS;
}

/**
 * Whether this subtitle comes from a provider whose quota recently ran out:
 * opening it would give the same notice, so lists put it last.
 */
export const quotaSpent = (url: string, now = Date.now()) =>
  QUOTA_LIMITED.test(url) && now < quotaSpentUntil;

/**
 * How long a subtitle's outcome is kept. A notice is kept briefly, as the real
 * subtitle may come once the quota resets; so is a subtitle that couldn't be
 * checked, as the file's timings are asked again an hour later and a list
 * should sort by them once they are read.
 */
export function outcomeTtl(outcome: SyncOutcome): number {
  if (outcome === 'notice') return NOTICE_TTL_S;
  if (outcome === 'unchecked') return NO_REFERENCE_TTL_S;
  return FOREVER_S;
}

/**
 * How many subtitles per language a list checks ahead. The list itself keeps
 * every subtitle (how many is the subtitle addon's setting); the rest are
 * served as they are and checked only when opened, so one play cannot spend a
 * download-quota provider's allowance on a long list.
 */
export const MAX_CHECKED_PER_LANGUAGE = 5;

/**
 * One key for every spelling of a language ('eng', 'ENG', 'en'), so they share
 * a cap; a code the language table lacks is trimmed and lower-cased.
 */
function languageKey(lang: string | undefined): string {
  const raw = (lang ?? '').trim().toLowerCase();
  return (raw && tagLanguage(raw)) || raw;
}

/** The first `perLanguage` of each language, in order. */
export function limitPerLanguage<T extends { lang?: string }>(
  items: T[],
  perLanguage: number
): T[] {
  const seen = new Map<string, number>();
  return items.filter((item) => {
    const key = languageKey(item.lang);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count <= perLanguage;
  });
}

/** How many subtitles are checked at once when a list is asked for. */
const CHECKS_AT_ONCE = 4;

/**
 * Checks each subtitle against its file, a few at a time, for at most
 * `budgetMs`, and gives how each came out. Checks still running when time is
 * up carry on, so their results are ready when the subtitle is opened.
 */
export async function checkSubtitles(
  items: { token: string; link: SyncLink; lang?: string }[],
  budgetMs: number
): Promise<Map<string, SyncOutcome>> {
  const queue = limitPerLanguage(
    items.filter((i) => checkedAhead(i.link.subtitleUrl)),
    MAX_CHECKED_PER_LANGUAGE
  );
  const work = async () => {
    while (queue.length) {
      const item = queue.shift()!;
      if (await outcomes().get(item.token)) continue;
      await syncedSubtitle(item.token, item.link).catch((error) =>
        logger.debug(
          { err: error instanceof Error ? error.message : String(error) },
          'could not check a subtitle'
        )
      );
    }
  };
  const all = Promise.all(Array.from({ length: CHECKS_AT_ONCE }, work));
  await Promise.race([
    all,
    new Promise((resolve) => setTimeout(resolve, budgetMs)),
  ]);
  const found = new Map<string, SyncOutcome>();
  for (const { token, link } of items) {
    const outcome = await outcomes().get(token);
    // A retimed copy is kept here, so it still works when its provider's
    // quota is spent; anything else would be downloaded again and get the notice.
    if (quotaSpent(link.subtitleUrl) && outcome !== 'retimed')
      found.set(token, 'notice');
    else if (outcome) found.set(token, outcome);
  }
  return found;
}

const planSummary = (plan: RetimePlan) => ({
  ratio: plan.ratio,
  delaysMs: plan.parts.map((p) => Math.round(p.delayMs)),
  fit: Math.round(plan.fit * 1000) / 1000,
  chance: Math.round(plan.chance * 1000) / 1000,
});

/**
 * A subtitle link as logs may show it: SubMaker's file id (for a "Make" entry,
 * the subtitle it translates), else the host and a short hash. Never the URL,
 * which can carry an addon's config.
 */
export function subtitleLogId(url: string): string {
  const named = /\/(translate|subtitle)\/([^/?]+)/.exec(url);
  if (named) {
    let id = named[2];
    try {
      id = decodeURIComponent(id);
    } catch {
      /* a malformed escape: kept as it is */
    }
    return `${named[1]}:${id.slice(0, 60)}`;
  }
  let host = 'unknown';
  try {
    host = new URL(url).host;
  } catch {
    /* not a URL */
  }
  return `${host}#${hash(url).slice(0, 8)}`;
}
