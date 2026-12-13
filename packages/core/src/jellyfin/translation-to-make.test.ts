import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMediaStreams,
  isMadeTranslation,
  translationToMake,
  wantsAddedSubtitle,
} from './media.js';
import type { MediaSourceRecord, SubtitleTrack } from './types.js';

const track = (lang: string, n: number): SubtitleTrack => ({
  id: `${lang}-${n}`,
  url: `https://submaker.example/${lang.startsWith('Make') ? 'translate' : 'subtitle'}/${n}/x.srt`,
  lang,
  source: 'addon',
});
const record = (subtitles: SubtitleTrack[]) =>
  ({ subtitles, parsedFile: undefined }) as unknown as MediaSourceRecord;

describe('translationToMake', () => {
  it('starts the first Arabic translation when there is no Arabic subtitle', () => {
    const subs = [
      track('eng', 1),
      track('Make Arabic', 2),
      track('Make Arabic', 3),
    ];
    assert.equal(translationToMake(record(subs), ['ara', 'eng']), subs[1]);
  });
  it('starts nothing when an Arabic subtitle exists', () => {
    const subs = [track('ara', 1), track('Make Arabic', 2)];
    assert.equal(translationToMake(record(subs), ['ara']), undefined);
  });
  it('starts nothing when a language before Arabic has a subtitle', () => {
    const subs = [track('eng', 1), track('Make Arabic', 2)];
    assert.equal(translationToMake(record(subs), ['eng', 'ara']), undefined);
  });
  it('starts nothing for a user who wants no subtitle language', () => {
    assert.equal(
      translationToMake(record([track('Make Arabic', 1)]), []),
      undefined
    );
  });
  it('skips a wanted language nothing can make', () => {
    const subs = [track('Make Arabic', 1)];
    assert.equal(translationToMake(record(subs), ['fre', 'ara']), subs[0]);
  });
});

describe('isMadeTranslation', () => {
  it("tells SubMaker's Make entries from real subtitles", () => {
    assert.equal(isMadeTranslation({ lang: 'Make Arabic' }), true);
    assert.equal(isMadeTranslation({ lang: 'ara' }), false);
    assert.equal(isMadeTranslation({ lang: 'Arabic' }), false);
  });
});

describe('buildMediaStreams', () => {
  it('lists one machine translation per language, the one started ahead', () => {
    const subs = [
      track('eng', 1),
      track('Make Arabic', 2),
      track('Make Arabic', 3),
      track('Make French', 4),
    ];
    const listed = buildMediaStreams(record(subs), {
      subtitleFormat: () => 'srt',
      subtitleUrl: (i) => `/s/${i}`,
    }).filter((s) => s.Type === 'Subtitle');
    assert.deepEqual(
      listed.map((s) => s.Path),
      ['/s/1000', '/s/1001', '/s/1003']
    );
  });
});

describe('wantsAddedSubtitle', () => {
  const subs = [track('eng', 1), track('ara', 2)];
  it('is true when the player turns on a listed subtitle in a wanted language', () => {
    assert.equal(wantsAddedSubtitle(record(subs), 'Always', ['ara']), true);
    assert.equal(wantsAddedSubtitle(record(subs), 'Smart', ['ar']), true);
  });
  it('is false in Smart mode when the audio is already in a wanted language', () => {
    assert.equal(
      wantsAddedSubtitle(record(subs), 'Smart', ['ara', 'eng'], 'en'),
      false
    );
    assert.equal(
      wantsAddedSubtitle(record(subs), 'Always', ['ara', 'eng'], 'en'),
      true
    );
  });
  it('is false when the mode turns no added subtitle on', () => {
    assert.equal(wantsAddedSubtitle(record(subs), 'Default', ['ara']), false);
    assert.equal(wantsAddedSubtitle(record(subs), 'None', ['ara']), false);
  });
  it('is false when no listed subtitle is in a wanted language', () => {
    assert.equal(wantsAddedSubtitle(record(subs), 'Always', ['fre']), false);
    assert.equal(wantsAddedSubtitle(record(subs), 'Always', []), false);
  });
});
