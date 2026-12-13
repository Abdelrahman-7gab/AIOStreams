import { Router, Request, Response } from 'express';
import { createLogger, ownTranslation } from '@aiostreams/core';

const logger = createLogger('server');
const router: Router = Router();

// Read as SubMaker's own stand-in, so the subtitle route waits and asks again.
const IN_PROGRESS = `1
00:00:00,000 --> 04:00:00,000
TRANSLATION IN PROGRESS
Being made from the file's own subtitle. Select it again in a minute.
`;

/** The translation of a file's own subtitle track, made on the first ask. */
router.get('/:token.srt', async (req: Request, res: Response) => {
  try {
    const answer = await ownTranslation(String(req.params.token));
    if (!answer) return void res.status(404).end();
    // No text track to translate: gone, so the entry is hidden.
    if (answer.state === 'none') return void res.status(410).end();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (answer.state === 'running') {
      res.setHeader('Cache-Control', 'no-store');
      return void res.send(IN_PROGRESS);
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(answer.srt);
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'could not answer an own-track translation'
    );
    res.status(503).end();
  }
});

export default router;
