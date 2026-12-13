import {
  brokenSubtitleKey,
  createLogger,
  getDb,
  forgetBrokenSubtitle,
  rememberBrokenSubtitle,
  sql,
} from '@aiostreams/core';

const logger = createLogger('jellyfin');

/** The stored list, read once the database is up. */
export async function loadBrokenSubtitles(): Promise<void> {
  const rows = await getDb().query<{ url_hash: string }>(
    sql`SELECT url_hash FROM broken_subtitles`
  );
  for (const r of rows) rememberBrokenSubtitle(r.url_hash);
  logger.info({ count: rows.length }, 'loaded broken subtitles');
}

/** Hidden from every subtitle list from now on, kept across restarts. */
export async function markSubtitleBroken(
  url: string,
  reason: string
): Promise<void> {
  const key = brokenSubtitleKey(url);
  if (!rememberBrokenSubtitle(key)) return;
  logger.info({ reason }, 'subtitle broken for good: hidden from now on');
  await getDb()
    .exec(
      sql`INSERT INTO broken_subtitles (url_hash, reason, created_ms)
          VALUES (${key}, ${reason.slice(0, 200)}, ${Date.now()})
          ON CONFLICT(url_hash) DO NOTHING`
    )
    .catch((error) => {
      // Hidden until restart; forgotten here so the next failure stores it again.
      forgetBrokenSubtitle(key);
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'could not store a broken subtitle'
      );
    });
}
