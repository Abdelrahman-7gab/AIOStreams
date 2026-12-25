import { stripAds } from './subsyncer/ads.js';
import { stripHearingImpaired } from './subsyncer/hearing-impaired.js';

export interface CleanedSubtitle {
  text: string;
  /** Lines taken out as ads, credits, site plugs or translator cards. */
  adsRemoved: number;
  /** Lines whose hearing-impaired tags went (a line of nothing else goes whole). */
  tagsRemoved: number;
}

/** A cue's lines before and after its timing line, as `stripHearingImpaired` sees them. */
const TIMING = /-->/;

/** `[door slams]`, `♪` and `JOHN:` taken out of every cue; a cue left empty goes. SRT numbers follow. */
function withoutTags(text: string): { text: string; changed: number } {
  const crlf = text.includes('\r\n');
  const blocks = text.replace(/\r\n/g, '\n').split(/\n[ \t]*\n/);
  const vtt = /^\s*(?:\uFEFF)?WEBVTT/.test(blocks[0] ?? '');
  let changed = 0;
  let number = 0;
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => TIMING.test(l));
    if (at < 0) {
      if (block.trim()) out.push(block);
      continue;
    }
    const body = lines
      .slice(at + 1)
      .join('\n')
      .replace(/\n+$/, '');
    const kept = stripHearingImpaired(body);
    if (kept !== body) changed++;
    if (kept === null) continue;
    const head = lines.slice(0, at);
    // An SRT number is the cue's place: it follows the cues that stay.
    const numbered = !vtt && head.length === 1 && /^\s*\d+\s*$/.test(head[0]);
    number++;
    out.push(
      [...(numbered ? [String(number)] : head), lines[at], kept].join('\n')
    );
  }
  const joined = out.join('\n\n') + '\n';
  return { text: crlf ? joined.replace(/\n/g, '\r\n') : joined, changed };
}

/**
 * A subtitle as it is served, once timed: ads, "subtitles by" credits, site
 * plugs and translator cards ("ترجمة: …") out, by SubSyncer's rules, which
 * take a line only when sure and keep it otherwise. Hearing-impaired tags go
 * too, unless the subtitle is one made for the hearing impaired. SRT and
 * WebVTT; ASS stays as it is. Anything that fails leaves the text as it was.
 */
export function cleanSubtitle(
  text: string,
  options: { hearingImpaired: boolean }
): CleanedSubtitle {
  let out = text;
  let adsRemoved = 0;
  let tagsRemoved = 0;
  try {
    const stripped = stripAds(out);
    if (stripped.removed) {
      out = stripped.content;
      adsRemoved = stripped.removed;
    }
  } catch {
    /* kept as it was */
  }
  if (
    !options.hearingImpaired &&
    /-->/.test(out) &&
    !/^\s*\[script info\]/im.test(out)
  ) {
    try {
      const tidy = withoutTags(out);
      if (tidy.changed) {
        out = tidy.text;
        tagsRemoved = tidy.changed;
      }
    } catch {
      /* kept as it was */
    }
  }
  return { text: out, adsRemoved, tagsRemoved };
}
