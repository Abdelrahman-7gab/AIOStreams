import { describe, expect, it } from 'vitest';
import { noteStreamed, streamedOf } from './streamedVersion.js';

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
