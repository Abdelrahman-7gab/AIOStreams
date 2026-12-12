import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  configTags,
  isValidTag,
  normaliseTag,
  onTagPicker,
  sharesTag,
  tagsAllow,
} from './tags.js';

describe('isValidTag', () => {
  it('takes short lowercase names for an address', () => {
    for (const tag of ['home', 'friends', 'cousins-2', 'a'])
      assert.equal(isValidTag(tag), true, tag);
  });

  it('refuses what would clash with the Jellyfin paths beside it', () => {
    for (const tag of ['web', 'u', 'p', 'socket', 'health', 'users'])
      assert.equal(isValidTag(tag), false, tag);
  });

  it('refuses capitals, spaces, symbols, a leading dash and long names', () => {
    for (const tag of [
      'Home',
      'my friends',
      'home!',
      '-home',
      '',
      'x'.repeat(33),
      // A configuration id is longer than any tag, so it never looks like one.
      '1dbf5839-3d00-4070-a60b-8d21634b68cd',
    ])
      assert.equal(isValidTag(tag), false, tag);
  });
});

describe('normaliseTag', () => {
  it('turns what someone types into a tag', () => {
    assert.equal(normaliseTag('  Best Friends '), 'best-friends');
    assert.equal(normaliseTag('Home!'), 'home');
    assert.equal(normaliseTag('--x'), 'x');
    assert.equal(normaliseTag('!!!'), '');
  });
});

describe('tagsAllow', () => {
  it('lets someone without tags see everyone', () => {
    assert.equal(tagsAllow(undefined, ['friends']), true);
    assert.equal(tagsAllow([], undefined), true);
  });

  it('shows a tagged user only the people sharing a tag', () => {
    assert.equal(tagsAllow(['friends'], ['friends', 'home']), true);
    assert.equal(tagsAllow(['friends'], ['home']), false);
    // An untagged user is outside every group.
    assert.equal(tagsAllow(['friends'], undefined), false);
    assert.equal(tagsAllow(['home', 'friends'], ['friends']), true);
  });
});

describe('configTags', () => {
  it("lists every profile's tags once, the owner's included", () => {
    assert.deepEqual(
      configTags([
        { tags: ['home'] },
        { tags: ['home', 'friends'] },
        {},
        { tags: ['friends'] },
      ]),
      ['home', 'friends']
    );
    assert.deepEqual(configTags(undefined), []);
  });
});

describe('onTagPicker', () => {
  it("lets a tag's address show and sign in only that tag's profiles", () => {
    assert.equal(onTagPicker('friends', { tags: ['home', 'friends'] }), true);
    assert.equal(onTagPicker('friends', { tags: ['home'] }), false);
    assert.equal(onTagPicker('friends', {}), false);
  });

  it('leaves other addresses as they were', () => {
    assert.equal(onTagPicker(undefined, {}), true);
    assert.equal(onTagPicker(undefined, { tags: ['home'] }), true);
  });
});

describe('sharesTag', () => {
  it('holds when two tagged profiles have a tag in common', () => {
    assert.equal(sharesTag(['home'], ['friends', 'home']), true);
  });

  it('fails for different tags and for anyone untagged', () => {
    assert.equal(sharesTag(['home'], ['friends']), false);
    assert.equal(sharesTag([], ['home']), false);
    assert.equal(sharesTag(undefined, ['home']), false);
    assert.equal(sharesTag(['home'], []), false);
    assert.equal(sharesTag(['home'], undefined), false);
    assert.equal(sharesTag(undefined, undefined), false);
  });
});
