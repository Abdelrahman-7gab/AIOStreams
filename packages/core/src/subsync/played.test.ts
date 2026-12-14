import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  forgetPlayed,
  notePlayed,
  noteOpening,
  settled,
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

  it('records a link at once, still loading, then what it served', async () => {
    const tag = playTagFor('user1', 'ep169');
    const where = { tag, metadataId: 'tt7441658:1:169', clickedFilename: BD };
    const opening = noteOpening(where);
    const loading = playedFor(tag)!;
    assert.equal(loading.filename, BD);
    assert.ok(loading.loading);
    setTimeout(() => opening.done({ filename: WEB, url: 'u' }), 20);
    const after = await settled(loading, Date.now() + 2000, () =>
      playedFor(tag)
    );
    assert.equal(after.filename, WEB);
    assert.equal(after.loading, undefined);
  });

  it('lets a later open win over one still loading', async () => {
    const tag = playTagFor('user1', 'ep169');
    const stuck = noteOpening({
      tag,
      metadataId: 'tt7441658:1:169',
      clickedFilename: BD,
    });
    const switched = noteOpening({
      tag,
      metadataId: 'tt7441658:1:169',
      clickedFilename: WEB,
    });
    switched.done({ filename: WEB });
    // The first one loading late changes nothing.
    stuck.done({ filename: BD });
    assert.equal(playedFor(tag)?.filename, WEB);
  });

  it('gives the clicked file when a link is still loading at the deadline', async () => {
    const tag = playTagFor('user1', 'ep169');
    noteOpening({ tag, metadataId: 'tt7441658:1:169', clickedFilename: BD });
    const now = await settled(playedFor(tag)!, Date.now() + 50, () =>
      playedFor(tag)
    );
    assert.equal(now.filename, BD);
    assert.ok(now.loading);
  });

  it('keeps the clicked file, no longer loading, when a link fails', () => {
    const tag = playTagFor('user1', 'ep169');
    const opening = noteOpening({
      tag,
      metadataId: 'tt7441658:1:169',
      clickedFilename: BD,
    });
    opening.done();
    opening.done({ filename: WEB });
    assert.equal(playedFor(tag)?.filename, BD);
    assert.equal(playedFor(tag)?.loading, undefined);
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

describe('played file limits', () => {
  beforeEach(() => forgetPlayed());

  it('keeps a file still loading when the map is full', async () => {
    const where = (n: number) => ({
      metadataId: `tt${n}`,
      clickedFilename: 'a.mkv',
    });
    const first = noteOpening(where(0));
    for (let i = 1; i < 5200; i++) notePlayed(where(i), { at: Date.now() });
    first.done({ filename: 'served.mkv' });
    const got = playedForClick('tt0', 'a.mkv');
    assert.equal(got?.filename, 'served.mkv');
    // Newer entries survive; the oldest finished ones went.
    assert.ok(playedForClick('tt5199', 'a.mkv'));
    assert.equal(playedForClick('tt1', 'a.mkv'), undefined);
  });
});
