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

/** How long a subtitle waits for its file's link to finish loading. */
const LOADING_WAIT_MS = 8_000;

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
  link: SyncLink
): Promise<{ token: string; link: SyncLink }> {
  const clicked = parsePlaybackUrl(link.fileUrl);
  if (!clicked) return { token, link };
  const seen = playedForClick(clicked.metadataId, clicked.filename);
  // Its link still loading: what it serves decides, if it says in time.
  const played = seen
    ? await settled(seen, Date.now() + LOADING_WAIT_MS, () =>
        playedForClick(clicked.metadataId, clicked.filename)
      )
    : undefined;
  if (!played?.url || !played.filename || played.filename === clicked.filename)
    return { token, link };
  const made = await createSyncLink(link.subtitleUrl, {
    url: played.url,
    filename: played.filename,
  });
  logger.info(
    { clicked: clicked.filename, played: played.filename },
    'subtitle timed to the file failover played, not the one clicked'
  );
  return made;
}

/**
 * A subtitle retimed to the file being played. Anything that keeps it from
 * being retimed sends the subtitle as it was, so a synced link is never worse
 * than the original.
 */
router.get(
  '/:token.:ext',
  async (req: Request<SubsyncParams>, res: Response) => {
    const found = await getSyncLink(req.params.token);
    if (!found) {
      res.status(404).send('This subtitle link has expired.');
      return;
    }
    let link = found;
    try {
      const timed = await linkForPlayed(req.params.token, found);
      link = timed.link;
      const answer = await syncedSubtitle(timed.token, link);
      // Hidden from every list from now on, Stremio's and the TV app's.
      if (answer.failure === 'permanent')
        await markSubtitleBroken(
          link.subtitleUrl,
          'addon stand-in: broken or removed'
        );
      res.setHeader('Content-Type', answer.contentType);
      res.setHeader('X-Subtitle-Synced', answer.synced ? 'yes' : 'no');
      // The same address can be timed to another file once failover says
      // which one plays, so a player keeps no copy of it.
      res.setHeader('Cache-Control', 'no-store');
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
