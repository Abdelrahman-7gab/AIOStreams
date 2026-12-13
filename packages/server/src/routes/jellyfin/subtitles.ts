import { Router, type Request, type Response } from 'express';
import {
  Cache,
  convertSubtitle,
  createLogger,
  createSyncLink,
  decodeSubtitleBytes,
  externalSubtitleFor,
  isMadeTranslation,
  readBodyCapped,
  judgeToFile,
  subtitleExtensionOf,
  subtitleFailureOf,
  subtitleLogId,
  subtitleSyncEnabled,
  translationInProgress,
  type SubtitleFormat,
  playedFor,
  playedForTitles,
  settled,
  parsePlaybackUrl,
  type PlayedFile,
  playTagFor,
  readToken,
  allSourcesOf,
  WatchSessionRepository,
} from '@aiostreams/core';
import { jfOptional, param } from './context.js';
import { ensureMemo, locate, pickSource } from './playback.js';
import { streamedOf } from './streamedVersion.js';
import { withinBudget } from './retimeBudget.js';
import { markSubtitleBroken } from './brokenSubtitles.js';

const logger = createLogger('jellyfin');
const router: Router = Router({ mergeParams: true });

const bodyCache = Cache.getInstance<
  string,
  { body: string; contentType: string }
>('jellyfin-subtitle-body', 1000);
const BODY_TTL = 3600;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CACHED_BYTES = 512 * 1024;
/**
 * How long a request waits for the file's timings. The first look at a file can
 * take minutes on a slow CDN, past a player's own timeout; past this the
 * original subtitle is served and the read carries on for the next request.
 * The request limit below caps it.
 */
const RETIME_BUDGET_MS = 16_000;
/**
 * The whole request stays under the TV app's 20 s subtitle limit: a
 * translation's wait (17 s) leaves the retime what is left of 18 s.
 */
const REQUEST_LIMIT_MS = 18_000;

function formatOf(raw: string): SubtitleFormat {
  const f = raw.toLowerCase();
  if (f === 'js' || f === 'json') return 'json';
  if (f === 'srt' || f === 'subrip') return 'srt';
  if (f === 'ass' || f === 'ssa') return 'ass';
  return 'vtt';
}

