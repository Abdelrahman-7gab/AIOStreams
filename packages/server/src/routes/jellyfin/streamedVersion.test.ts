import { describe, expect, it } from 'vitest';
import {
  lastStreamed,
  noteStreamed,
  streamedOf,
  streamIsNewer,
} from './streamedVersion.js';

const sources = [{ msid: 'erai' }, { msid: 'bd' }];

describe('streamedOf', () => {
  it('gives the version last streamed, not the one a request names', () => {
    noteStreamed('u1', 'ep165', 'erai');
    noteStreamed('u1', 'ep165', 'bd');
    expect(streamedOf('u1', 'ep165', sources)?.msid).toBe('bd');
  });

  it('keeps users and items apart, and forgets after 6 hours', () => {
    noteStreamed('u2', 'ep166', 'erai');
    expect(streamedOf('u3', 'ep166', sources)).toBeUndefined();
    expect(streamedOf('u2', 'ep167', sources)).toBeUndefined();
    expect(
      streamedOf('u2', 'ep166', sources, Date.now() + 7 * 3600_000)
    ).toBeUndefined();
  });

  it('gives nothing when that version is no longer listed', () => {
    noteStreamed('u4', 'ep168', 'gone');
    expect(streamedOf('u4', 'ep168', sources)).toBeUndefined();
  });
});

describe('streamIsNewer', () => {
  it('lets a stream since a link to the episode win, not one before it', () => {
    noteStreamed('u5', 'ep169', 'bd');
    const at = lastStreamed('u5', 'ep169', sources)!.at;
    // Stremio opened the episode's link a minute before the app streamed.
    expect(streamIsNewer(at, at - 60_000)).toBe(true);
    // A link opened after the stream: a version switched to there.
    expect(streamIsNewer(at, at + 1000)).toBe(false);
    expect(streamIsNewer(at, undefined)).toBe(true);
    expect(streamIsNewer(undefined, at)).toBe(false);
  });
});
