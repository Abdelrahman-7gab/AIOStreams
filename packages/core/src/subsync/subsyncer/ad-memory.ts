/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/shift/ad-memory.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Copied as it is.
 */
/**
 * Learned boilerplate: lines that come back word for word in subtitles of many unrelated titles (a fansub's
 * "Tradução: IvanHalen", a forum's "منتديات الإقلاع", a site banner) are ads or credits, not dialogue.
 *
 * Common speech repeats across titles too ("Thank you.", "نعم"). A line counts only when it also holds a rare word:
 * one that shows up in about as few titles as the line itself (a name, handle or site), never one found everywhere.
 * Episodes of one show are one title, so a character's name ("Nezuko!") never looks like a signature.
 *
 * What is kept: digests of titles (never ids or names), the line text (subtitle text, public), and a fixed-size
 * count-min sketch of word counts. No install, user or file is recorded.
 */
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

/** Distinct titles a line must appear in before it counts as learned. */
export const MIN_TITLES=5;
/** A rare word appears in at most this share of all titles seen (common words appear in far more). */
const RARE_SHARE=0.03;
/** Titles a line keeps as evidence (more is not needed to pass MIN_TITLES). */
const KEEP_TITLES=12;
const MAX_LINES=150_000,MAX_TITLES=60_000,MAX_SUSPECTS=300,MAX_AI_ADS=20_000;
const SKETCH_ROWS=4,SKETCH_WIDTH=1<<16;
const SAVE_MS=60_000;

interface LineEntry {t:string[];at:number}
/** A line the AI translator answered as an ad or credit: how many times, and when last. */
interface AIAdEntry {n:number;at:number}
export interface AdSuspect {text:string;score:number;reasons:string[];count:number;lastAt:number;removed:boolean}
/** An admin's own call on a line: always remove it (block) or never remove it (allow). Beats every score. */
export type AdDecision='block'|'allow';
interface ManualEntry {a:AdDecision;at:number;text:string}
const MAX_MANUAL=5_000;
/** What a sharing server sends the hub at most per kind and batch (ai/share.ts). */
export const AD_SHARE_BATCH=2_000;
export interface AdShareBatch {ai:Array<{text:string;count:number}>;learned:Array<{text:string;titles:number}>;decisions:Array<{text:string;decision:AdDecision}>}

const digest=(s:string)=>createHash('sha256').update(s).digest('hex').slice(0,12);
/** A line as it is compared: no tags, no bidi marks or diacritics, lower case, digits kept. */
export function normaliseLine(line:string):string {
  return line.replace(/\{[^{}]*\}|<[^<>]+>/g,'').replace(/[؜​-‏‪-‮⁠⁦-⁩﻿]/g,'')
    .replace(/[ً-ٰٟـ]/g,'').replace(/[أإآ]/g,'ا').replace(/\s+/g,' ').trim().toLowerCase();
}
/**
 * Sound and music descriptions ("[ضحكة مكتومة]", "(PANTING)", "♪ music fades ♪") and recap openers ("Previously on…",
 * "في الحلقات السابقة") repeat across many unrelated films because captioners reuse them, not because they are ads.
 * They are never learned (prod 2026-12-04: about 20 of 56 learned lines were these, 3 removed from real files).
 */
export function isSoundOrRecap(normalised:string):boolean {
  const line=normalised.replace(/^[-–—\s"'«“]+|["'»”\s]+$/g,'');
  // A tag split over two cues keeps one bracket ("(grand orchestral fanfare" / "fades)"). A bare "by" is a lyric
  // ("♪ stand by me ♪", removed from 6 files on prod 2026-12-05); a credit in a song line names its job.
  return /^(\[[^\[\]]*\]?|[^\[\]]*\]|\([^()]*\)?|[^()]*\)|[♪♫][^]*)$/u.test(line)&&!/www\.|https?:|@|\.(com|net|org|ir|ro|me|tv)\b/i.test(line)
    &&!/\b(sub|subs|subtitle[sd]?|translat\w*|sync\w*|ripped|encoded|team)\b|ترجم|تعديل|توقيت|سحب|تنزيل|تحميل/iu.test(line)
    ||/^(previously,?\s*on|في الحلقات السابقة|سابقا في|anteriormente en|précédemment dans|zuvor bei|önceki bölümlerde)/iu.test(line)
    // The show's own captions ("Next Episode", "To be continued…") repeat across titles like recaps do.
    ||/^(?:to be continued|next episode|next time(?: on)?|in the next episode|coming up next|يتبع)[\s.…!:]*$/iu.test(line)
    // One romaji syllable per cue: an anime song's karaoke split ("shi", "tsu"; removed 31 times on prod 2026-12-05).
    ||/^(?:[bcdfghjkmnprstwyz]{0,2}h?y?[aeiou]|n)$/u.test(line);
}
export function wordsOf(line:string):string[] {
  return (line.match(/[\p{L}\p{N}_]{3,}/gu)??[]).filter(w=>!/^\d+$/.test(w));
}
/** The show for an episode (tt1:2:3 -> tt1, kitsu:12:748 -> kitsu:12), the film otherwise. */
export function titleKey(mediaId:string):string {
  const tt=/^tt\d+/.exec(mediaId);if(tt)return tt[0];
  const prefixed=/^([a-z]+):(\d+)/i.exec(mediaId);return prefixed?prefixed[0].toLowerCase():mediaId.split(':')[0]!;
}

