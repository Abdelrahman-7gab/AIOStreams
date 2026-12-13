import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  forgetPlayed,
  notePlayed,
  playedFor,
  playedForClick,
  playedForTitles,
  playTagFor,
} from './played.js';
import { withPlayTag, parsePlaybackUrl, constants } from '../index.js';

const BD = '[Mo7tas] Black Clover - S01E169 [BD 1080p].mkv';
const WEB = '[AnimeKaizoku] Black Clover - 169 (720p WEB).mkv';
const PLAYBACK = `https://aio.example/api/v1/debrid/playback/auth/fbk/info/tt7441658%3A1%3A169/${encodeURIComponent(BD)}?via=jellyfin`;

describe('played files', () => {
  beforeEach(() => forgetPlayed());

  it('gives the file a profile last opened, not one listed earlier', () => {
    const tag = playTagFor('user1', 'ep169');
    notePlayed(
      { tag, metadataId: 'tt7441658:1:169', clickedFilename: WEB },
      { filename: WEB, at: Date.now() }
    );
    notePlayed(
      { tag, metadataId: 'tt7441658:1:169', clickedFilename: BD },
      { filename: BD, at: Date.now() }
    );
    assert.equal(playedFor(tag)?.filename, BD);
  });

  it('keeps profiles apart', () => {
    notePlayed(
      {
        tag: playTagFor('user1', 'ep169'),
        metadataId: 'tt7441658:1:169',
        clickedFilename: BD,
      },
      { filename: BD, at: Date.now() }
    );
    assert.equal(playedFor(playTagFor('user2', 'ep169')), undefined);
  });

  it('gives what failover served for a clicked file, the link however encoded', () => {
    notePlayed(
      { metadataId: 'tt7441658:1:169', clickedFilename: BD },
      { filename: WEB, url: 'https://aio.example/fallback', at: Date.now() }
    );
    const clicked = parsePlaybackUrl(PLAYBACK)!;
    assert.equal(
      playedForClick(clicked.metadataId, clicked.filename)?.filename,
      WEB
    );
  });

  it('gives the latest file served for an episode, for a link without its tag', () => {
    notePlayed(
      { metadataId: 'hash%3Aold', clickedFilename: WEB },
      { filename: WEB, at: Date.now() - 1000 }
    );
    notePlayed(
      { metadataId: 'hash:ep170', clickedFilename: BD },
      { filename: BD, at: Date.now() }
    );
    assert.equal(playedForTitles(['hash:old', 'hash%3Aep170'])?.filename, BD);
    assert.equal(playedForTitles(['hash:other']), undefined);
  });

  it('forgets after 6 hours', () => {
    const tag = playTagFor('user1', 'ep169');
    notePlayed(
      { tag, metadataId: 'tt7441658:1:169', clickedFilename: BD },
      { filename: BD, at: Date.now() }
    );
    assert.equal(playedFor(tag, Date.now() + 7 * 3600_000), undefined);
  });
});

describe('withPlayTag', () => {
  it('tags this server’s playback links', () => {
    const tagged = new URL(withPlayTag(PLAYBACK, 'user1.ep169'));
    assert.equal(
      tagged.searchParams.get(constants.PLAY_TAG_MARKER),
      'user1.ep169'
    );
    assert.equal(
      tagged.searchParams.get(constants.PLAY_PATH_MARKER),
      'jellyfin'
    );
    assert.equal(parsePlaybackUrl(tagged.toString())?.filename, BD);
  });

  it('leaves other links alone', () => {
    const other = 'https://cdn.example/file.mkv';
    assert.equal(withPlayTag(other, 'user1.ep169'), other);
    assert.equal(withPlayTag(PLAYBACK, undefined), PLAYBACK);
  });
});
