import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSubtitleBytes } from './subtitles.js';

describe('decodeSubtitleBytes', () => {
  // "مرحبا" saved in Windows-1256, as many Arabic subtitle files are.
  const cp1256 = Uint8Array.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);

  it('reads an Arabic Windows-1256 file as Arabic, not U+FFFD', () => {
    assert.equal(decodeSubtitleBytes(cp1256, 'ara'), 'مرحبا');
    assert.equal(decodeSubtitleBytes(cp1256, 'ar-EG'), 'مرحبا');
  });
  it('reads the code page of a track labelled by name, as addons do', () => {
    for (const label of ['Arabic', 'Make Arabic'])
      assert.equal(decodeSubtitleBytes(cp1256, label), 'مرحبا');
  });
  it('keeps UTF-8 as it is, whatever the language says', () => {
    assert.equal(
      decodeSubtitleBytes(Buffer.from('مرحبا', 'utf8'), 'ara'),
      'مرحبا'
    );
    assert.equal(decodeSubtitleBytes(Buffer.from('﻿hé', 'utf8'), 'fre'), 'hé');
  });
  it('reads UTF-16 by its mark', () => {
    assert.equal(decodeSubtitleBytes(Buffer.from('﻿hi', 'utf16le'), ''), 'hi');
  });
  it('falls back to Western for an unknown language', () => {
    assert.equal(decodeSubtitleBytes(Uint8Array.from([0x68, 0xe9]), ''), 'hé');
  });
  it('does not trip on a label that names an Object property', () => {
    for (const label of ['constructor', '__proto__', 'toString'])
      assert.equal(
        decodeSubtitleBytes(Uint8Array.from([0x68, 0xe9]), label),
        'hé'
      );
  });
  it('reads CJK legacy code pages and Cyrillic Serbian', () => {
    // "你好" in GBK, "こんにちは" in Shift_JIS, "안녕" in EUC-KR, "да" in 1251.
    assert.equal(
      decodeSubtitleBytes(Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3]), 'zh'),
      '你好'
    );
    assert.equal(
      decodeSubtitleBytes(
        Uint8Array.from([
          0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd,
        ]),
        'jpn'
      ),
      'こんにちは'
    );
    assert.equal(
      decodeSubtitleBytes(Uint8Array.from([0xbe, 0xc8, 0xb3, 0xe7]), 'ko'),
      '안녕'
    );
    assert.equal(
      decodeSubtitleBytes(Uint8Array.from([0x9a, 0xe8]), 'srp'),
      'šč'
    );
  });
});
