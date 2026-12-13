/**
 * The file a playback link actually served, after failover: what a player
 * plays is not always the version it was listed, nor the one it names when it
 * asks for subtitles, so subtitles are timed to this.
 *
 * Kept two ways, both written when a playback link is opened:
 * - by tag: a Jellyfin profile and item, carried on the links that profile is
 *   given, so one profile's play never times another's subtitles;
 * - by click: the title and the file a Stremio player clicked, which is what
 *   its subtitle links name;
 * - by title alone, for a Jellyfin link without its tag.
 * In memory: a restart forgets them, and subtitles are then timed to the
 * version asked for, as before.
 */
export interface PlayedFile {
  /** A link that reads the served file again; absent when that is the clicked one. */
  url?: string;
  filename?: string;
  /** When the link was opened. */
  at: number;
}

const PLAYED_MS = 6 * 3600_000;
const MAX_ENTRIES = 5000;

const byTag = new Map<string, PlayedFile>();
const byClick = new Map<string, PlayedFile>();
const byTitle = new Map<string, PlayedFile>();

/** Decoded, as a link's own segments may be and a route's params are. */
function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const clickKey = (metadataId: string, filename: string) =>
  `${decoded(metadataId)}|${decoded(filename)}`;

function put(map: Map<string, PlayedFile>, key: string, file: PlayedFile) {
  if (map.size >= MAX_ENTRIES) map.clear();
  // Re-inserted, so the map stays in the order things were played.
  map.delete(key);
  map.set(key, file);
}

function fresh(file: PlayedFile | undefined, now: number) {
  return file && now - file.at <= PLAYED_MS ? file : undefined;
}

/** Jellyfin's tag for a profile's item: both are ids this server minted. */
export function playTagFor(userId: string, itemId: string): string {
  return `${userId}.${itemId}`;
}

export function notePlayed(
  where: { tag?: string; metadataId: string; clickedFilename: string },
  file: PlayedFile
) {
  if (where.tag) put(byTag, where.tag, file);
  put(byClick, clickKey(where.metadataId, where.clickedFilename), file);
  put(byTitle, decoded(where.metadataId), file);
}

/** What the last link opened under this tag served, if recent. */
export function playedFor(
  tag: string,
  now = Date.now()
): PlayedFile | undefined {
  return fresh(byTag.get(tag), now);
}

/** What the last open of this clicked file served, if recent. */
export function playedForClick(
  metadataId: string,
  clickedFilename: string,
  now = Date.now()
): PlayedFile | undefined {
  return fresh(byClick.get(clickKey(metadataId, clickedFilename)), now);
}

/**
 * What the last link opened for any of these titles served, if recent: for a
 * link that carries no tag (listed before tags existed, or a player that drops
 * query strings). Any profile's play counts, the latest winning.
 */
export function playedForTitles(
  metadataIds: Iterable<string>,
  now = Date.now()
): PlayedFile | undefined {
  let latest: PlayedFile | undefined;
  for (const id of new Set(metadataIds)) {
    const file = fresh(byTitle.get(decoded(id)), now);
    if (file && (!latest || file.at > latest.at)) latest = file;
  }
  return latest;
}

/** For tests. */
export function forgetPlayed() {
  byTag.clear();
  byClick.clear();
  byTitle.clear();
}
