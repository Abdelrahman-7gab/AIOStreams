/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/shift/timestamps.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Copied as it is.
 */
/**
 * The one linear-time subtitle clock parser shared by every module, so all read timings the same way.
 * Fractions are decimal seconds: `,5` = 500 ms, ASS `.37` = 370 ms, `,2345` = 234.5 ms.
 */

/** `[H+:]MM:SS[.,]f` with 1–4 hour digits, 1–2 minute digits and 1–4 fraction digits. */
const CLOCK=/^(?:(\d{1,4}):)?(\d{1,2}):(\d{2})([.,])(\d{1,4})$/;
/** Longer lines are dialogue, never a timing header; skipping them bounds the work per line. */
export const MAX_TIMING_LINE=1000;

export interface Clock {seconds:number;sep:','|'.';hours:boolean}
export function parseClock(raw:string):Clock|undefined{
 if(raw.length>20)return;
 const m=CLOCK.exec(raw);if(!m)return;
 const seconds=Number(m[1]??0)*3600+Number(m[2])*60+Number(m[3])+Number('0.'+m[5]);
 return Number.isFinite(seconds)?{seconds,sep:m[4] as ','|'.',hours:m[1]!==undefined}:undefined;
}
export function parseStamp(raw:string):number|undefined{return parseClock(raw.trim())?.seconds;}

const clockChar=(c:number)=>(c>=48&&c<=57)||c===58||c===46||c===44;
const blank=(c:number)=>c===32||c===9;
export interface TimingLine {
 start:number;end:number;startRaw:string;endRaw:string;startClock:Clock;endClock:Clock;
 /** Text before the start clock, the arrow with its spacing, and everything after the end clock. */
 before:string;arrow:string;after:string;
}
/** Parse an SRT/WebVTT `-->` timing line; lines over MAX_TIMING_LINE never match. */
export function parseTimingLine(line:string):TimingLine|undefined{
 if(line.length>MAX_TIMING_LINE)return;
 const arrow=line.indexOf('-->');if(arrow<0)return;
 let a=arrow;while(a>0&&blank(line.charCodeAt(a-1)))a--;
 let s=a;while(s>0&&a-s<=20&&clockChar(line.charCodeAt(s-1)))s--;
 let b=arrow+3;while(b<line.length&&blank(line.charCodeAt(b)))b++;
 let e=b;while(e<line.length&&e-b<=20&&clockChar(line.charCodeAt(e)))e++;
 const startRaw=line.slice(s,a),endRaw=line.slice(b,e),startClock=parseClock(startRaw),endClock=parseClock(endRaw);
 if(!startClock||!endClock)return;
 return {start:startClock.seconds,end:endClock.seconds,startRaw,endRaw,startClock,endClock,before:line.slice(0,s),arrow:line.slice(a,b),after:line.slice(e)};
}
/** A timing header that starts its line (after optional spaces), as SRT and WebVTT write them. */
export function parseTimingHeader(line:string):TimingLine|undefined{
 const timing=parseTimingLine(line);
 return timing&&/^[ \t]*$/.test(timing.before)?timing:undefined;
}

/** `HH:MM:SS,mmm` (or `.mmm`); hours grow past two digits instead of wrapping. */
export function formatClock(seconds:number,sep:','|'.'=','):string{
 const total=Math.round(Math.max(0,seconds)*1000),pad=(n:number,w=2)=>String(n).padStart(w,'0');
 return `${pad(Math.floor(total/3600000))}:${pad(Math.floor(total/60000)%60)}:${pad(Math.floor(total/1000)%60)}${sep}${pad(total%1000,3)}`;
}
/** ASS `H:MM:SS.cc`. */
export function formatAssClock(seconds:number):string{
 const total=Math.round(Math.max(0,seconds)*100),pad=(n:number)=>String(n).padStart(2,'0');
 return `${Math.floor(total/360000)}:${pad(Math.floor(total/6000)%60)}:${pad(Math.floor(total/100)%60)}.${pad(total%100)}`;
}

/** ASS/SSA by section headers (a `Dialogue:` line alone can be SRT text). */
export function isAssContent(content:string):boolean{
 return /^﻿?[ \t]*\[(?:Script Info|Events)\][ \t]*\r?$/im.test(content)||(!content.includes('-->')&&/^[ \t]*Dialogue:/m.test(content));
}
/** Script Info keys (and `;` comments) that only belong under `[Script Info]`. */
const SCRIPT_INFO_LINE=/^[ \t]*(?:;|(?:ScriptType|Title|Original Script|Original Translation|Original Editing|Original Timing|Synch Point|Script Updated By|Update Details|PlayResX|PlayResY|PlayDepth|WrapStyle|ScaledBorderAndShadow|Collisions|Timer|YCbCr Matrix|LayoutResX|LayoutResY|Kerning)[ \t]*:)/i;
/** Lines before the first ASS section (banners, credits) are dropped, and a missing `[Script Info]` header is put back:
 *  without it players ignore PlayResX/PlayResY and draw every font at the wrong size. */
export function repairAssHeader(content:string):string{
 const bom=content.startsWith('\uFEFF')?'\uFEFF':'',lines=content.slice(bom.length).split('\n');
 const first=lines.findIndex(line=>/^[ \t]*\[[^\]]+\][ \t]*\r?$/.test(line)||SCRIPT_INFO_LINE.test(line));
 if(first<0)return content;
 const section=/^[ \t]*\[/.test(lines[first]!);
 if(section&&first===0)return content;
 const crlf=lines[first]!.endsWith('\r')?'\r':'';
 return bom+(section?'':'[Script Info]'+crlf+'\n')+lines.slice(first).join('\n');
}
/** Start/end of an ASS `Dialogue:` record; the first field is Layer/Marked. */
export function parseAssDialogue(line:string):{start:number;end:number}|undefined{
 if(line.length>MAX_TIMING_LINE*64||!/^[ \t]*Dialogue:/i.test(line))return;
 const fields=line.slice(line.indexOf(':')+1).split(',',3);if(fields.length<3)return;
 const start=parseStamp(fields[1]!),end=parseStamp(fields[2]!);
 return start===undefined||end===undefined?undefined:{start,end};
}

export interface CueBlock {
 /** Lines of the block, without line terminators. */
 lines:string[];
 /** Index of the timing header within `lines`, or -1. */
 timing:number;
 header?:TimingLine;
}
/** Split SRT/WebVTT into blank-line separated blocks (CRLF tolerated). */
export function cueBlocks(content:string):CueBlock[]{
 return content.replace(/\r\n/g,'\n').split(/\n\s*\n/).map(raw=>{
  const lines=raw.split('\n');let timing=-1,header:TimingLine|undefined;
  for(let i=0;i<lines.length;i++){if(!lines[i]!.includes('-->'))continue;timing=i;header=parseTimingLine(lines[i]!);break;}
  return {lines,timing,header};
 });
}