export class AdMemory {
  private lines=new Map<string,LineEntry>();
  private titles=new Map<string,number>();
  private sketch=new Uint16Array(SKETCH_ROWS*SKETCH_WIDTH);
  private suspects=new Map<string,AdSuspect>();
  private aiAds=new Map<string,AIAdEntry>();
  private manual=new Map<string,ManualEntry>();
  /** The hub's reviewed Block/Allow list (ai/share.ts), read by sharing servers. This server's own decisions beat it. */
  private hub=new Map<string,AdDecision>();private hubAt=0;
  private dirty=false;private timer?:NodeJS.Timeout;
  constructor(private dir?:string){if(dir)this.load();}

  private slots(word:string):number[] {
    const h=createHash('md5').update(word).digest();
    return Array.from({length:SKETCH_ROWS},(_,r)=>r*SKETCH_WIDTH+(h.readUInt32LE(r*4)%SKETCH_WIDTH));
  }
  /** Titles a word appeared in (an overestimate, never less: errors only make a word look more common). */
  wordTitles(word:string):number {return Math.min(...this.slots(word).map(i=>this.sketch[i]!));}
  titleCount():number {return this.titles.size;}

  /**
   * Record one downloaded file. Words are counted once per title (the first file seen for it); candidate lines
   * (the ones a credit or ad could be: short, near the edges or carrying a sign) are counted per distinct title.
   */
  learn(mediaId:string,allLines:readonly string[],candidates:readonly string[]):void {
    const title=digest(titleKey(mediaId)),now=Date.now();
    if(!this.titles.has(title)){
      const words=new Set<string>();for(const line of allLines)for(const w of wordsOf(normaliseLine(line)))words.add(w);
      for(const w of words)for(const i of this.slots(w))if(this.sketch[i]!<65535)this.sketch[i]!++;
      if(this.titles.size>=MAX_TITLES){const oldest=this.titles.keys().next().value;if(oldest)this.titles.delete(oldest);}
    }
    this.titles.delete(title);this.titles.set(title,now);
    for(const line of new Set(candidates.map(normaliseLine))){
      if(line.length<3||line.length>160||!/\p{L}/u.test(line)||isSoundOrRecap(line))continue;
      const entry=this.lines.get(line);
      if(entry){if(!entry.t.includes(title)&&entry.t.length<KEEP_TITLES)entry.t.push(title);entry.at=now;}
      else this.lines.set(line,{t:[title],at:now});
    }
    if(this.lines.size>MAX_LINES)this.prune();
    this.touch();
  }
  /** Lines seen in one title only go first, oldest first. */
  private prune():void {
    const single=[...this.lines].filter(([,e])=>e.t.length<2).sort((a,b)=>a[1].at-b[1].at);
    for(const [line] of single.slice(0,Math.max(this.lines.size-MAX_LINES*0.8,0)))this.lines.delete(line);
    if(this.lines.size>MAX_LINES)for(const [line] of [...this.lines].sort((a,b)=>a[1].at-b[1].at).slice(0,this.lines.size-MAX_LINES))this.lines.delete(line);
  }
  /** A line seen in MIN_TITLES unrelated titles that holds a word about as rare as the line itself. */
  learned(line:string):boolean {
    const entry=this.lines.get(normaliseLine(line));
    if(!entry||entry.t.length<MIN_TITLES||isSoundOrRecap(normaliseLine(line)))return false;
    const n=this.titles.size,seen=entry.t.length;
    return wordsOf(normaliseLine(line)).some(w=>{const c=this.wordTitles(w);return c<=Math.max(seen*2,seen+3)&&c<=n*RARE_SHARE;});
  }
  /**
   * The AI translator (an install's own key, already reading the whole file) answered this cue as an ad or credit
   * (skip "ad", see ai/provider.ts). Saved by line text for every later file. Sound tags and recaps never count.
   */
  aiAd(text:string):void {
    for(const raw of text.split('\n')){
      const line=normaliseLine(raw);
      if(line.length<3||line.length>160||!/\p{L}/u.test(line)||isSoundOrRecap(line))continue;
      const e=this.aiAds.get(line);
      if(e){e.n++;e.at=Date.now();this.aiAds.delete(line);this.aiAds.set(line,e);}
      else{
        if(this.aiAds.size>=MAX_AI_ADS){const oldest=this.aiAds.keys().next().value;if(oldest!==undefined)this.aiAds.delete(oldest);}
        this.aiAds.set(line,{n:1,at:Date.now()});
      }
    }
    this.touch();
  }
  /** The AI translator called this line an ad or credit before. */
  aiFlagged(line:string):boolean {const key=normaliseLine(line);return this.aiAds.has(key)&&!isSoundOrRecap(key);}
  /** AI-flagged lines, most flagged first (admin view). */
  aiList(limit=200):Array<{text:string;count:number;lastAt:number}> {
    return [...this.aiAds].sort((a,b)=>b[1].n-a[1].n||b[1].at-a[1].at).slice(0,limit).map(([text,e])=>({text,count:e.n,lastAt:e.at}));
  }
  /** Lines that scored close to the line, for the admin to look at; removed ones are kept too, to spot mistakes. */
  suspect(text:string,score:number,reasons:string[],removed:boolean):void {
    const key=normaliseLine(text).slice(0,160);if(!key)return;
    const s=this.suspects.get(key);
    if(s){s.count++;s.lastAt=Date.now();s.score=score;s.reasons=reasons;s.removed=removed;}
    else{
      if(this.suspects.size>=MAX_SUSPECTS){const low=[...this.suspects].sort((a,b)=>a[1].count-b[1].count||a[1].lastAt-b[1].lastAt)[0];if(low)this.suspects.delete(low[0]);}
      this.suspects.set(key,{text:text.replace(/\{[^{}]*\}|<[^<>]+>/g,'').trim().slice(0,160),score,reasons,count:1,lastAt:Date.now(),removed});
    }
    this.touch();
  }
  suspectList():Array<AdSuspect&{decision?:AdDecision}> {
    return [...this.suspects].sort((a,b)=>b[1].count-a[1].count||b[1].lastAt-a[1].lastAt).map(([key,s])=>{const d=this.manual.get(key)?.a;return d?{...s,decision:d}:s;});
  }
  /** The admin's decision for a line, if any (compared like every other line: no tags, marks or case). */
  decision(line:string):AdDecision|undefined {
    if(!this.manual.size&&!this.hub.size)return undefined;
    const key=normaliseLine(line);return this.manual.get(key)?.a??this.hub.get(key);
  }
  /** Replace the hub's list (a sharing server reads it every few hours). */
  setHubDecisions(list:ReadonlyArray<{text:unknown;decision:unknown}>):number {
    const next=new Map<string,AdDecision>();
    for(const row of list){if(next.size>=MAX_MANUAL)break;if(typeof row?.text!=='string'||(row.decision!=='block'&&row.decision!=='allow'))continue;
      const key=normaliseLine(row.text).slice(0,160);if(key.length>=3&&!isSoundOrRecap(key))next.set(key,row.decision);}
    this.hub=next;this.hubAt=Date.now();this.dirty=true;this.save();return next.size;
  }
  /** The hub's list as kept here, with this server's own decision when it differs (admin view). */
  hubList():Array<{text:string;decision:AdDecision;local?:AdDecision}> {
    return [...this.hub].map(([text,decision])=>{const local=this.manual.get(text)?.a;return local&&local!==decision?{text,decision,local}:{text,decision};});
  }
  hubUpdatedAt():number {return this.hubAt;}
  /**
   * What changed here after `since`, for the hub: lines the AI translator flagged, learned lines and this server's own
   * Block/Allow calls (never the hub's, never titles). Compared forms only: lower case, no tags or marks.
   */
  shareExport(since:number):AdShareBatch {
    const ai=[...this.aiAds].filter(([,e])=>e.at>since).sort((a,b)=>b[1].n-a[1].n).slice(0,AD_SHARE_BATCH).map(([text,e])=>({text,count:e.n}));
    const learned=[...this.lines].filter(([,e])=>e.at>since&&e.t.length>=MIN_TITLES).sort((a,b)=>b[1].t.length-a[1].t.length)
      .filter(([l])=>this.learned(l)).slice(0,AD_SHARE_BATCH).map(([text,e])=>({text,titles:e.t.length}));
    const decisions=[...this.manual].filter(([,e])=>e.at>since).slice(0,AD_SHARE_BATCH).map(([text,e])=>({text,decision:e.a}));
    return {ai,learned,decisions};
  }
  /** Block, allow or forget (clear) a line. Saved at once. Returns false for an empty or over-long line. */
  decide(text:string,decision:AdDecision|'clear'):boolean {
    const key=normaliseLine(String(text)).slice(0,160);if(!key)return false;
    if(decision==='clear')this.manual.delete(key);
    else{
      if(!this.manual.has(key)&&this.manual.size>=MAX_MANUAL)throw Error('Too many blocked and allowed lines (5,000)');
      this.manual.set(key,{a:decision,at:Date.now(),text:String(text).replace(/\{[^{}]*\}|<[^<>]+>/g,'').trim().slice(0,160)});
      // An allowed line also stops counting as an AI ad, so undoing the allow does not bring the AI flag back.
      if(decision==='allow')this.aiAds.delete(key);
    }
    const s=this.suspects.get(key);if(s)s.removed=decision==='block'||decision!=='allow'&&s.score>=3;
    this.dirty=true;this.save();return true;
  }
  /** Blocked and allowed lines, newest first (admin view). */
  manualList():Array<{text:string;key:string;decision:AdDecision;at:number}> {
    return [...this.manual].sort((a,b)=>b[1].at-a[1].at).map(([key,e])=>({text:e.text||key,key,decision:e.a,at:e.at}));
  }
  stats() {return {titles:this.titles.size,lines:this.lines.size,learned:[...this.lines.keys()].filter(l=>this.learned(l)).length,aiFlagged:this.aiAds.size,
    blocked:[...this.manual.values()].filter(e=>e.a==='block').length,allowed:[...this.manual.values()].filter(e=>e.a==='allow').length,fromHub:this.hub.size};}
  /** Lines judged learned right now, most titles first (admin view). */
  learnedList(limit=200):Array<{text:string;titles:number}> {
    return [...this.lines].filter(([,e])=>e.t.length>=MIN_TITLES).sort((a,b)=>b[1].t.length-a[1].t.length)
      .filter(([l])=>this.learned(l)).slice(0,limit).map(([text,e])=>({text,titles:e.t.length}));
  }

