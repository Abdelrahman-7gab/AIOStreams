import type { ParsedStream, Subtitle } from '../db/schemas.js';
import { readSubtitleEnrichment, subtitleLanguage } from './enrichment.js';
import { msToTicks } from './media.js';
import type { DeviceProfile, SubtitleTrack } from './types.js';

export type SubtitleFormat = 'vtt' | 'srt' | 'ass' | 'json';

/* Memos hold every track, so flags are only stored when set. */
function subtitleTrack(
  s: Subtitle,
  source: SubtitleTrack['source']
): SubtitleTrack {
  const { title, forced, hearingImpaired } = readSubtitleEnrichment(s);
  return {
    id: s.id,
    url: s.url,
    lang: s.lang,
    source,
    title,
    forced: forced || undefined,
    hearingImpaired: hearingImpaired || undefined,
  };
}

/** Stream-attached subtitles first (release specific), then addon subtitles. */
export function mergeSubtitleTracks(
  stream: Pick<ParsedStream, 'subtitles'> | undefined,
  addonSubtitles: SubtitleTrack[]
): SubtitleTrack[] {
  const out: SubtitleTrack[] = [];
  const seen = new Set<string>();
  const push = (t: SubtitleTrack) => {
    if (!t.url || seen.has(t.url)) return;
    seen.add(t.url);
    out.push(t);
  };
  for (const s of stream?.subtitles ?? []) push(subtitleTrack(s, 'stream'));
  for (const s of addonSubtitles) push(s);
  return out;
}

export function addonSubtitleTracks(subs: Subtitle[]): SubtitleTrack[] {
  return subs.map((s) => subtitleTrack(s, 'addon'));
}

/**
 * The format the client asked for through its device profile. The track's own
 * format decides only whether a styled script stays styled.
 */
export function subtitleFormatFor(
  profile: DeviceProfile | undefined,
  clientName?: string,
  sourceExtension?: string
): SubtitleFormat {
  const formats = new Set<string>();
  for (const p of profile?.SubtitleProfiles ?? []) {
    if ((p.Method ?? '').toLowerCase() !== 'external') continue;
    const f = (p.Format ?? '').toLowerCase();
    if (f) formats.add(f === 'subrip' ? 'srt' : f === 'webvtt' ? 'vtt' : f);
  }
  // Converting ASS to SRT drops positioning and styling, so keep it when asked.
  const ext = (sourceExtension ?? '').toLowerCase();
  if (
    (ext === 'ass' || ext === 'ssa') &&
    (formats.has('ass') || formats.has('ssa'))
  )
    return 'ass';
  if (/kodi/i.test(clientName ?? '')) return 'srt';
  if (formats.has('vtt')) return 'vtt';
  if (formats.has('srt')) return 'srt';
  if (formats.has('ass') || formats.has('ssa')) return 'ass';
  return 'vtt';
}

export function subtitleCodecFor(format: SubtitleFormat | string): string {
  switch (format) {
    case 'vtt':
    case 'webvtt':
      return 'webvtt';
    case 'ass':
    case 'ssa':
      return 'ass';
    default:
      return 'subrip';
  }
}

export function subtitleExtensionOf(url: string): string {
  const ext = (
    url.split('?')[0].split('#')[0].split('.').pop() ?? ''
  ).toLowerCase();
  return /^(srt|vtt|ass|ssa|sub|sup)$/.test(ext) ? ext : 'srt';
}

export function normaliseSubtitleText(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

const TIME_RE =
  /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})|(\d{1,2}):(\d{2})[.,](\d{1,3})/;

function timeToMs(text: string): number | null {
  const m = TIME_RE.exec(text.trim());
  if (!m) return null;
  if (m[1] !== undefined) {
    return (
      Number(m[1]) * 3_600_000 +
      Number(m[2]) * 60_000 +
      Number(m[3]) * 1000 +
      Number(m[4].padEnd(3, '0'))
    );
  }
  return (
    Number(m[5]) * 60_000 + Number(m[6]) * 1000 + Number(m[7].padEnd(3, '0'))
  );
}

interface Cue {
  startMs: number;
  endMs: number;
  text: string;
  /** Where the line sits, as ASS's numpad `\anN`: 8 is top centre. */
  an?: number;
}

/**
 * A line without its ASS override blocks (`{\an8}`, `{\i1}`…), which SRT files
 * ripped from ASS keep and WebVTT players print as text. The first `\anN` is
 * kept as the line's position; `all` also drops `{comments}`, as ASS does.
 */
