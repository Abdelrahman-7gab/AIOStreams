import {
  BROKEN_TTL_MS,
  brokenSubtitleKey,
  createLogger,
  forgetBrokenSubtitle,
  getDb,
  rememberBrokenSubtitle,
  sql,
} from '@aiostreams/core';

const logger = createLogger('jellyfin');

/** The stored list, read once the database is up; marks past their time are dropped. */
export async function loadBrokenSubtitles(): Promise<void> {
  const cutoff = Date.now() - BROKEN_TTL_MS;
  await getDb().exec(
    sql`DELETE FROM broken_subtitles WHERE created_ms < ${cutoff}`
  );
  const rows = await getDb().query<{ url_hash: string; created_ms: number }>(
    sql`SELECT url_hash, created_ms FROM broken_subtitles`
  );
  for (const r of rows)
    rememberBrokenSubtitle(r.url_hash, Number(r.created_ms));
  logger.info({ count: rows.length }, 'loaded broken subtitles');
}

/** Hidden from every subtitle list for a while (BROKEN_TTL_MS), kept across restarts. */
export async function markSubtitleBroken(
  url: string,
  reason: string
): Promise<void> {
  const key = brokenSubtitleKey(url);
  if (!rememberBrokenSubtitle(key)) return;
  logger.info({ reason }, 'subtitle broken: hidden for a while');
  await getDb()
    .exec(
      sql`INSERT INTO broken_subtitles (url_hash, reason, created_ms)
          VALUES (${key}, ${reason.slice(0, 200)}, ${Date.now()})
          ON CONFLICT(url_hash) DO UPDATE SET
            reason = excluded.reason, created_ms = excluded.created_ms`
    )
    .catch((error) => {
      // Not stored: forgotten, so the next failure stores it again.
      forgetBrokenSubtitle(key);
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'could not store a broken subtitle'
      );
    });
}
