/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/shift/ai-markers.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Copied as it is.
 */
/**
 * The translator's own markers written into a cue's text instead of the JSON "skip" field: "skip", "skip:sdh",
 * "skip: ad", {"skip":"sdh"}, "[SKIP]", "PLACEHOLDER". Never dialogue. Prod 2026-12-14: "skip" 278 times,
 * "skip:sdh" 246, "skip: sdh" 44, "PLACEHOLDER" 115, as lines of shared AI translations.
 */
const EDGE_OPEN=String.raw`^[\s\[({"'“«]*(?:[-–—]\s*)?[\s\[({"'“«]*`,EDGE_CLOSE=String.raw`[\s\])}"'”»]*$`;
const BIDI=/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
/** "skip:sdh", "SKIP: ad", {"skip":"sdh"}, "placeholder": any case. */
const AI_MARKER_NAMED=new RegExp(EDGE_OPEN+String.raw`(?:skip(?:\\u003d|[\]"'\s]*[:：=_,][\s"']*)(?:sdh|ad)|placeholder)`+EDGE_CLOSE,'i');
/** The marker with its kind left out, as stored in shared AI files (prod 2026-12-24: "skip:" 338 times, "skip," 152,
 *  "[skip]:" 15): lower-case only, so a name said alone ("Skip:", "Skip,") is never taken. */
const AI_MARKER_EMPTY=new RegExp(EDGE_OPEN+String.raw`skip[\]"'\s]*[:：=_,]`+EDGE_CLOSE);
/** A bare "skip" only as "skip" or "SKIP" with nothing after it: "Skip", "Skip." and "Skip!" are said (Skip is a name too). */
const AI_MARKER_BARE=new RegExp(EDGE_OPEN+'(?:skip|SKIP)'+EDGE_CLOSE);
/** One line that is only such a marker (tags and bidi marks ignored). */
export function aiMarkerLine(line:string):boolean {
  // {"skip":"sdh"} looks like an ASS override tag, so it is tried before tags are taken out as well as after.
  const bare=line.replace(/<[^<>]+>/g,'').replace(BIDI,''),clean=bare.replace(/\{[^{}]*\}/g,'');
  return [bare,clean].some(text=>AI_MARKER_NAMED.test(text)||AI_MARKER_EMPTY.test(text)||AI_MARKER_BARE.test(text));
}
/** The kind a marker names ("sdh" or "ad"), if it names one. */
export function aiMarkerKind(text:string):'sdh'|'ad'|undefined {
  const m=/(?:[:：=_,]|\\u003d)\s*["']?\s*(sdh|ad)\b/i.exec(text);return m?(m[1]!.toLowerCase() as 'sdh'|'ad'):undefined;
}
