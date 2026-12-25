/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/shift/cleanup.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Only the hearing-impaired part: stripHearingImpaired as it is, and cleanupCues with the capitals and OCR fixes left out.
 */
/** Fully bracketed sound descriptions only; unbalanced brackets are left alone. One bounded class between the
 *  brackets (no `\s*` on either side of a class that also takes spaces), so a lone `(` plus a long run of spaces
 *  cannot backtrack. */
const BRACKETED = /[[(][^[\]()]{0,80}[\])]/g;

/** Lines longer than this are left as they are (as in arabic.ts): no real subtitle line is this long and every rule
 *  here is a per-line regex. */
const MAX_CLEAN_LINE = 2000;

/** Capitalised speaker label (`DOCTOR:`). `(?=\S)` is required so title cards like `EPISODE 1:` survive. */
const SPEAKER_LABEL = /^\s*(?:[-–]\s*)?[A-Z][A-Z0-9 .'#-]{1,24}:[ \t]+(?=\S)/;

/** Musical-note markers that wrap song lyrics, trimmed from both ends (a loop: `[…]+$` backtracks on long runs). */
const MUSIC_CHARS = /[\s♪♫#*]/;
function trimMusic(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end && MUSIC_CHARS.test(line[start]!)) start++;
  while (end > start && MUSIC_CHARS.test(line[end - 1]!)) end--;
  return line.slice(start, end);
}

function stripTags(line: string): string {
  return line.replace(/<[^<>]+>/g, '').replace(/\{\\[^{}]*\}/g, '');
}

/** Remove hearing-impaired annotations from one cue; null when nothing meaningful remains. */
/** `keepSpeakers`: `DOCTOR:` labels stay (the AI's source: who speaks decides gender forms); sound descriptions still go. */
export function stripHearingImpaired(text: string, keepSpeakers = false): string | null {
  const lines = text.split('\n').map((line) => {
    if (line.length > MAX_CLEAN_LINE) return line;
    // Arabic dialogue often puts names in parentheses, so keep those; square brackets can still go.
    const arabicDialogue = /\p{Script=Arabic}/u.test(stripTags(line));
    let out = line.replace(BRACKETED, span => arabicDialogue &&
      (span.startsWith('(') || /\p{Script=Arabic}/u.test(span)) ? span : ' ');
    if (!keepSpeakers) out = out.replace(SPEAKER_LABEL, '');
    return out.replace(/\s{2,}/g, ' ').trim();
  });

  const kept = lines.filter((l) => {
    if (l.length > MAX_CLEAN_LINE) return l.trim().length > 0;
    const bare = trimMusic(stripTags(l));
    return bare.length > 0;
  });

  return kept.length > 0 ? kept.join('\n') : null;
}

