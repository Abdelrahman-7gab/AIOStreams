/**
 * Tags group a configuration's Jellyfin users: `/jellyfin/<tag>` opens a
 * picker of just that tag's users, and a signed-in user with tags sees only
 * the users who share one of them. A user without tags sees everyone.
 */

/** Lowercase, so it reads well in an address and never collides with an API path. */
export const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Names `/jellyfin/<tag>` can't take: the mounts beside it and paths clients
 * request in lowercase. API paths are PascalCase, so the pattern keeps them out.
 */
export const RESERVED_TAGS: ReadonlySet<string> = new Set([
  'u',
  'p',
  'web',
  'socket',
  'health',
  'emby',
  'mediabrowser',
  'api',
  'aiostreams',
  'system',
  'users',
  'items',
  'sessions',
  'videos',
  'audio',
  'shows',
  'movies',
  'library',
  'branding',
  'quickconnect',
  'playback',
  'livetv',
  'syncplay',
  'startup',
  'plugins',
  'devices',
  'search',
  'images',
  'playlists',
  'collections',
  'auth',
]);

/** Whether `value` can be a tag. */
export function isValidTag(value: string): boolean {
  return TAG_PATTERN.test(value) && !RESERVED_TAGS.has(value);
}

/** A tag as typed: trimmed, lowercased, spaces to dashes. Empty when nothing usable is left. */
export function normaliseTag(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^-+/, '')
    .slice(0, 32);
}

interface Tagged {
  tags?: readonly string[];
}

/** Every tag the configuration's profiles carry, each once, in first-seen order. */
export function configTags(profiles: readonly Tagged[] | undefined): string[] {
  const seen = new Set<string>();
  for (const profile of profiles ?? [])
    for (const tag of profile.tags ?? []) seen.add(tag);
  return [...seen];
}

/** Whether a signed-in profile with `callerTags` may see a profile with `profileTags`. */
export function tagsAllow(
  callerTags: readonly string[] | undefined,
  profileTags: readonly string[] | undefined
): boolean {
  if (!callerTags?.length) return true;
  return !!profileTags?.some((tag) => callerTags.includes(tag));
}

/**
 * Whether two profiles share a tag. Untagged profiles share nothing, so a
 * user without tags never switches into a group without the password.
 */
export function sharesTag(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  return !!a?.length && !!b?.some((tag) => a.includes(tag));
}

/** Whether a picker address shows and signs in `profile`: a tag's address only that tag's profiles. */
export function onTagPicker(tag: string | undefined, profile: Tagged): boolean {
  return !tag || !!profile.tags?.includes(tag);
}
