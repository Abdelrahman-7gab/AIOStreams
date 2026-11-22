import {
  AUDIO_TYPES,
  config as appConfig,
  isOwner,
  JellyfinRepository,
  profileUserId,
  profilesOf,
  SUBTITLE_MODES,
  SUBTITLE_TYPES,
  type WatchScope,
  withDefaultAudioLanguages,
  withoutDefaultAudioLanguages,
} from '@aiostreams/core';
import { watchScopeOf, type JellyfinRequestContext } from './context.js';

/** The partition of everyone's defaults, which no profile id can take. */
const EVERYONE = '*';

const everyoneScope = (uuid: string): WatchScope => ({
  uuid,
  profile: EVERYONE,
});

export const everyoneUserId = (uuid: string) => profileUserId(uuid, EVERYONE);

/**
 * Whose preferences a request names, or null when the caller may not change
 * them. The owner may name any profile and everyone; anyone may read
 * everyone's, and any other id is the caller's own.
 */
export function prefsScope(
  ctx: JellyfinRequestContext,
  userId: string | undefined,
  write: boolean
): WatchScope | null {
  const wanted = userId?.replace(/-/g, '').toLowerCase();
  if (!wanted || wanted === ctx.userId) return ctx.watch;
  if (wanted === everyoneUserId(ctx.uuid)) {
    return write && !isOwner(ctx.profile) ? null : everyoneScope(ctx.uuid);
  }
  if (!isOwner(ctx.profile)) return ctx.watch;
  const profile = profilesOf(ctx.userData).find(
    (p) => profileUserId(ctx.uuid, p.id) === wanted
  );
  return profile ? watchScopeOf(ctx.uuid, profile) : ctx.watch;
}

export function userConfiguration() {
  return {
    AudioLanguagePreference: '',
    AudioLanguages: [] as string[],
    PlayDefaultAudioTrack: true,
    AudioTypes: [...AUDIO_TYPES] as string[],
    SubtitleLanguagePreference: '',
    SubtitleLanguages: [] as string[],
    SubtitleTypes: [...SUBTITLE_TYPES] as string[],
    ListPreferredSubtitlesOnly: true,
    DisplayMissingEpisodes: true,
    GroupedFolders: [],
    SubtitleMode: 'Default',
    DisplayCollectionsView: false,
    EnableLocalPassword: false,
    OrderedViews: [],
    LatestItemsExcludes: [],
    MyMediaExcludes: [],
    HidePlayedInLatest: true,
    RememberAudioSelections: true,
    RememberSubtitleSelections: true,
    EnableNextEpisodeAutoPlay: true,
    CastReceiverId: '',
  };
}

const isLanguage = (v: unknown) => typeof v === 'string' && v.length <= 16;
const isRanking = (all: readonly string[]) => (v: unknown) =>
  Array.isArray(v) &&
  v.length <= all.length &&
  new Set(v).size === v.length &&
  v.every((t) => all.includes(t));
const isLanguageList = (v: unknown) =>
  Array.isArray(v) && v.length <= 10 && v.every((l) => isLanguage(l) && l);

/** The playback preferences a user can set and this server keeps. */
const USER_PREFERENCES: Record<string, (value: unknown) => boolean> = {
  AudioLanguagePreference: isLanguage,
  AudioLanguages: isLanguageList,
  SubtitleLanguagePreference: isLanguage,
  SubtitleLanguages: isLanguageList,
  SubtitleMode: (v) => SUBTITLE_MODES.some((mode) => mode === v),
  SubtitleTypes: isRanking(SUBTITLE_TYPES),
  AudioTypes: isRanking(AUDIO_TYPES),
  ListPreferredSubtitlesOnly: (v) => typeof v === 'boolean',
  PlayDefaultAudioTrack: (v) => typeof v === 'boolean',
  RememberAudioSelections: (v) => typeof v === 'boolean',
  RememberSubtitleSelections: (v) => typeof v === 'boolean',
  EnableNextEpisodeAutoPlay: (v) => typeof v === 'boolean',
};

function userPreferences(body: unknown): Record<string, unknown> {
  const source = body && typeof body === 'object' ? body : {};
  return Object.fromEntries(
    Object.entries(source).filter(([key, value]) =>
      USER_PREFERENCES[key]?.(value)
    )
  );
}

async function layers(scope: WatchScope) {
  const [everyone, own] = await Promise.all([
    scope.profile === EVERYONE
      ? null
      : JellyfinRepository.getUserConfiguration(everyoneScope(scope.uuid)),
    JellyfinRepository.getUserConfiguration(scope),
  ]);
  return { everyone: userPreferences(everyone), own: userPreferences(own) };
}

/** The preferences a scope has set or inherits, without the defaults. */
export async function storedPreferences(
  scope: WatchScope
): Promise<Record<string, unknown>> {
  const { everyone, own } = await layers(scope);
  return withDefaultAudioLanguages(
    { ...everyone, ...own },
    appConfig.jellyfin.defaultAudioLanguages,
    appConfig.jellyfin.playDefaultAudioTrack
  );
}

export async function storedUserConfiguration(scope: WatchScope) {
  return { ...userConfiguration(), ...(await storedPreferences(scope)) };
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Keeps what differs from what the scope inherits, so a changed default still reaches it. */
export async function saveUserConfiguration(
  scope: WatchScope,
  body: unknown
): Promise<void> {
  const { everyone, own } = await layers(scope);
  const inherited: Record<string, unknown> = {
    ...userConfiguration(),
    ...everyone,
  };
  // Merges what the app sent over what the profile has, keeps each single
  // language first in its list, and leaves out what the app only read back
  // from the server's default audio, so it keeps following that default.
  const next = withoutDefaultAudioLanguages(
    userPreferences(body),
    appConfig.jellyfin.defaultAudioLanguages,
    appConfig.jellyfin.playDefaultAudioTrack,
    { ...everyone, ...own }
  );
  await JellyfinRepository.setUserConfiguration(
    scope,
    Object.fromEntries(
      Object.entries(userPreferences(next)).filter(
        ([key, value]) => !same(value, inherited[key])
      )
    )
  );
}
