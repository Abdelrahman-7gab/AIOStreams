import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fileEndOf,
  gateByWords,
  languageCode,
  pickAudioTrack,
  type AudioTrack,
  planFromSpeech,
  settleDoubtful,
  speechDoubtful,
  speechSpans,
  stretchSpeech,
  type SpeechStretch,
} from './audio.js';
import type { Span } from './align.js';
import type { RetimePlan } from './plan.js';
import { readFileSync } from 'node:fs';

/** Dialogue lines with uneven gaps, as a seeded generator gives them. */
function dialogue(seed: number, untilMs: number): Span[] {
  let x = seed;
  const next = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const lines: Span[] = [];
  for (let t = 1000; t < untilMs;) {
    const startMs = t + 600 + next() * 3000;
    const endMs = startMs + 800 + next() * 3500;
    lines.push({ startMs, endMs });
    t = endMs;
  }
  return lines;
}

/** What speech detection hears of `lines` in five 30 s stretches. */
function heard(lines: Span[], lengthMs: number): SpeechStretch[] {
  return [0.1, 0.3, 0.5, 0.7, 0.9].map((share) => {
    const startMs = share * lengthMs;
    const endMs = startMs + 30_000;
    return {
      startMs,
      endMs,
      speech: lines
        .filter((l) => l.endMs > startMs && l.startMs < endMs)
        .map((l) => ({ startMs: l.startMs + 40, endMs: l.endMs - 60 })),
    };
  });
}

const LENGTH = 40 * 60_000;

describe('planFromSpeech', () => {
  const lines = dialogue(1, LENGTH);
  const speech = heard(lines, LENGTH);

  it('finds a subtitle running 2.5 s early', () => {
    const early = lines.map((l) => ({
      startMs: l.startMs - 2500,
      endMs: l.endMs - 2500,
    }));
    const { plan, agreeing } = planFromSpeech(speech, early);
    assert.ok(plan);
    assert.equal(plan.ratio, 1);
    assert.ok(Math.abs(plan.parts[0].delayMs - 2500) < 100);
    assert.ok(agreeing >= 3);
  });

  it('refuses a move no release differs by (3 minutes)', () => {
    const far = lines.map((l) => ({
      startMs: l.startMs - 180_000,
      endMs: l.endMs - 180_000,
    }));
    assert.equal(planFromSpeech(speech, far).plan, null);
  });

  it('finds a subtitle already in time as no change', () => {
    const { plan } = planFromSpeech(speech, lines);
    assert.ok(plan);
    assert.equal(plan.ratio, 1);
    assert.ok(Math.abs(plan.parts[0].delayMs) < 100);
  });

  it('finds a subtitle made for 25 fps', () => {
    const r = 25 / (24000 / 1001);
    const pal = lines.map((l) => ({
      startMs: l.startMs / r,
      endMs: l.endMs / r,
    }));
    const { plan } = planFromSpeech(speech, pal);
    assert.ok(plan);
    assert.ok(Math.abs(plan.ratio - r) < 1e-6);
  });

  it('refuses a subtitle for another file', () => {
    const { plan } = planFromSpeech(speech, dialogue(99, LENGTH));
    assert.equal(plan, null);
  });
});

describe('speechSpans', () => {
  const frame = 32;
  it('joins short pauses and drops short blips', () => {
    // 20 frames of speech, a 2-frame pause, 20 more; later a 3-frame blip.
    const p = [
      ...Array(20).fill(0.9),
      0.1,
      0.1,
      ...Array(20).fill(0.9),
      ...Array(30).fill(0),
      0.9,
      0.9,
      0.9,
      ...Array(10).fill(0),
    ];
    const spans = speechSpans(p, 1000);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].startMs, 1000);
    assert.equal(spans[0].endMs, 1000 + 42 * frame);
  });
});