  private touch():void {
    this.dirty=true;
    if(this.dir&&!this.timer){this.timer=setTimeout(()=>{this.timer=undefined;this.save();},SAVE_MS);this.timer.unref?.();}
  }
  save():void {
    if(!this.dir||!this.dirty)return;
    try{
      mkdirSync(this.dir,{recursive:true});
      const file=join(this.dir,'state.json'),tmp=file+'.tmp';
      writeFileSync(tmp,JSON.stringify({v:1,titles:[...this.titles],lines:[...this.lines],suspects:[...this.suspects],aiAds:[...this.aiAds],manual:[...this.manual],hub:[...this.hub],hubAt:this.hubAt,
        sketch:Buffer.from(this.sketch.buffer,this.sketch.byteOffset,this.sketch.byteLength).toString('base64')}));
      renameSync(tmp,file);this.dirty=false;
    }catch(error){console.warn(JSON.stringify({event:'ad_memory_save_failed',error:String(error).slice(0,200)}));}
  }
  private load():void {
    const file=join(this.dir!,'state.json');if(!existsSync(file))return;
    try{
      const s=JSON.parse(readFileSync(file,'utf8'));if(s.v!==1)return;
      this.titles=new Map(s.titles);this.lines=new Map(s.lines);this.suspects=new Map(s.suspects);this.aiAds=new Map(Array.isArray(s.aiAds)?s.aiAds:[]);
      this.manual=new Map(Array.isArray(s.manual)?s.manual.filter((e:unknown)=>Array.isArray(e)&&typeof e[0]==='string'&&(e[1]?.a==='block'||e[1]?.a==='allow')):[]);
      this.hub=new Map(Array.isArray(s.hub)?s.hub.filter((e:unknown)=>Array.isArray(e)&&typeof e[0]==='string'&&(e[1]==='block'||e[1]==='allow')):[]);this.hubAt=Number(s.hubAt)||0;
      const b=Buffer.from(s.sketch,'base64');if(b.length===this.sketch.byteLength)this.sketch=new Uint16Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));
    }catch(error){console.warn(JSON.stringify({event:'ad_memory_load_failed',error:String(error).slice(0,200)}));}
  }
}

let shared=new AdMemory();
/** The process-wide memory; server start points it at the data folder. */
export function adMemory():AdMemory {return shared;}
export function openAdMemory(dir:string|undefined):AdMemory {shared=new AdMemory(dir);return shared;}
/** Tests: a fresh in-memory store. */
export function resetAdMemory():AdMemory {shared=new AdMemory();return shared;}
