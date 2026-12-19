import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { subtitleLogId, translationSource } from './service.js';

const CONFIG = 'eyJzZWNyZXQiOiJrZXkifQ';

describe('subtitleLogId', () => {
  it("names SubMaker's file, never its config", () => {
    const id = subtitleLogId(
      `https://submaker.example/addon/${CONFIG}/subtitle/subdl_123/eng.srt`
    );
    assert.equal(id, 'subtitle:subdl_123');
  });
  it('names the subtitle a Make entry translates', () => {
    const id = subtitleLogId(
      `https://submaker.example/addon/${CONFIG}/translate/v3_456/ara.srt?x=1`
    );
    assert.equal(id, 'translate:v3_456');
  });
  it('gives another link only its host and a short hash', () => {
    const id = subtitleLogId(`https://subs.example/${CONFIG}/file.srt`);
    assert.match(id, /^subs\.example#[A-Za-z0-9_-]{8}$/);
    assert.ok(!id.includes(CONFIG));
  });
  it('survives a malformed escape in the id', () => {
    assert.equal(
      subtitleLogId('https://submaker.example/x/subtitle/bad%E0%A4/eng.srt'),
      'subtitle:bad%E0%A4'
    );
  });
});

describe('translationSource', () => {
  it('points a Make entry at the subtitle it translates', () => {
    assert.equal(
      translationSource(
        `https://submaker.example/addon/${CONFIG}/translate/v3_456/ara.srt?x=1`
      ),
      `https://submaker.example/addon/${CONFIG}/subtitle/v3_456/eng.srt`
    );
  });
  it('leaves other subtitles alone', () => {
    assert.equal(
      translationSource(
        `https://submaker.example/addon/${CONFIG}/subtitle/subdl_1/eng.srt`
      ),
      null
    );
  });
});
