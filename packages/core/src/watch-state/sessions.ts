import { createHash } from 'node:crypto';
import { config as appConfig } from '../config/index.js';
import { createLogger } from '../logging/logger.js';
import {
  WatchSessionRepository,
  type PlayingTracks,
  type WatchSessionRow,
} from '../db/repositories/watch-sessions.js';
import { PlaybackHandoffRepository } from '../db/repositories/playback-handoff.js';
import { dispatchPlayback } from './handoff/dispatch.js';
import type { ResolvedPlaybackSink } from './handoff/resolve.js';
import type { PlaybackEventKind } from './handoff/capability.js';
import { getWatchStateProvider } from './index.js';
import { playedThrough } from './local-provider.js';
import { scopeOf, type ContentRef, type WatchScope } from './types.js';
import { watchIdentityFor } from './canonical.js';
import { Cache } from '../utils/cache.js';

const logger = createLogger('watch-sessions');

const SWEEP_BATCH = 200;
/** Long enough to absorb a stop that arrives after the sweep closed the row. */
const CLOSED_RETENTION_MS = 6 * 3600_000;

/**
 * The version each device last reported playing for a video, kept on disk for
 * good: sessions are deleted hours after they close, and a subtitle request
 * that can't say what plays (the TV app) is timed to this.
 */
const deviceVersions = () =>
  Cache.getInstance<string, { mediaSourceId: string; at: number }>(
    'device-version',
    undefined,
    'sql'
  );
const FOREVER_S = 10 * 365 * 24 * 3600;
const deviceVersionKey = (
  scope: WatchScope,
  deviceId: string,
  videoId: string
) => `${scope.uuid}|${scope.profile}|${deviceId}|${videoId}`;

/** What was last written per device and video, so check-ins don't write each time. */
const lastWritten = new Map<string, { mediaSourceId: string; at: number }>();
const MAX_WRITTEN = 2000;
const REWRITE_MS = 3600_000;

function rememberDeviceVersion(
  scope: WatchScope,
  deviceId: string | null | undefined,
  videoId: string | null | undefined,
  mediaSourceId: string | null | undefined,
  at: number
): void {
  if (!deviceId || !videoId || !mediaSourceId) return;
  const key = deviceVersionKey(scope, deviceId, videoId);
  // Only when the version changes, else at most once an hour.
  const done = lastWritten.get(key);
  if (done && done.mediaSourceId === mediaSourceId && at - done.at < REWRITE_MS)
    return;
  lastWritten.delete(key);
  lastWritten.set(key, { mediaSourceId, at });
  if (lastWritten.size > MAX_WRITTEN)
    lastWritten.delete(lastWritten.keys().next().value!);
  void deviceVersions()
    .set(key, { mediaSourceId, at }, FOREVER_S)
    .catch(() => undefined);
}

/** The version `deviceId` last reported for `videoId`: its open session's, else the one kept on disk. */
export async function lastVersionOnDevice(
  scope: WatchScope,
  deviceId: string,
  videoId: string
): Promise<{ mediaSourceId: string; at: number } | null> {
  const live = await WatchSessionRepository.lastSourceOnDevice(
    scope,
    deviceId,
    videoId,
    0
  ).catch(() => null);
  const kept = await deviceVersions()
    .get(deviceVersionKey(scope, deviceId, videoId))
    .catch(() => undefined);
  if (live && (!kept || live.at >= kept.at)) return live;
  return kept ?? null;
}

/** Hashed because both parts come from request headers. */
export function sessionKeyFor(client: {
  name?: string;
  deviceId?: string;
}): string {
  return createHash('sha1')
    .update(`${client.name ?? ''}|${client.deviceId ?? ''}`)
    .digest('hex')
    .slice(0, 24);
}

export interface SessionContext {
  scope: WatchScope;
  sessionKey: string;
  /** The signed-in profile, empty for the owner. */
  user?: string;
  client?: {
    name?: string;
    device?: string;
    deviceId?: string;
    version?: string;
  };
  playSessionId?: string;
}

export async function openWatchSession(
  ctx: SessionContext,
  ref: ContentRef,
  opts: {
    positionMs?: number;
    durationMs?: number;
    paused?: boolean;
    live?: boolean;
  } & PlayingTracks = {}
): Promise<WatchSessionRow | null> {
  const identity = await watchIdentityFor(ref);
  rememberDeviceVersion(
    ctx.scope,
    ctx.client?.deviceId,
    identity.videoId,
    opts.mediaSourceId,
    Date.now()
  );
  return WatchSessionRepository.open(ctx.scope, ctx.sessionKey, {
    mediaSourceId: opts.mediaSourceId,
    audioStreamIndex: opts.audioStreamIndex,
    subtitleStreamIndex: opts.subtitleStreamIndex,
    userProfile: ctx.user ?? null,
    itemKey: identity.itemKey,
    kind: identity.kind,
    mediaType: identity.mediaType,
    baseId: identity.baseId,
    season: identity.season,
    episode: identity.episode,
    videoId: identity.videoId,
    playSessionId: ctx.playSessionId ?? null,
    deviceId: ctx.client?.deviceId ?? null,
    client: ctx.client?.name ?? null,
    deviceName: ctx.client?.device ?? null,
    appVersion: ctx.client?.version ?? null,
    positionMs: opts.positionMs ?? 0,
    durationMs: opts.durationMs ?? 0,
    paused: opts.paused ?? false,
    live: opts.live ?? false,
  });
}