async function fetchSubtitle(
  url: string,
  lang: string
): Promise<{ raw: string; cacheable: boolean } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      // Gone for good: hidden from every list from now on.
      if (res.status === 404 || res.status === 410)
        void markSubtitleBroken(url, `HTTP ${res.status}`);
      return null;
    }

    return {
      raw: decodeSubtitleBytes(await readBodyCapped(res, MAX_BYTES), lang),
      cacheable: !/\bno-(?:store|cache)\b/i.test(
        res.headers.get('cache-control') ?? ''
      ),
    };
  } catch (error) {
    logger.debug(
      { url, err: error instanceof Error ? error.message : String(error) },
      'subtitle fetch failed'
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** How often a translation being made is asked for again. */
const TRANSLATION_POLL_MS = 10_000;
/** A translation not done by then is left to the addon's own reload. */
const TRANSLATION_GIVE_UP_MS = 8 * 60_000;
/** How long a finished translation is kept for its requests. */
const TRANSLATION_KEEP_MS = 15 * 60_000;
/**
 * How long a subtitle request waits for a machine translation: as long as the
 * Android TV app allows, which gives up on a subtitle after about 20 s (seen
 * 2026-12-13: it asked again every 20 s and never got the answers sent at
 * 35 s); past this, the lines so far. SubMaker translating every chunk at once
 * finished a 1,000-line episode in 10 s.
 */
const TRANSLATION_WAIT_MS = 17_000;
const translations = new Map<string, Promise<string | null>>();

/**
 * Starts a machine translation the user is about to open: asks for it until the
 * addon has made all of it, keeping the finished subtitle for its request.
 */
export function startTranslation(url: string, lang: string): void {
  if (translations.has(url)) return;
  const job = (async () => {
    const until = Date.now() + TRANSLATION_GIVE_UP_MS;
    while (Date.now() < until) {
      const fetched = await fetchSubtitle(url, lang);
      if (fetched && !translationInProgress(fetched.raw)) {
        const failure = subtitleFailureOf(fetched.raw);
        if (failure === 'permanent') return null;
        // A slow or busy provider: asked again at the next poll.
        if (!failure) return fetched.raw;
      }
      await new Promise((r) => setTimeout(r, TRANSLATION_POLL_MS));
    }
    return null;
  })().catch(() => null);
  translations.set(url, job);
  logger.info('started a machine translation ahead of its subtitle request');
  void job.then((raw) => {
    logger.info({ done: raw !== null }, 'machine translation ahead ended');
    setTimeout(() => translations.delete(url), TRANSLATION_KEEP_MS).unref();
  });
}

interface PlayingFile {
  url: string;
  filename?: string;
  size?: number;
}

/** How long a subtitle waits, from its request, for a link still loading: the TV app gives up near 20 s, and retiming takes a few. */
const LOADING_WAIT_MS = 12_000;
/** A device's report older than this says nothing about what it plays now. */
const REPORT_WINDOW_MS = 6 * 3600_000;

/**
 * The file this profile plays: what the last link it opened for this item
 * served, failover included. A client's subtitle request names a version, but
 * not reliably the one it plays (the Origin app names the last one it listed),
 * and its playback reports are no better. Waits up to 3 s for that link when
 * the item has several versions, as a subtitle can be asked for first; and for
 * a link still loading, until it says what it served (else the file clicked).
 */
async function playingFile<T extends PlayingFile & { msid: string }>(
  userId: string,
  memoItemId: string,
  locItemId: string,
  sources: T[],
  asked: T,
  startedAt: number,
  reported: () => Promise<{ file: PlayingFile; at: number } | undefined>
): Promise<{ file: PlayingFile; by: string }> {
  const tag = playTagFor(userId, memoItemId);
  // The titles this item's own links name, for a link opened without its tag.
  const titles = sources
    .map((s) => parsePlaybackUrl(s.url)?.metadataId)
    .filter((id): id is string => !!id);
  const fileOf = (played: PlayedFile): PlayingFile => {
    // A file it can't name: the one asked for, as before.
    if (!played.filename) return asked;
    const listed = sources.find((s) => s.filename === played.filename);
    if (listed) return listed;
    return played.url ? { url: played.url, filename: played.filename } : asked;
  };
  const found = async (
    played: PlayedFile,
    again: () => PlayedFile | undefined,
    by: string
  ) => {
    if (!played.loading) return { file: fileOf(played), by };
    const now = await settled(played, startedAt + LOADING_WAIT_MS, again);
    return {
      file: fileOf(now),
      by: now.loading
        ? `${by}, still loading: the file clicked`
        : `${by}, after it loaded`,
    };
  };
  // What this device last reported playing: a player that asks under another
  // version and replays through its own proxy (the TV app) never reopens the
  // server's link, but its reports name what it plays.
  const report = sources.length > 1 ? await reported() : undefined;
  const until = Date.now() + (sources.length > 1 ? 3000 : 0);
  for (;;) {
    const mine = playedFor(tag);
    // A link opened since the report wins: a version switched to.
    if (mine && (!report || mine.at >= report.at))
      return found(mine, () => playedFor(tag), 'profile link');
    if (!report) {
      const any = playedForTitles(titles);
      if (any) return found(any, () => playedForTitles(titles), 'episode link');
      // A link this server can't read (not its own): the version streamed.
      const streamed = streamedOf(userId, locItemId, sources);
      if (streamed) return { file: streamed, by: 'stream route' };
    }
    if (Date.now() >= until)
      return report
        ? { file: report.file, by: 'device report' }
        : { file: asked, by: 'asked' };
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function subtitleHandler(req: Request, res: Response) {
  const startedAt = Date.now();
  const msid = param(req, 'mediaSourceId').replace(/-/g, '').toLowerCase();
  const loc = await locate(req, param(req, 'itemId'), {
    hintMsid: msid,
    bySession: true,
  });
  if (!loc) {
    res.status(404).end();
    return;
  }
  const memo = await ensureMemo(loc);
  if (!memo) {
    res.status(404).end();
    return;
  }
  const source = pickSource(memo, loc.requestedMsid);
  const track = source
    ? externalSubtitleFor(source, Number(param(req, 'index')))
    : undefined;
  if (!source || !track) {
    res.status(404).end();
    return;
  }
  const to = formatOf(param(req, 'format'));
  // Timed to the file this profile is playing, which a client may not have
  // named here, once its own subtitle can be read.
  const { file: playing, by: timedBy } = await playingFile(
    loc.ctx.userId,
    memo.itemId,
    loc.itemId,
    memo.sources,
    source,
    startedAt,
    async () => {
      const deviceId = readToken(loc.ctx.token)?.d ?? loc.ctx.client.deviceId;
      if (!deviceId || deviceId === 'unknown' || !memo.videoId)
        return undefined;
      const last = await WatchSessionRepository.lastSourceOnDevice(
        loc.ctx.watch,
        deviceId,
        memo.videoId,
        Date.now() - REPORT_WINDOW_MS
      ).catch(() => null);
      if (!last) return undefined;
      const record =
        memo.sources.find((s) => s.msid === last.mediaSourceId) ??
        (await allSourcesOf(memo).catch(() => undefined))?.find(
          (s) => s.msid === last.mediaSourceId
        );
      return record ? { file: record, at: last.at } : undefined;
    }
  );
  // Every request, served from the copy or not: which file, and how it was known.
  logger.info(
    {
      item: memo.videoId,
      asked: source.filename,
      askedMsid: msid,
      playing: playing.filename,
      by: timedBy,
      waitedMs: Date.now() - startedAt,
    },
    playing.filename !== source.filename
      ? 'subtitle asked for another version than the one playing: timed to the one playing'
      : 'subtitle timed to the version asked for'
  );
  const sync =
    subtitleSyncEnabled() && playing && (playing.filename || playing.size)
      ? await createSyncLink(track.url, {
          url: playing.url,
          filename: playing.filename,
          size: playing.size,
        }).catch(() => undefined)
      : undefined;
  const key = `${track.url}|${to}${sync ? `|${sync.link.fileKey}` : ''}`;
  let converted = await bodyCache.get(key).catch(() => undefined);
  let cacheable = true;
  if (!converted) {
    // Picked by hand too: waiting beats SubMaker's "reload later" stand-in.
    if (isMadeTranslation(track)) startTranslation(track.url, track.lang);
    const started = translations.get(track.url);
    const made = started
      ? await withinBudget(started, TRANSLATION_WAIT_MS)
      : null;
    const fetched = made
      ? { raw: made, cacheable: true }
      : await fetchSubtitle(track.url, track.lang);
    if (!fetched) {
      res.status(502).end();
      return;
    }
    // An addon's stand-in for a failed download (SubMaker's "download failed").
    const failure = subtitleFailureOf(fetched.raw);
    if (failure === 'permanent') {
      await markSubtitleBroken(track.url, 'addon stand-in: broken or removed');
      res.status(502).end();
      return;
    }
    if (failure === 'temporary') fetched.cacheable = false;
    let retimed: string | null = null;
    let timedOut = false;
    let judged: Awaited<ReturnType<typeof judgeToFile>> | undefined;
    // A stand-in or a translation still being made: nothing final to time.
    if (sync && failure !== 'temporary') {
      const work = judgeToFile(fetched.raw, sync.link).catch((error) => {
        logger.debug(
          { err: error instanceof Error ? error.message : String(error) },
          'could not retime a subtitle to its file'
        );
        return undefined;
      });
      // Too little time left (a translation that finished late): served as
      // fetched, the retime finishing in the background for the next request.
      const budget = Math.min(
        RETIME_BUDGET_MS,
        REQUEST_LIMIT_MS - (Date.now() - startedAt)
      );
      const done = budget >= 1000 ? await withinBudget(work, budget) : null;
      // null: still running past the budget; undefined: it failed.
      if (done === null) timedOut = true;
      else if (done) {
        judged = done;
        retimed = done.body;
      }
    }
    let aheadTranslation: string | undefined;
    if (started) aheadTranslation = made ? 'finished' : 'not ready';
    let syncVerdict = 'off';
    if (sync && failure === 'temporary') syncVerdict = 'not final';
    else if (sync && timedOut) syncVerdict = 'file timings still loading';
    else if (sync) syncVerdict = judged?.outcome ?? 'failed';
    logger.info(
      {
        item: memo.videoId,
        file: playing?.filename,
        track: subtitleLogId(track.url),
        lang: track.lang,
        aheadTranslation,
        stillTranslating: failure === 'temporary' || undefined,
        sync: syncVerdict,
        reference: judged?.reference,
        lines: judged?.lines,
        plan: judged?.plan,
        ms: Date.now() - startedAt,
      },
      'served a subtitle'
    );
    converted = convertSubtitle(
      retimed ?? fetched.raw,
      subtitleExtensionOf(track.url),
      to
    );
    // The original, served only because the file's timings were slow, is not kept.
    cacheable = fetched.cacheable && !timedOut;
    if (
      cacheable &&
      Buffer.byteLength(converted.body, 'utf8') <= MAX_CACHED_BYTES
    ) {
      void bodyCache.set(key, converted, BODY_TTL).catch(() => undefined);
    }
  }
  res.setHeader('Content-Type', converted.contentType);
  // Not kept by the player: the same address is timed to whichever file plays,
  // which a switch of version changes. This server keeps a copy per file.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(converted.body);
}

router.get(
  [
    '/Videos/:itemId/:mediaSourceId/Subtitles/:index/Stream.:format',
    '/Videos/:itemId/:mediaSourceId/Subtitles/:index/:start/Stream.:format',
  ],
  jfOptional(subtitleHandler)
);

export default router;
