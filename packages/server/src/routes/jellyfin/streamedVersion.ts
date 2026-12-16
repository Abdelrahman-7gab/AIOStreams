/**
 * The version each user last streamed of each item: some clients ask for
 * subtitles under another version than the one they play (the Origin app
 * names the last one it listed), so subtitles are timed to this one.
 * Per profile (Jellyfin user) and item, in memory.
 * ponytail: one profile on two devices playing different versions of one
 * item at once gets the later one's.
 */
const streamed = new Map<string, { msid: string; at: number }>();
const STREAMED_MS = 6 * 3600_000;

const MAX_STREAMED = 5000;

/** Clients name an item with or without dashes, in any case. */
const keyOf = (userId: string, itemId: string) =>
  `${userId}|${itemId.replace(/-/g, '').toLowerCase()}`;

export function noteStreamed(userId: string, itemId: string, msid: string) {
  const key = keyOf(userId, itemId);
  // Re-inserted, so the oldest entries are the first to go.
  streamed.delete(key);
  while (streamed.size >= MAX_STREAMED)
    streamed.delete(streamed.keys().next().value!);
  streamed.set(key, { msid, at: Date.now() });
}

/** Of `sources`, the one this user last streamed of this item, if recent, and when. */
export function lastStreamed<T extends { msid: string }>(
  userId: string,
  itemId: string,
  sources: T[],
  now = Date.now()
): { source: T; at: number } | undefined {
  const seen = streamed.get(keyOf(userId, itemId));
  if (!seen || now - seen.at > STREAMED_MS) return undefined;
  const source = sources.find((s) => s.msid === seen.msid);
  return source && { source, at: seen.at };
}

/** Of `sources`, the one this user last streamed of this item, if recent. */
export const streamedOf = <T extends { msid: string }>(
  userId: string,
  itemId: string,
  sources: T[],
  now = Date.now()
): T | undefined => lastStreamed(userId, itemId, sources, now)?.source;

/**
 * Whether this user's own stream outweighs a link to the episode: a link any
 * client opened (Stremio on another device, say) before this user started
 * streaming says nothing of what this one plays.
 */
export const streamIsNewer = (streamedAt?: number, linkAt?: number) =>
  streamedAt !== undefined && (linkAt === undefined || streamedAt > linkAt);