describe('stretchSpeech', () => {
  // 32 ms frames: 4 s of clear lines (0.95) under music the model half-hears (0.5).
  const frames = (ms: number, p: number) => Array(Math.round(ms / 32)).fill(p);
  const loud = [
    ...frames(2000, 0.5),
    ...frames(3000, 0.95),
    ...frames(2000, 0.5),
    ...frames(3000, 0.95),
    ...frames(2000, 0.5),
    ...frames(3000, 0.95),
    ...frames(2000, 0.5),
  ];
  it('cuts a run-on block into its lines at a stricter threshold', () => {
    assert.equal(speechSpans(loud, 0).length, 1);
    assert.equal(stretchSpeech(loud, 0).length, 3);
  });
  it('leaves clean speech as it is', () => {
    const clean = [
      ...frames(2000, 0.9),
      ...frames(1000, 0),
      ...frames(2500, 0.9),
    ];
    assert.deepEqual(stretchSpeech(clean, 0), speechSpans(clean, 0));
  });
});

test('fileEndOf: a short file ends where its last stretch ends', () => {
  // 100 s file: the last 20 s stretch starts at 80 s, not 90 s.
  const s = (startMs: number) => ({
    startMs,
    endMs: startMs + 20_000,
    speech: [],
  });
  assert.equal(fileEndOf([s(0), s(80_000)]), 100_000);
  // Long file: the last stretch starts at 90%.
  assert.equal(fileEndOf([s(0), s(2_700_000)]), 3_000_000);
});

describe('doubtful speech plans', () => {
  // Modern Family S05E15: its HDTV subtitle's acts drift apart (other ad
  // breaks), yet 3 of 5 stretches agreed on moving it -77 s.
  const real = JSON.parse(
    readFileSync(
      new URL('./fixtures-speech-s05e15.json', import.meta.url),
      'utf8'
    )
  ) as { speech: SpeechStretch[]; dvdrip: number[][]; hdtv: number[][] };
  const spans = (lines: number[][]) =>
    lines.map(([startMs, endMs]) => ({ startMs, endMs }));
  const plan = (delayMs: number, ratio = 1): RetimePlan => ({
    ratio,
    delays: [delayMs],
    parts: [{ fromLine: 0, delayMs }],
    fit: 1,
    chance: 0,
  });

  it('finds S05E15 doubtful: only 3 of 5 agree, on -77 s', () => {
    const match = planFromSpeech(real.speech, spans(real.hdtv));
    assert.ok(match.plan);
    assert.equal(match.agreeing, 3);
    assert.ok(Math.abs(match.plan.parts[0].delayMs + 77_103) < 100);
    assert.ok(speechDoubtful(match));
  });

  it('trusts 4 agreeing on a small shift, and doubts a shift over 30 s', () => {
    const at = (delayMs: number, agreeing: number) => ({
      plan: plan(delayMs),
      stretches: [],
      agreeing,
      needed: 3,
    });
    assert.equal(speechDoubtful(at(2500, 4)), false);
    assert.equal(speechDoubtful(at(2500, 3)), true);
    assert.equal(speechDoubtful(at(-31_000, 5)), true);
    assert.equal(
      speechDoubtful({ ...at(2500, 4), needed: 4, plan: plan(2500, 25 / 24) }),
      true
    );
  });

  it('S05E15 with no words found: the subtitle is left as it is', () => {
    const { plan: speech } = planFromSpeech(real.speech, spans(real.hdtv));
    assert.deepEqual(settleDoubtful(speech!, true, null), {
      plan: null,
      doubt: 'words found nothing',
    });
  });

  it('S05E15 with words on another shift: the words win', () => {
    const { plan: speech } = planFromSpeech(real.speech, spans(real.hdtv));
    const words = plan(7000);
    assert.deepEqual(settleDoubtful(speech!, true, words), {
      plan: words,
      doubt: 'words differ',
    });
  });

  it('words within 300 ms keep the speech plan', () => {
    const speech = plan(-2000);
    assert.deepEqual(settleDoubtful(speech, true, plan(-2250)), {
      plan: speech,
      doubt: 'words confirm',
    });
  });

  it('a doubtful plan for a subtitle not in English is not applied', () => {
    assert.deepEqual(settleDoubtful(plan(-77_103), false, plan(-77_103)), {
      plan: null,
      doubt: 'not english',
    });
  });
});

