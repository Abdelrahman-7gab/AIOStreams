import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ByteReader } from './byte-reader.js';
import { movieHash, readMovieHash } from './movie-hash.js';
import { fileVideoHash } from './service.js';

// Expected values worked out separately (Python struct, '<Q' sums).
const SIZE = 200_000;
const bytes = Uint8Array.from({ length: SIZE }, (_, i) => (i * 31 + 7) & 0xff);
const reader = (file: Uint8Array): ByteReader => ({
  read: async (start, length) => file.slice(start, start + length),
});

describe('movieHash', () => {
  it('matches the OpenSubtitles fingerprint', () => {
    assert.equal(
      movieHash(SIZE, bytes.subarray(0, 65536), bytes.subarray(SIZE - 65536)),
      '5f9fe02060a3cd40'
    );
  });

  it('wraps at 64 bits', () => {
    const ones = new Uint8Array(SIZE).fill(0xff);
    assert.equal(
      movieHash(SIZE, ones.subarray(0, 65536), ones.subarray(SIZE - 65536)),
      '000000000002cd40'
    );
  });

  it('reads both ends through a byte reader', async () => {
    assert.equal(await readMovieHash(reader(bytes), SIZE), '5f9fe02060a3cd40');
    assert.equal(await readMovieHash(reader(bytes.slice(0, 1000)), 1000), null);
  });
});

describe('fileVideoHash', () => {
  it('is left out when the file can’t be read', async () => {
    const file = {
      url: 'https://x/broken.mkv',
      filename: 'broken.mkv',
      size: SIZE,
    };
    assert.equal(
      await fileVideoHash(file, async () => {
        throw new Error('the file answered 403 to a range read');
      }),
      undefined
    );
    assert.equal(
      await fileVideoHash({ ...file, size: undefined }, async () => 'never'),
      undefined
    );
  });

  it('doesn’t read a file again soon after its ends couldn’t be read', async () => {
    const file = {
      url: 'https://x/slow.mkv',
      filename: 'slow.mkv',
      size: SIZE,
    };
    let reads = 0;
    const fail = async () => {
      reads++;
      return null;
    };
    assert.equal(await fileVideoHash(file, fail), undefined);
    assert.equal(await fileVideoHash(file, fail), undefined);
    assert.equal(reads, 1);
  });
});