function takeOverrides(
  text: string,
  all = false
): { text: string; an?: number } {
  let an: number | undefined;
  const clean = text.replace(all ? /\{[^}]*\}/g : /\{\\[^}]*\}/g, (block) => {
    const m = /\\an([1-9])/.exec(block);
    if (m && an === undefined) an = Number(m[1]);
    return '';
  });
  return an === undefined ? { text: clean } : { text: clean, an };
}

/** WebVTT cue settings for a numpad position; bottom centre needs none. */
function vttSettings(an: number | undefined): string {
  if (!an) return '';
  const row = Math.ceil(an / 3); // 1 bottom, 2 middle, 3 top
  const column = (an - 1) % 3; // 0 left, 1 centre, 2 right
  const settings: string[] = [];
  if (row === 3) settings.push('line:0');
  else if (row === 2) settings.push('line:50%');
  if (column === 0) settings.push('align:start');
  else if (column === 2) settings.push('align:end');
  return settings.length ? ` ${settings.join(' ')}` : '';
}

/** Parses SRT or VTT into cues; ignores headers, NOTE/STYLE blocks and ids. */
export function parseCues(input: string): Cue[] {
  const text = normaliseSubtitleText(input);
  const blocks = text.split(/\n{2,}/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.length > 0);
    if (!lines.length) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)/.test(lines[0])) continue;
    const arrow = lines.findIndex((l) => l.includes('-->'));
    if (arrow === -1) continue;
    const [start, end] = lines[arrow].split('-->');
    const startMs = timeToMs(start);
    const endMs = timeToMs(end.split(' ')[0] === '' ? end.trim() : end);
    if (startMs === null || endMs === null) continue;
    cues.push({
      startMs,
      endMs,
      ...takeOverrides(lines.slice(arrow + 1).join('\n')),
    });
  }
  return cues;
}

/** Parses the Dialogue lines of an ASS/SSA script; styling is dropped. */
export function parseAssCues(input: string): Cue[] {
  const text = normaliseSubtitleText(input);
  const cues: Cue[] = [];
  let textIndex = 9; // ASS default field order when no Format line is present
  for (const line of text.split('\n')) {
    const formatMatch = /^\s*Format:\s*(.+)$/i.exec(line);
    if (formatMatch) {
      const fields = formatMatch[1]
        .split(',')
        .map((f) => f.trim().toLowerCase());
      const at = fields.indexOf('text');
      if (at >= 0) textIndex = at;
      continue;
    }
    const dialogue = /^\s*Dialogue:\s*(.+)$/i.exec(line);
    if (!dialogue) continue;
    const parts = dialogue[1].split(',');
    if (parts.length <= textIndex) continue;
    const startMs = timeToMs(parts[1] ?? '');
    const endMs = timeToMs(parts[2] ?? '');
    if (startMs === null || endMs === null) continue;
    const { text: said, an } = takeOverrides(
      parts.slice(textIndex).join(','),
      true
    );
    const body = said.replace(/\\[Nnh]/g, '\n').trim();
    if (body) cues.push({ startMs, endMs, text: body, ...(an && { an }) });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

function pad(n: number, len = 2) {
  return String(n).padStart(len, '0');
}

function msToVtt(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`;
}

export function cuesToVtt(cues: Cue[]): string {
  const body = cues
    .map(
      (c, i) =>
        `${i + 1}\n${msToVtt(c.startMs)} --> ${msToVtt(c.endMs)}${vttSettings(c.an)}\n${c.text}`
    )
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

export function cuesToSrt(cues: Cue[]): string {
  return (
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${msToVtt(c.startMs).replace('.', ',')} --> ${msToVtt(c.endMs).replace('.', ',')}\n${c.an && c.an !== 2 ? `{\\an${c.an}}` : ''}${c.text}`
      )
      .join('\n\n') + '\n'
  );
}

/** Jellyfin's JSON track format (100 ns ticks). */
export function cuesToJellyfinJson(cues: Cue[]): string {
  return JSON.stringify({
    TrackEvents: cues.map((c, i) => ({
      Id: String(i + 1),
      Text: c.text,
      StartPositionTicks: msToTicks(c.startMs),
      EndPositionTicks: msToTicks(c.endMs),
    })),
  });
}

/* The types Jellyfin itself serves for these formats. */
const VTT_TYPE = 'text/vtt; charset=utf-8';
const SRT_TYPE = 'application/x-subrip; charset=utf-8';
const ASS_TYPE = 'text/x-ssa; charset=utf-8';

