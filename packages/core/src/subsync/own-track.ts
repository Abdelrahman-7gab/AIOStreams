import { createHash } from 'node:crypto';
import { Cache, createLogger } from '../utils/index.js';
import { tagLanguage } from '../utils/languages.js';
import { clusterHead, readBlock, type ClusterHead } from './blocks.js';
import { readAll, type ByteReader } from './byte-reader.js';
import { BLOCK_GROUP, SIMPLE_BLOCK, head } from './ebml.js';
import {
  blockText,
  decoded,
  openMatroska,
  type CueEntry,
  type MkvFile,
  type MkvSubtitle,
} from './file.js';
import { finalUrl, rangeReader } from './reader.js';
import { MIN_REFERENCE_LINES } from './timings.js';

/**
 * A machine translation of a file's own text subtitle track, for files whose
 * addons found no subtitle at all: the track's lines are read from the file
 * (only the blocks its index points at) and SubMaker translates them.
 */

const logger = createLogger('subsync');

const HEAD_BYTES = 256 * 1024;
const READ_TIMEOUT_MS = 20_000;
/** Index entries read together when this close in their cluster. */
const MERGE_GAP = 64 * 1024;
const BLOCK_READ = 4096;
const READS_AT_ONCE = 16;
const UNTIMED_MS = 4000;
const TRANSLATE_TIMEOUT_MS = 180_000;
const KEEP_S = 30 * 24 * 3600;
/** A translation that failed is tried again by a request after this. */
const RETRY_S = 2 * 60;

export interface OwnTrackJob {
  fileUrl: string;
  /** SubMaker's address and its config token, from its manifest URL. */
  submaker: string;
  config: string;
  /** The language to translate to, as the player asked for it (e.g. 'ara'). */
  lang: string;
}

const jobs = () =>
  Cache.getInstance<string, OwnTrackJob>('subsync-own-jobs', undefined, 'sql');
const results = () =>
  Cache.getInstance<string, string | 'none' | 'failed'>(
    'subsync-own-results',
    undefined,
    'sql'
  );
const running = new Map<string, Promise<void>>();

