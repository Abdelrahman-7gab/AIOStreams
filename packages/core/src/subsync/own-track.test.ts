import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lineText, submakerOf, toSrt } from './own-track.js';

describe('own-track', () => {
  it('reads an ASS block’s text, tags and line breaks', () => {
    const raw = '12,0,Default,,0,0,0,,{\\i1}Hello,{\\i0} you\\Nthere\\hnow';
    assert.equal(lineText({ kind: 'ass' }, raw), 'Hello, you\nthere now');
    assert.equal(lineText({ kind: 'text' }, '<i>Hi</i>\n'), 'Hi');
  });
  it('writes SRT', () => {
    assert.equal(
      toSrt([{ startMs: 3_723_004, endMs: 3_725_500, text: 'A\nB' }]),
      '1\n01:02:03,004 --> 01:02:05,500\nA\nB\n'
    );
  });
  it('finds SubMaker in a manifest URL', () => {
    assert.deepEqual(
      submakerOf('https://sm.example.com/addon/abc123/manifest.json'),
      { submaker: 'https://sm.example.com', config: 'abc123' }
    );
    assert.equal(submakerOf('https://x.example.com/manifest.json'), null);
  });
});