/* Upstream URLs often carry no extension or the wrong one, so the body decides. */
function sniffFormat(body: string): string | undefined {
  const head = body.slice(0, 512).replace(/^﻿/, '').trimStart();
  if (head.startsWith('WEBVTT')) return 'vtt';
  if (/^\[script info\]/i.test(head)) return 'ass';
  if (/^\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2},\d{1,3}\s*-->/.test(head))
    return 'srt';
  return undefined;
}

export function convertSubtitle(
  body: string,
  fromExt: string,
  to: SubtitleFormat
): { body: string; contentType: string } {
  const from = sniffFormat(body) ?? fromExt.toLowerCase();
  const isAss = from === 'ass' || from === 'ssa';
  const textual = from === 'srt' || from === 'vtt' || from === 'sub';
  const cuesOf = () =>
    isAss ? parseAssCues(body) : textual ? parseCues(body) : [];

  if (to === 'json') {
    return {
      body: cuesToJellyfinJson(cuesOf()),
      contentType: 'application/json; charset=utf-8',
    };
  }
  if (to === 'ass') {
    if (isAss)
      return { body: normaliseSubtitleText(body), contentType: ASS_TYPE };
    // Nothing here writes ASS, so serve what we have under its own type.
    return { body: cuesToSrt(cuesOf()), contentType: SRT_TYPE };
  }
  if (to === 'vtt') {
    if (from === 'vtt') {
      return { body: normaliseSubtitleText(body), contentType: VTT_TYPE };
    }
    const cues = cuesOf();
    if (cues.length) return { body: cuesToVtt(cues), contentType: VTT_TYPE };
    return {
      body: normaliseSubtitleText(body),
      contentType: 'text/plain; charset=utf-8',
    };
  }
  if (from === 'srt') {
    return { body: normaliseSubtitleText(body), contentType: SRT_TYPE };
  }
  const cues = cuesOf();
  if (cues.length) return { body: cuesToSrt(cues), contentType: SRT_TYPE };
  return {
    body: normaliseSubtitleText(body),
    contentType: 'text/plain; charset=utf-8',
  };
}

/** Windows code pages subtitle files commonly use, by language (ISO 639-1 and -2). */
const LEGACY_CODEPAGE: Record<string, string> = Object.create(null);
for (const [cp, langs] of [
  ['windows-1256', 'ar ara fa per fas ur urd'],
  ['windows-1255', 'he heb'],
  ['windows-1253', 'el ell gre'],
  ['windows-1254', 'tr tur'],
  ['windows-1251', 'ru rus uk ukr bg bul mk mac mkd be bel'],
  [
    'windows-1250',
    // Serbian subtitles are mostly in Latin script.
    'pl pol cs cze ces sk slo slk hu hun ro rum ron sl slv hr hrv bs bos sr srp',
  ],
  ['windows-1257', 'et est lv lav lt lit'],
  ['windows-1258', 'vi vie'],
  ['windows-874', 'th tha'],
  ['gbk', 'zh chi zho'],
  ['shift_jis', 'ja jpn'],
  ['euc-kr', 'ko kor'],
] as const)
  for (const l of langs.split(' ')) LEGACY_CODEPAGE[l] = cp;

/**
 * A subtitle file's bytes as text. UTF-8 (or UTF-16 with its mark) when it is;
 * otherwise the Windows code page of the track's language, as many Arabic and
 * other subtitles are saved. Read as UTF-8 regardless, every letter of those
 * became U+FFFD before the player ever saw it.
 */
export function decodeSubtitleBytes(bytes: Uint8Array, lang = ''): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Addons label tracks "ar", "Arabic" or SubMaker's "Make Arabic": resolved to a code first.
    let code = lang;
    try {
      code = subtitleLanguage(lang).code ?? lang;
    } catch {
      // A label that names an Object property trips the lookup: used as it is.
    }
    const l = code.trim().toLowerCase().split(/[-_]/)[0];
    // ponytail: language decides the code page; an unlabelled track falls back to Western (1252).
    // Traditional Chinese is Big5; plain "zh" is read as GBK.
    const big5 = l === 'zh' && /tw|hk|hant|big5|traditional/i.test(lang);
    return new TextDecoder(
      big5 ? 'big5' : (LEGACY_CODEPAGE[l] ?? 'windows-1252')
    ).decode(bytes);
  }
}