/** The returned transition is set only on a pause edge, not on every tick. */
export async function checkInWatchSession(
  ctx: SessionContext,
  patch: {
    positionMs?: number;
    durationMs?: number;
    paused?: boolean;
  } & PlayingTracks
): Promise<{
  transition: 'pause' | 'start' | null;
  row: WatchSessionRow | null;
}> {
  const existing = await WatchSessionRepository.get(ctx.scope, ctx.sessionKey);
  const at = Date.now();
  await WatchSessionRepository.checkIn(ctx.scope, ctx.sessionKey, at, patch);
  if (existing && existing.endedAt == null)
    rememberDeviceVersion(
      ctx.scope,
      existing.deviceId,
      existing.videoId,
      patch.mediaSourceId ?? existing.mediaSourceId,
      at
    );

  if (!existing || existing.endedAt != null || patch.paused == null) {
    return { transition: null, row: existing };
  }
  if (existing.paused === patch.paused)
    return { transition: null, row: existing };
  return { transition: patch.paused ? 'pause' : 'start', row: existing };
}

export async function closeWatchSession(
  ctx: SessionContext
): Promise<WatchSessionRow | null> {
  return WatchSessionRepository.close(ctx.scope, ctx.sessionKey, Date.now());
}

/** Rebuilds the routing a stop needs from the sink row, with no config in hand. */
function sinkFromRow(row: {
  addonInstanceId: string;
  addonName: string | null;
  baseUrl: string;
  query: string;
  events: string[];
  types: string[];
  idPrefixes: string[] | null;
  pullUrl: string | null;
}): ResolvedPlaybackSink {
  return {
    instanceId: row.addonInstanceId,
    name: row.addonName ?? row.addonInstanceId,
    baseUrl: row.baseUrl,
    query: row.query,
    events: row.events as PlaybackEventKind[],
    pullable: !!row.pullUrl,
    types: row.types,
    idPrefixes: row.idPrefixes ?? undefined,
  };
}

/**
 * Closes playbacks nothing has reported on for a while, at the last position the
 * client sent. A client that dies never sends a stop, so without this the title
 * never leaves Continue Watching and never scrobbles. Pausing is safe: clients
 * keep reporting progress while paused.
 */
export async function sweepIdleWatchSessions(): Promise<{
  closed: number;
  reported: number;
}> {
  const idleMs = appConfig.watchState.sessionIdleTimeout * 1000;
  const rows = await WatchSessionRepository.listIdle(
    Date.now() - idleMs,
    SWEEP_BATCH
  );
  let closed = 0;
  let reported = 0;

  for (const session of rows) {
    const at = Date.now();
    const scope = scopeOf(session);
    try {
      if (session.live) {
        // A channel's stop keeps no history, so neither does its going quiet.
        await WatchSessionRepository.close(scope, session.sessionKey, at);
        closed++;
        continue;
      }
      const ref: ContentRef = {
        kind: session.kind,
        type: session.mediaType,
        baseId: session.baseId,
        season: session.season,
        episode: session.episode,
        videoId: session.videoId,
      };
      const row = await getWatchStateProvider().record(scope, {
        type: 'stop',
        identity: await watchIdentityFor(ref),
        positionMs: session.positionMs,
        durationMs: session.durationMs || undefined,
      });
      await WatchSessionRepository.close(scope, session.sessionKey, at);
      closed++;

      if (!appConfig.watchState.reportEnabled) continue;
      const sinks = await PlaybackHandoffRepository.listSinks(scope);
      if (!sinks.length) continue;
      await dispatchPlayback(scope, sinks.map(sinkFromRow), {
        kind: 'stop',
        type: session.mediaType,
        videoId: session.videoId || session.baseId,
        baseId: session.baseId,
        itemKey: session.itemKey,
        season: session.season,
        episode: session.episode,
        at,
        positionMs: session.positionMs,
        durationMs: session.durationMs || undefined,
        played: playedThrough(
          session.positionMs,
          session.durationMs || row?.durationMs
        ),
        sessionStartedAt: session.startedAt,
      });
      reported++;
    } catch (error) {
      logger.warn(
        {
          uuid: session.uuid,
          profile: session.profile,
          itemKey: session.itemKey,
          err: error instanceof Error ? error.message : String(error),
        },
        'failed to close an idle playback'
      );
    }
  }

  await WatchSessionRepository.pruneClosed(Date.now() - CLOSED_RETENTION_MS);

  if (closed)
    logger.info(
      { closed, reported },
      'closed playbacks that stopped reporting'
    );
  return { closed, reported };
}
