import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanSubtitle } from './clean.js';

const clock = (s: number) => {
  const ms = Math.round(s * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
/** An SRT of `lines`, each [start in seconds, text]. */
const srt = (lines: [number, string][]) =>
  lines
    .map(
      ([t, text], i) => `${i + 1}\n${clock(t)} --> ${clock(t + 2)}\n${text}\n`
    )
    .join('\n');

/** Forty lines of plain dialogue from 60 s to about 25 minutes. */
const dialogue: [number, string][] = Array.from({ length: 40 }, (_, i) => [
  60 + i * 35,
  [
    'Where were you last night?',
    'I told you, I was at work.',
    'Then why did Sam call me at ten?',
    'He must have the wrong day.',
  ][i % 4],
]);

describe('cleanSubtitle', () => {
  it('takes out ads, credits, site plugs and an Arabic translator card', () => {
    const body = srt([
      [1, 'Subtitles by explosiveskull'],
      [4, 'ترجمة: أحمد محمود'],
      ...dialogue,
      [
        1500,
        'Advertise your product or brand here\ncontact www.OpenSubtitles.org today',
      ],
      [1504, 'Synced and corrected by honeybunny'],
    ]);
    const out = cleanSubtitle(body, { hearingImpaired: false });
    assert.ok(out.adsRemoved >= 4, `removed ${out.adsRemoved}`);
    for (const gone of [
      'explosiveskull',
      'ترجمة',
      'OpenSubtitles',
      'honeybunny',
    ])
      assert.ok(!out.text.includes(gone), `${gone} is still there`);
    for (const [, line] of dialogue) assert.ok(out.text.includes(line));
  });

  it('keeps a dialogue line that only looks like a credit', () => {
    const line = 'It was translated by the man who found it, not by me.';
    const body = srt([[2, line], ...dialogue]);
    const out = cleanSubtitle(body, { hearingImpaired: false });
    assert.ok(out.text.includes(line));
    assert.equal(out.adsRemoved, 0);
  });

  it('tidies hearing-impaired tags only on a subtitle not labelled so', () => {
    const body = srt([
      ...dialogue.slice(0, 10),
      [500, '[door slams]'],
      [503, 'JOHN: Who is it?'],
      [506, '♪ ♪'],
      [509, '♪ Here comes the sun ♪'],
      ...dialogue.slice(10),
    ]);
    const labelled = cleanSubtitle(body, { hearingImpaired: true });
    assert.equal(labelled.text, body);
    assert.equal(labelled.tagsRemoved, 0);

    const plain = cleanSubtitle(body, { hearingImpaired: false });
    assert.ok(!plain.text.includes('[door slams]'));
    assert.ok(!plain.text.includes('JOHN:'));
    assert.ok(plain.text.includes('Who is it?'));
    // Notes alone go; a sung line is words, and stays.
    assert.ok(!plain.text.includes('♪ ♪'));
    assert.ok(plain.text.includes('Here comes the sun'));
    assert.equal(plain.tagsRemoved, 3);
    // The cues that stay are numbered in order again.
    const numbers = plain.text
      .split(/\n\s*\n/)
      .map((b) => Number(b.split('\n')[0]));
    assert.deepEqual(
      numbers.filter((n) => n),
      numbers.filter((n) => n).map((_, i) => i + 1)
    );
  });

  it('leaves ASS as it is', () => {
    const ass =
      '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,[door slams] Subtitles by someone\n';
    assert.equal(cleanSubtitle(ass, { hearingImpaired: false }).text, ass);
  });
});
