import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decoded, readChapters } from './file.js';

describe('decoded', () => {
  it('inflates compressed private data of ordinary size', async () => {
    const out = await decoded(
      deflateSync(Buffer.from('[Script Info]\nTitle: x')),
      { algo: 0, scope: 2 },
      2
    );
    assert.equal(Buffer.from(out).toString(), '[Script Info]\nTitle: x');
  });

  it('rejects a zip bomb instead of inflating it', async () => {
    // 64 MB of zeros compresses to about 64 KB.
    const bomb = deflateSync(Buffer.alloc(64 << 20));
    assert.ok(bomb.length < 1 << 20);
    await assert.rejects(decoded(bomb, { algo: 0, scope: 2 }, 2));
  });
});

/** An EBML element: its id's bytes, an 8-byte size, then its data. */
function el(id: number, data: Uint8Array | number[]): Uint8Array {
  const idBytes: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) idBytes.unshift(v & 0xff);
  const body = Uint8Array.from(data);
  const size = [0x01, 0, 0, 0, 0, 0, 0, 0];
  let n = body.length;
  for (let i = 7; i > 0; i--, n = Math.floor(n / 256)) size[i] = n & 0xff;
  return Uint8Array.from([...idBytes, ...size, ...body]);
}
const uintBytes = (v: number) => {
  const out: number[] = [];
  for (let x = v; x > 0; x = Math.floor(x / 256)) out.unshift(x % 256);
  return out.length ? out : [0];
};
const atom = (ms: number, extra: Uint8Array[] = []) =>
  el(0xb6, [...el(0x91, uintBytes(ms * 1e6)), ...extra.flatMap((e) => [...e])]);
const edition = (atoms: Uint8Array[], ordered = false) =>
  el(0x45b9, [
    ...(ordered ? el(0x45dd, [1]) : []),
    ...atoms.flatMap((a) => [...a]),
  ]);

describe('readChapters', () => {
  it('reads where chapters start, past the first, in order', () => {
    const bytes = edition([atom(0), atom(605_000), atom(312_500)]);
    assert.deepEqual(readChapters(bytes), [312_500, 605_000]);
  });

  it('leaves out hidden and disabled chapters', () => {
    const bytes = edition([
      atom(100_000, [el(0x98, [1])]),
      atom(200_000, [el(0x4598, [0])]),
      atom(300_000),
    ]);
    assert.deepEqual(readChapters(bytes), [300_000]);
  });

  it("skips an ordered edition, whose times are other files'", () => {
    const bytes = Uint8Array.from([
      ...edition([atom(50_000)], true),
      ...edition([atom(70_000)]),
    ]);
    assert.deepEqual(readChapters(bytes), [70_000]);
  });
});

describe('readChapters with several editions', () => {
  it('reads the edition flagged default, as players show it', () => {
    const bytes = Uint8Array.from([
      ...edition([atom(10_000)]),
      ...el(0x45b9, [...el(0x45db, [1]), ...atom(20_000)]),
    ]);
    assert.deepEqual(readChapters(bytes), [20_000]);
  });
});
