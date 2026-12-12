import type { Migration } from './types.js';

/** Subtitles that came back broken for good (a provider's empty archive, a removed file): hidden from every list. */
const ddl = (big: string) => `
      CREATE TABLE IF NOT EXISTS broken_subtitles (
        url_hash TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        created_ms ${big} NOT NULL
      );
`;

export const brokenSubtitles: Migration = {
  id: 60,
  name: 'broken_subtitles',
  up: {
    sqlite: ddl('INTEGER'),
    postgres: ddl('BIGINT'),
  },
};
