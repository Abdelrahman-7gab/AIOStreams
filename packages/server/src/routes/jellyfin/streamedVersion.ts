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

export function noteStreamed(userId: string, itemId: string, msid: string) {
  if (streamed.size > 5000) streamed.clear();
  streamed.set(`${userId}|${itemId}`, { msid, at: Date.now() });
}

/** Of `sources`, the one this user last streamed of this item, if recent. */
export function streamedOf<T extends { msid: string }>(
  userId: string,
  itemId: string,
  sources: T[],
  now = Date.now()
): T | undefined {
  const seen = streamed.get(`${userId}|${itemId}`);
  if (!seen || now - seen.at > STREAMED_MS) return undefined;
  return sources.find((s) => s.msid === seen.msid);
}
