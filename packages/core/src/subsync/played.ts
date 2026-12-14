/**
 * The file a playback link actually served, after failover: what a player
 * plays is not always the version it was listed, nor the one it names when it
 * asks for subtitles, so subtitles are timed to this.
 *
 * Written the moment a playback link is opened, as the file clicked and still
 * loading, then replaced by the file it served once it has: the latest open
 * wins, so a version switched away from while it loads no longer counts.
 *
 * Kept three ways:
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
  /** While the link is still loading: settles once it has, or has failed. */
  loading?: Promise<void>;
}

/** A link being opened: says what it served once it has loaded. */
export interface Opening {
  /** The entry before this open, under its click. */
  previous?: PlayedFile;
  /** What it served; nothing when it failed (then the clicked file stays). Only the first call counts. */
  done(file?: Omit<PlayedFile, 'at' | 'loading'>): void;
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
  if (map.size >= MAX_ENTRIES) {
    // The oldest tenth goes, never one still loading: its done() must find it.
    let drop = Math.ceil(MAX_ENTRIES / 10);
    for (const [old, entry] of map) {
      if (drop <= 0) break;
      if (entry.loading) continue;
      map.delete(old);
      drop--;
    }
  }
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

interface Where {
  tag?: string;
  metadataId: string;
  clickedFilename: string;
}

function keysOf(where: Where): [Map<string, PlayedFile>, string][] {
  const keys: [Map<string, PlayedFile>, string][] = [
    [byClick, clickKey(where.metadataId, where.clickedFilename)],
    [byTitle, decoded(where.metadataId)],
  ];
  if (where.tag) keys.push([byTag, where.tag]);
  return keys;
}

/**
 * A playback link opened: recorded at once as the clicked file, still loading,
 * so a subtitle asked for meanwhile waits for it rather than guessing.
 */
export function noteOpening(where: Where, now = Date.now()): Opening {
  const keys = keysOf(where);
  const previous = byClick.get(keys[0][1]);
  let settle!: () => void;
  const entry: PlayedFile = {
    filename: decoded(where.clickedFilename),
    at: now,
    loading: new Promise<void>((r) => (settle = r)),
  };
  for (const [map, key] of keys) put(map, key, entry);
  let finished = false;
  return {
    previous,
    done(file) {
      if (finished) return;
      finished = true;
      const served: PlayedFile = file
        ? { ...file, at: entry.at }
        : { filename: entry.filename, at: entry.at };
      // Only where no later open has replaced it.
      for (const [map, key] of keys)
        if (map.get(key) === entry) map.set(key, served);
      settle();
    },
  };
}

/**
 * Waits, up to the deadline, for a link still loading to say what it served.
 * Returns the entry as it then stands under the same lookup.
 */
export async function settled(
  file: PlayedFile,
  untilMs: number,
  again: () => PlayedFile | undefined
): Promise<PlayedFile> {
  if (!file.loading) return file;
  const left = untilMs - Date.now();
  if (left > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      file.loading,
      new Promise<void>((r) => {
        timer = setTimeout(r, left);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }
  return again() ?? file;
}

export function notePlayed(where: Where, file: PlayedFile) {
  for (const [map, key] of keysOf(where)) put(map, key, file);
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
 * query strings). Any profile's play counts, the latest winning. The tag is
 * a hash of the profile and item, so the account can't be told from it: two
 * profiles on different versions of one title can get the other's file for a
 * link without its tag. Callers use this only when no tagged play exists.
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