/** SubMaker's base and config from an addon manifest URL, else null. */
export function submakerOf(
  manifestUrl: string
): { submaker: string; config: string } | null {
  const m = /^(https?:\/\/[^?#]+?)\/addon\/([^/?#]+)\/manifest\.json$/.exec(
    manifestUrl
  );
  return m ? { submaker: m[1], config: m[2] } : null;
}

/** A token for the translation of `fileKey`'s own track into `job.lang`. */
export async function ownTrackToken(
  fileKey: string,
  job: OwnTrackJob
): Promise<string> {
  const token = createHash('sha256')
    .update(`${fileKey}|${job.lang}|${job.config}`)
    .digest('base64url')
    .slice(0, 32);
  await jobs().set(token, job, KEEP_S);
  return token;
}

export type OwnTranslation =
  { state: 'done'; srt: string } | { state: 'running' } | { state: 'none' };

/** Where the translation stands, starting it when nothing is running. Null: unknown token. */
export async function ownTranslation(
  token: string
): Promise<OwnTranslation | null> {
  const kept = await results().get(token);
  if (kept === 'none') return { state: 'none' };
  if (kept === 'failed') return { state: 'running' };
  if (kept) return { state: 'done', srt: kept };
  const job = await jobs().get(token);
  if (!job) return null;
  if (!running.has(token)) {
    const work = translate(token, job).finally(() => running.delete(token));
    running.set(token, work);
  }
  return { state: 'running' };
}

async function translate(token: string, job: OwnTrackJob): Promise<void> {
  const started = Date.now();
  let srt: string | null;
  try {
    srt = await readOwnTrackSrt(job.fileUrl);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'could not read the file’s own subtitle track'
    );
    return;
  }
  if (!srt) {
    // No text track to translate (pictures, or none the index covers).
    await results().set(token, 'none', KEEP_S);
    logger.info({ ms: Date.now() - started }, 'no own text track to translate');
    return;
  }
  const readMs = Date.now() - started;
  try {
    const res = await fetch(`${job.submaker}/api/translate-file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: srt,
        targetLanguage: job.lang,
        sourceLanguage: 'eng',
        configStr: job.config,
      }),
      signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
    });
    const body = (await res.text()).trimStart();
    if (
      !res.ok ||
      body.includes('[TRANSLATION_ERROR]') ||
      !body.includes('-->')
    )
      throw new Error(`SubMaker answered ${res.status}: ${body.slice(0, 120)}`);
    await results().set(token, body, KEEP_S);
    logger.info(
      { readMs, translateMs: Date.now() - started - readMs },
      'translated the file’s own subtitle track'
    );
  } catch (error) {
    // A busy provider: tried again by a request in a few minutes.
    await results().set(token, 'failed', RETRY_S);
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'could not translate the file’s own subtitle track'
    );
  }
}

/** The file's own full text subtitle track as SRT, English first; null when it has none. */
export async function readOwnTrackSrt(fileUrl: string): Promise<string | null> {
  const url = await finalUrl(fileUrl, READ_TIMEOUT_MS);
  return ownTrackSrtFrom(rangeReader(url, READ_TIMEOUT_MS));
}

export async function ownTrackSrtFrom(
  reader: ByteReader
): Promise<string | null> {
  const start = await readAll(reader, 0, HEAD_BYTES);
  const mkv = await openMatroska(reader, start);
  if (!mkv) return null;
  const track = pickTrack(mkv);
  if (!track) return null;
  const events = await readTrack(mkv, track);
  return events.length >= MIN_REFERENCE_LINES ? toSrt(events) : null;
}

function pickTrack(mkv: MkvFile): MkvSubtitle | null {
  const full = mkv.subtitles.filter(
    (t) =>
      t.kind !== 'pgs' &&
      !t.isForced &&
      (mkv.cues.get(t.number)?.length ?? 0) >= MIN_REFERENCE_LINES
  );
  const english = (t: MkvSubtitle) =>
    !t.language || tagLanguage(t.language) === 'en' ? 0 : 1;
  full.sort(
    (a, b) =>
      english(a) - english(b) ||
      (mkv.cues.get(b.number)?.length ?? 0) -
        (mkv.cues.get(a.number)?.length ?? 0)
  );
  return full[0] ?? null;
}

interface Line {
  startMs: number;
  endMs: number;
  text: string;
}

/** The track's lines, read from where the index puts each block. */
async function readTrack(mkv: MkvFile, track: MkvSubtitle): Promise<Line[]> {
  const byCluster = new Map<number, CueEntry[]>();
  for (const cue of mkv.cues.get(track.number) ?? []) {
    // ponytail: entries without a place in their cluster are skipped; scan the cluster if files need it.
    if (cue.relative === undefined) continue;
    const list = byCluster.get(cue.cluster) ?? [];
    list.push(cue);
    byCluster.set(cue.cluster, list);
  }
  const lines: Line[] = [];
  const clusters = [...byCluster];
  let next = 0;
  const worker = async () => {
    while (next < clusters.length) {
      const [at, entries] = clusters[next++];
      lines.push(...(await readCluster(mkv, track, at, entries)));
    }
  };
  await Promise.all(Array.from({ length: READS_AT_ONCE }, worker));
  return lines.sort((a, b) => a.startMs - b.startMs);
}

async function readCluster(
  mkv: MkvFile,
  track: MkvSubtitle,
  at: number,
  entries: CueEntry[]
): Promise<Line[]> {
  const cluster: ClusterHead | null = clusterHead(
    await readAll(mkv.reader, at, 64),
    at
  );
  if (!cluster) return [];
  const sorted = [...entries].sort((a, b) => a.relative! - b.relative!);
  const out: Line[] = [];
  // Runs of nearby entries, one read each.
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (
      j < sorted.length &&
      sorted[j].relative! - sorted[j - 1].relative! <= MERGE_GAP
    )
      j++;
    const from = cluster.data + sorted[i].relative!;
    const bytes = await readAll(
      mkv.reader,
      from,
      sorted[j - 1].relative! - sorted[i].relative! + BLOCK_READ
    );
    for (const cue of sorted.slice(i, j)) {
      const offset = cluster.data + cue.relative! - from;
      const found = head(bytes, offset);
      if (
        !found ||
        (found.id !== SIMPLE_BLOCK && found.id !== BLOCK_GROUP) ||
        found.size < 0 ||
        offset + found.length + found.size > bytes.length
      )
        continue;
      const block = readBlock(
        bytes.subarray(offset, offset + found.length + found.size),
        found
      );
      if (!block || block.track !== track.number) continue;
      const startMs =
        cluster.timestamp !== undefined
          ? (cluster.timestamp + block.relative) * mkv.scaleMs
          : cue.timeMs;
      const durationMs =
        block.duration !== undefined
          ? block.duration * mkv.scaleMs
          : (cue.durationMs ?? UNTIMED_MS);
      const payload = await decoded(block.payload, track.encoding, 1);
      const text = lineText(track, blockText(track, payload));
      if (text) out.push({ startMs, endMs: startMs + durationMs, text });
    }
    i = j;
  }
  return out;
}

/** An ASS block is "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text". */
export function lineText(
  track: Pick<MkvSubtitle, 'kind'>,
  raw: string
): string {
  const text = track.kind === 'ass' ? raw.split(',').slice(8).join(',') : raw;
  return text
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

const stamp = (ms: number) => {
  const t = Math.max(0, Math.round(ms));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(t / 3_600_000))}:${p(Math.floor(t / 60_000) % 60)}:${p(Math.floor(t / 1000) % 60)},${p(t % 1000, 3)}`;
};

export function toSrt(lines: Line[]): string {
  return lines
    .map(
      (l, i) =>
        `${i + 1}\n${stamp(l.startMs)} --> ${stamp(l.endMs)}\n${l.text}\n`
    )
    .join('\n');
}