describe('pickAudioTrack', () => {
  const track = (
    index: number,
    extra: Partial<AudioTrack> = {}
  ): AudioTrack => ({
    index,
    isDefault: false,
    original: false,
    dub: false,
    extra: false,
    ...extra,
  });

  it("hears the title's original language, not the dub listed first", () => {
    // Jogos.Vorazes…DUAL: the Portuguese dub first and default, English after.
    const tracks = [
      track(1, { language: 'por', isDefault: true }),
      track(2, { language: 'eng' }),
    ];
    assert.equal(pickAudioTrack(tracks, 'en')?.track.index, 2);
    assert.equal(pickAudioTrack(tracks, 'en')?.why, 'original language');
    // Unknown original language: the default, as before.
    assert.equal(pickAudioTrack(tracks)?.track.index, 1);
  });

  it('prefers a track flagged original over the language', () => {
    const tracks = [
      track(1, { language: 'eng', isDefault: true }),
      track(2, { language: 'jpn', original: true }),
    ];
    assert.equal(pickAudioTrack(tracks, 'en')?.track.index, 2);
  });

  it('passes over commentary, audio description and dubs', () => {
    const tracks = [
      track(1, {
        language: 'eng',
        title: "Director's Commentary",
        isDefault: true,
      }),
      track(2, { language: 'eng', extra: true }),
      track(3, { language: 'eng', title: 'English Dub' }),
      track(4, { language: 'jpn' }),
    ];
    assert.equal(pickAudioTrack(tracks)?.track.index, 4);
    // The original language matched, an undubbed track of it first.
    assert.equal(pickAudioTrack(tracks, 'ja')?.track.index, 4);
  });

  it('reads two- and three-letter tags alike', () => {
    assert.equal(languageCode('eng'), 'en');
    assert.equal(languageCode('ger'), 'de');
    assert.equal(languageCode('pt-BR'), 'pt');
    assert.equal(languageCode('und'), undefined);
    const tracks = [
      track(1, { language: 'fre' }),
      track(2, { language: 'ger' }),
    ];
    assert.equal(pickAudioTrack(tracks, 'de')?.track.index, 2);
  });
});

describe('gateByWords', () => {
  const word = (atMs: number) => ({ word: 'w', atMs });
  it('leaves out long speech with no words heard in it', () => {
    const stretch: SpeechStretch = {
      startMs: 0,
      endMs: 20_000,
      speech: [
        { startMs: 1000, endMs: 3000 },
        // Six seconds of "speech" and not one word: a song.
        { startMs: 5000, endMs: 11_000 },
        { startMs: 12_000, endMs: 12_800 },
      ],
      words: [1200, 1500, 1900, 2300, 2600, 2900, 14_000, 15_000].map(word),
    };
    const { kept, dropped } = gateByWords([stretch]);
    assert.equal(dropped, 1);
    // The short span stays: short words are easily missed.
    assert.deepEqual(kept[0].speech, [
      { startMs: 1000, endMs: 3000 },
      { startMs: 12_000, endMs: 12_800 },
    ]);
  });

  it('trusts the detector where few or no words were heard (another language)', () => {
    const stretch: SpeechStretch = {
      startMs: 0,
      endMs: 20_000,
      speech: [{ startMs: 5000, endMs: 11_000 }],
      words: [word(100)],
    };
    assert.equal(gateByWords([stretch]).dropped, 0);
    assert.equal(gateByWords([{ ...stretch, words: undefined }]).dropped, 0);
  });
});
