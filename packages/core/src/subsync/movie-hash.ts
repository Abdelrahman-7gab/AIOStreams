import { readAll, type ByteReader } from './byte-reader.js';

/** The part read at each end of the file. */
export const HASH_CHUNK = 64 * 1024;
const MASK = (1n << 64n) - 1n;

const sum64 = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0n;
  for (let i = 0; i + 8 <= bytes.length; i += 8)
    sum = (sum + view.getBigUint64(i, true)) & MASK;
  return sum;
};

/**
 * OpenSubtitles' file fingerprint: the size plus the first and last 64 KiB
 * summed as little-endian 64-bit numbers, wrapping, as 16 hex digits.
 */
export function movieHash(
  size: number,
  head: Uint8Array,
  tail: Uint8Array
): string {
  const sum = (BigInt(size) + sum64(head) + sum64(tail)) & MASK;
  return sum.toString(16).padStart(16, '0');
}

/** The fingerprint of a `size`-byte file read through `reader`; null when it can't be read whole. */
export async function readMovieHash(
  reader: ByteReader,
  size: number
): Promise<string | null> {
  if (size < HASH_CHUNK) return null;
  const [head, tail] = await Promise.all([
    readAll(reader, 0, HASH_CHUNK),
    readAll(reader, size - HASH_CHUNK, HASH_CHUNK),
  ]);
  if (head.length !== HASH_CHUNK || tail.length !== HASH_CHUNK) return null;
  return movieHash(size, head, tail);
}
