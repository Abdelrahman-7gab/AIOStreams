import { Router, Request, Response } from 'express';
import {
  createLogger,
  createSyncLink,
  getSyncLink,
  parsePlaybackUrl,
  playedForClick,
  settled,
  syncedSubtitle,
  type SyncLink,
} from '@aiostreams/core';
import { markSubtitleBroken } from '../jellyfin/brokenSubtitles.js';

const logger = createLogger('server');
const router: Router = Router();

/** How long a subtitle waits, from its request, for its file's link to finish loading. */
const LOADING_WAIT_MS = 8_000;
/** How long a player keeps a subtitle timed to a file that is settled. */
const SETTLED_CACHE_S = 300;

interface SubsyncParams {
  token: string;
  ext: string;
}

/**
 * The link to time by: the one made for the clicked file, or, when opening
 * that file's playback link served another (failover), one for what it served.
 */
async function linkForPlayed(
  token: string,
  link: SyncLink,
  startedAt: number
): Promise<{ token: string; link: SyncLink; loading: boolean }> {
  const clicked = parsePlaybackUrl(link.fileUrl);
  if (!clicked) return { token, link, loading: false };
  const seen = playedForClick(clicked.metadataId, clicked.filename);
  // Its link still loading: what it serves decides, if it says in time
  // (nothing loading: no wait).
  const played = seen
    ? await settled(seen, startedAt + LOADING_WAIT_MS, () =>
        playedForClick(clicked.metadataId, clicked.filename)
      )
    : undefined;
  const loading = !!played?.loading;
  if (!played?.url || !played.filename || played.filename === clicked.filename)
    return { token, link, loading };
  const made = await createSyncLink(link.subtitleUrl, {
    url: played.url,
    filename: played.filename,
    originalLanguage: link.originalLanguage,
  });
  logger.info(
    { clicked: clicked.filename, played: played.filename },
    'subtitle timed to the file failover played, not the one clicked'
  );
  return { ...made, loading };
}

/**
 * A subtitle retimed to the file being played. Anything that keeps it from
 * being retimed sends the subtitle as it was, so a synced link is never worse
 * than the original.
 */
router.get(
  '/:token.:ext',
  async (req: Request<SubsyncParams>, res: Response) => {
    const startedAt = Date.now();
    const found = await getSyncLink(req.params.token);
    if (!found) {
      res.status(404).send('This subtitle link has expired.');
      return;
    }
    let link = found;
    try {
      const timed = await linkForPlayed(req.params.token, found, startedAt);
      link = timed.link;
      const answer = await syncedSubtitle(timed.token, link);
      // Hidden from every list from now on, Stremio's and the TV app's.
      if (answer.failure === 'permanent')
        await markSubtitleBroken(
          link.subtitleUrl,
          'addon stand-in: broken or removed'
        );
      res.setHeader('Content-Type', answer.contentType);
      let syncedAs = answer.synced ? 'yes' : 'no';
      if (answer.substitute) syncedAs = 'substitute';
      res.setHeader('X-Subtitle-Synced', syncedAs);
      // A file still loading, or timings not there yet: the same address can be
      // timed to another file later, so a player keeps no copy. Otherwise briefly.
      res.setHeader(
        'Cache-Control',
        timed.loading || !answer.synced
          ? 'no-store'
          : `private, max-age=${SETTLED_CACHE_S}`
      );
      res.status(200).send(answer.body);
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'could not serve a synced subtitle, sending the original'
      );
      res.redirect(302, link.subtitleUrl);
    }
  }
);

export default router;
