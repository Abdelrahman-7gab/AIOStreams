/*
 * From SubSyncer (github.com/0-nj/SubSyncer, src/verify/line-retime.ts and the within-a-second check of src/verify/video-timing.ts at f17299798b55),
 * MIT License, Copyright (c) 2026 Arham Anwaar: see LICENSE beside this file.
 * Changed: retimeSubtitle and its import left out (this server applies the plan itself); withinOneSecond added.
 */
export interface CueInterval { start: number; end: number }
/**
 * Step-wise retiming for subtitles that drift in steps (e.g. ad-break gaps). A Viterbi pass over
 * nearby line pairings keeps only long, consistent levels, which chance matches cannot form.
 */
export interface RetimeSegment {from:number;delta:number}
/** `rate` (default 1) scales subtitle time before each stretch's delta: a 25 fps file with ad gaps on a 23.976 video. */
export interface RetimePlan {segments:RetimeSegment[];matched:number;rate?:number}
export interface RetimeOptions {
 /** Frame-rate ratio applied to the subtitle before planning. */
 rate?:number;
 /** Line spans of the subtitle and the reference (seconds); without them a line lasts until the next, at most 2.5 s. */
 cues?:readonly CueInterval[];
 referenceCues?:readonly CueInterval[];
}

/** Bound the Viterbi pass; real subtitles have a few thousand lines. */
export const MAX_RETIME_CUES=5000;
/** minMatched: a translation merges and splits lines, so even a synced Arabic file has only ~45–60% of its starts
 *  within 0.3 s of an English line (a wrong episode or show: ~10%). The plan is only a proposal: lineRetimePlan
 *  accepts it only when the retimed file is within a second of every trusted track, in every third, beating chance. */
const LIMITS={maxDelta:30,earliest:-120,latest:180,tolerance:.3,jumpCost:6,unmatchedCost:1,minSegmentLines:15,minMatched:.35,maxSegments:12,maxRawSegments:60,candidates:12,
 levelMargin:.1,minSegmentFit:.3,chanceShifts:[-8,-5,-3,3,5,8]};

/** Speech spans compared on a 0.5 s grid. A window of lines is matched by where its pattern of speech and silence
 *  correlates with the reference, which a translation keeps when it merges or splits lines (starts alone do not). */
const SPAN={bin:.5,window:40,step:20,coarse:2,minCorr:.3,peaks:2,maxOutside:.4,cluster:.4,minWindows:2,maxLevels:24,refineTolerance:.75,minRefined:8};
type Span=[number,number];
function spansFor(starts:number[],cues:readonly CueInterval[]|undefined,rate:number):Span[]{
 const valid=(cues??[]).filter(c=>Number.isFinite(c.start)&&Number.isFinite(c.end)&&c.start>=0&&c.end>c.start);
 if(valid.length>=starts.length*.5)return valid.map(c=>[c.start*rate,c.end*rate] as Span).sort((a,b)=>a[0]-b[0]);
 return starts.map((t,i)=>{const next=starts[i+1];return [t*rate,(next!==undefined&&next>t?Math.min(next,t+2.5):t+2.5)*rate] as Span;});
}
function speechGrid(spans:Span[]):Float32Array{
 const end=spans.reduce((m,s)=>Math.max(m,s[1]),0),grid=new Float32Array(Math.ceil(end/SPAN.bin)+2);
 for(const [a,b] of spans){
  for(let k=Math.floor(a/SPAN.bin);k*SPAN.bin<b&&k<grid.length;k++){
   const lo=Math.max(a,k*SPAN.bin),hi=Math.min(b,(k+1)*SPAN.bin);
   if(hi>lo)grid[k]=Math.min(1,grid[k]!+(hi-lo)/SPAN.bin);
  }
 }
 return grid;
}
function nearestIn(sorted:number[],t:number):number{
 let lo=0,hi=sorted.length;while(lo<hi){const mid=(lo+hi)>>1;if(sorted[mid]!<t)lo=mid+1;else hi=mid;}
 const a=sorted[lo-1],b=sorted[lo];
 return a===undefined?b!:b===undefined?a:t-a<=b-t?a:b;
}
/**
 * Levels (reference − subtitle) that whole windows of lines sit at, from -120 s to +180 s: far beyond the nearest-line
 * candidates, as when a recap or a long ad break was cut. A level counts only when two windows (half-overlapping) agree.
 */
export function spanLevels(sub:number[],ref:number[],subSpans:Span[],refSpans:Span[]):number[]{
 const subGrid=speechGrid(subSpans),refGrid=speechGrid(refSpans),found:Array<{level:number;window:number}>=[];
 const refPairs=new Float32Array(refGrid.length);for(let j=0;j<refGrid.length;j++)refPairs[j]=refGrid[j]!+(j+1<refGrid.length?refGrid[j+1]!:0);
 const minShift=Math.round(LIMITS.earliest/SPAN.bin),maxShift=Math.round(LIMITS.latest/SPAN.bin);
 for(let w=0,start=0;start<subSpans.length;w++,start+=SPAN.step){
  const lines=subSpans.slice(start,start+SPAN.window);
  if(lines.length<SPAN.window/2&&start>0)break;
  const from=Math.max(0,Math.floor(lines[0]![0]/SPAN.bin)-4),to=Math.min(subGrid.length-1,Math.ceil(lines.at(-1)![1]/SPAN.bin)+4),len=to-from+1;
  if(len<20)continue;
  let mean=0;for(let k=from;k<=to;k++)mean+=subGrid[k]!;mean/=len;
  const centred=new Float32Array(len);let norm=0;
  for(let k=0;k<len;k++){const v=subGrid[from+k]!-mean;centred[k]=v;norm+=v*v;}
  if(norm<1e-4)continue;norm=Math.sqrt(norm);
  const maxOutside=Math.floor(len*SPAN.maxOutside);
  // Reference bins outside the grid count as silence; loops stay inside the arrays (out-of-range reads are slow).
  const corr=(shift:number):number=>{
   const r0=from+shift;if(r0< -maxOutside||r0+len>refGrid.length+maxOutside)return -1;
   const lo=Math.max(0,-r0),hi=Math.min(len,refGrid.length-r0);
   let dot=0,sum=0,sum2=0;
   for(let k=lo;k<hi;k++){const r=refGrid[r0+k]!;sum+=r;sum2+=r*r;dot+=centred[k]!*r;}
   const variance=sum2-sum*sum/len;
   return variance<1e-4?-1:dot/(norm*Math.sqrt(variance));
  };
  // Coarse scan on a 1 s grid (pairs of bins), then the best peaks are refined bin by bin.
  const half=len>>1,coarse=new Float32Array(half);let coarseNorm=0,coarseMean=0;
  for(let k=0;k<half;k++){coarse[k]=subGrid[from+2*k]!+subGrid[from+2*k+1]!;coarseMean+=coarse[k]!;}
  coarseMean/=half;for(let k=0;k<half;k++){coarse[k]=coarse[k]!-coarseMean;coarseNorm+=coarse[k]!*coarse[k]!;}
  coarseNorm=Math.sqrt(coarseNorm);
  const coarseCorr=(shift:number):number=>{
   const r0=from+shift;if(coarseNorm<1e-4||r0< -maxOutside||r0+len>refGrid.length+maxOutside)return -1;
   const lo=Math.max(0,Math.ceil(-r0/2)),hi=Math.min(half,Math.floor((refPairs.length-r0+1)/2));
   let dot=0,sum=0,sum2=0;
   for(let k=lo;k<hi;k++){const r=refPairs[r0+2*k]!;sum+=r;sum2+=r*r;dot+=coarse[k]!*r;}
   const variance=sum2-sum*sum/half;
   return variance<1e-4?-1:dot/(coarseNorm*Math.sqrt(variance));
  };
  const scored:Array<{shift:number;corr:number}>=[];
  for(let shift=minShift;shift<=maxShift;shift+=SPAN.coarse)scored.push({shift,corr:coarseCorr(shift)});
  scored.sort((a,b)=>b.corr-a.corr);
  const peaks:Array<{shift:number;corr:number}>=[];
  for(const c of scored.slice(0,SPAN.peaks*4)){
   if(peaks.length>=SPAN.peaks)break;
   if(peaks.some(p=>Math.abs(p.shift-c.shift)<4))continue;
   let best={shift:c.shift,corr:-1};for(let shift=c.shift-2;shift<=c.shift+2;shift++){const v=corr(shift);if(v>best.corr)best={shift,corr:v};}
   if(best.corr>=SPAN.minCorr)peaks.push(best);
  }
  // Each peak is refined to the exact level by the window's own line starts.
  const first=sub.findIndex(t=>t>=lines[0]![0]-1e-6),starts=sub.slice(first<0?sub.length:first,(first<0?sub.length:first)+lines.length);
  for(const p of peaks){
   const guess=p.shift*SPAN.bin,deltas:number[]=[];
   for(const t of starts){const r=nearestIn(ref,t+guess);if(Math.abs(r-t-guess)<=SPAN.refineTolerance)deltas.push(r-t);}
   if(deltas.length<SPAN.minRefined)continue;
   deltas.sort((a,b)=>a-b);found.push({level:deltas[deltas.length>>1]!,window:w});
  }
 }
 found.sort((a,b)=>a.level-b.level);
 const groups:Array<{levels:number[];windows:Set<number>}>=[];
 for(const f of found){
  const last=groups.at(-1);
  if(last&&f.level-last.levels.at(-1)!<=SPAN.cluster){last.levels.push(f.level);last.windows.add(f.window);}
  else groups.push({levels:[f.level],windows:new Set([f.window])});
 }
 return groups.filter(g=>g.windows.size>=SPAN.minWindows).sort((a,b)=>b.windows.size-a.windows.size).slice(0,SPAN.maxLevels).map(g=>g.levels[g.levels.length>>1]!);
}

/** Gaps only push later lines later; backwards-running lines mean a different cut, not drift. */
export function planLineRetime(subtitle:number[],reference:number[],options:RetimeOptions={}):RetimePlan|null{
 if(subtitle.length<50||reference.length<50||subtitle.length>MAX_RETIME_CUES||reference.length>MAX_RETIME_CUES)return null;
 for(let i=1;i<subtitle.length;i++)if(subtitle[i]!<subtitle[i-1]!-.5)return null;
 const rate=options.rate??1;
 if(!Number.isFinite(rate)||rate<=0)return null;
 const original=[...subtitle].sort((a,b)=>a-b),sub=original.map(t=>t*rate),ref=[...reference].sort((a,b)=>a-b);
 const levels=spanLevels(sub,ref,spansFor(original,options.cues,rate),spansFor(ref,options.referenceCues,1));
 // Candidate deltas: reference starts within the maximum delta, nearest first, after any far window level that
 // has a reference start near this line.
 const cands:number[][]=[];let lo=0;
 for(const t of sub){
  while(lo<ref.length&&ref[lo]!<t-LIMITS.maxDelta)lo++;
  const near:number[]=[];for(let k=lo;k<ref.length&&ref[k]!<=t+LIMITS.maxDelta;k++)near.push(ref[k]!-t);
  near.sort((a,b)=>Math.abs(a)-Math.abs(b));
  const far:number[]=[];
  for(const level of levels){const r=nearestIn(ref,t+level),d=r-t;if(Math.abs(d-level)<=LIMITS.tolerance*2&&far.every(f=>Math.abs(f-d)>1e-3))far.push(d);}
  cands.push([...far,...near.slice(0,LIMITS.candidates*4).filter(d=>far.every(f=>Math.abs(f-d)>1e-3))]);
 }
 // States per line: one per candidate delta, plus "unmatched" carrying the previous level.
 type State={cost:number;delta:number;matched:boolean;prev:number;jumps:number};
 let rows:State[][]=[];
 rows.push([...cands[0]!.map(d=>({cost:0,delta:d,matched:true,prev:-1,jumps:0})),{cost:LIMITS.unmatchedCost,delta:0,matched:false,prev:-1,jumps:0}]);
 for(let i=1;i<sub.length;i++){
  const prev=rows[i-1]!,row:State[]=[];
  const best=(delta:number,matched:boolean)=>{
   let pick:State|undefined;
   for(const [p,s] of prev.entries()){
    const same=Math.abs(s.delta-delta)<=LIMITS.tolerance;
    const cost=s.cost+(matched?0:LIMITS.unmatchedCost)+(same?Math.abs(s.delta-delta)*.5:LIMITS.jumpCost);
    if(!pick||cost<pick.cost)pick={cost,delta:matched?delta:s.delta,matched,prev:p,jumps:s.jumps+(same?0:1)};
   }
   return pick!;
  };
  for(const d of cands[i]!)row.push(best(d,true));
  // Unmatched keeps each previous level (cheapest carrier per level). One carrier for the whole row let only the
  // cheapest level through a line with no counterpart, so a new level, having just paid for its jump, died at
  // the first merged or split line of a translation and steps were found late or not at all.
  const carried=new Map<number,State>();
  for(const [p,s] of prev.entries()){
   const cost=s.cost+LIMITS.unmatchedCost,have=carried.get(s.delta);
   if(!have||cost<have.cost)carried.set(s.delta,{cost,delta:s.delta,matched:false,prev:p,jumps:s.jumps});
  }
  row.push(...carried.values());
  // Keep the cheapest states; the path cannot need more than this many alternatives.
  rows.push(row.sort((a,b)=>a.cost-b.cost).slice(0,LIMITS.candidates*4));
 }
 // Backtrack.
 let at=rows.at(-1)!.reduce((m,s,k,all)=>s.cost<all[m]!.cost?k:m,0);
 const path:Array<{delta:number;matched:boolean}>=new Array(sub.length);
 for(let i=sub.length-1;i>=0;i--){const s=rows[i]![at]!;path[i]={delta:s.delta,matched:s.matched};at=s.prev;}
 const matched=path.filter(p=>p.matched).length/sub.length;
 if(matched<LIMITS.minMatched)return null;
 // Split into stretches at level changes; each stretch's level is its median matched delta.
 // Deltas stay sorted as they arrive, so the running median costs no re-sort per line.
 const segments:Array<{start:number;end:number;deltas:number[]}>=[];
 const insert=(sorted:number[],value:number)=>{let lo=0,hi=sorted.length;while(lo<hi){const mid=(lo+hi)>>1;if(sorted[mid]!<=value)lo=mid+1;else hi=mid;}sorted.splice(lo,0,value);};
 const level=(sorted:number[])=>sorted.length?sorted[sorted.length>>1]!:undefined;
 for(let i=0;i<sub.length;i++){
  const last=segments.at(-1);
  const current=last?level(last.deltas):undefined;
  if(last&&(!path[i]!.matched||current===undefined||Math.abs(path[i]!.delta-current)<=LIMITS.tolerance)){last.end=i;if(path[i]!.matched)insert(last.deltas,path[i]!.delta);}
  else segments.push({start:i,end:i,deltas:path[i]!.matched?[path[i]!.delta]:[]});
  if(segments.length>LIMITS.maxRawSegments)return null;
 }
 // A few lines at a level of their own between two long stretches are mostly merged or split translation lines
 // (a level a few tenths off), not a real edit: fold each short stretch into the neighbour whose level is
 // closest, then join neighbours that now share a level. A real ad-break step lasts far longer than 15 lines.
 const merge=(a:number,b:number)=>{
  const x=segments[a]!,y=segments[b]!,deltas=[...x.deltas,...y.deltas].sort((p,q)=>p-q);
  segments.splice(Math.min(a,b),2,{start:Math.min(x.start,y.start),end:Math.max(x.end,y.end),deltas});
 };
 const size=(s:{start:number;end:number})=>s.end-s.start+1;
 for(;;){
  let shortest=-1;
  for(const [k,s] of segments.entries())if((size(s)<LIMITS.minSegmentLines||!s.deltas.length)&&(shortest<0||size(s)<size(segments[shortest]!)))shortest=k;
  if(shortest<0||segments.length<2)break;
  const own=level(segments[shortest]!.deltas);
  // No level on either side (no matched line): the longer neighbour takes it.
  const distance=(k:number)=>{
   if(k<0||k>=segments.length)return Infinity;
   const other=level(segments[k]!.deltas);
   return own===undefined||other===undefined?1e9-size(segments[k]!):Math.abs(other-own);
  };
  merge(shortest,distance(shortest-1)<=distance(shortest+1)?shortest-1:shortest+1);
 }
 const join=()=>{for(let k=1;k<segments.length;)if(Math.abs(level(segments[k]!.deltas)!-level(segments[k-1]!.deltas)!)<=LIMITS.tolerance)merge(k-1,k);else k++;};
 join();
 if(segments.some(s=>!s.deltas.length))return null;
 // Share of a stretch's lines with a reference start within tolerance once moved by `delta`.
 const fit=(s:{start:number;end:number},delta:number)=>{
  let hits=0;
  for(let i=s.start;i<=s.end;i++){
   const t=sub[i]!+delta;let lo=0,hi=ref.length;
   while(lo<hi){const mid=(lo+hi)>>1;if(ref[mid]!<t-LIMITS.tolerance)lo=mid+1;else hi=mid;}
   if(lo<ref.length&&ref[lo]!<=t+LIMITS.tolerance)hits++;
  }
  return hits/size(s);
 };
 // A level of its own must be earned: a stretch whose lines fit a neighbour's level about as well joins that
 // neighbour (with few lines on a line, chance can line up a run at a level seconds off), and every stretch must
 // fit its level well beyond chance shifts of it, or there is no plan.
 for(let changed=true;changed&&segments.length>1;){
  changed=false;
  for(let k=0;k<segments.length;k++){
   const s=segments[k]!,own=fit(s,level(s.deltas)!);
   const options=[k-1,k+1].filter(n=>n>=0&&n<segments.length).map(n=>({n,fit:fit(s,level(segments[n]!.deltas)!)})).sort((a,b)=>b.fit-a.fit);
   if(options[0]&&options[0].fit>=own-LIMITS.levelMargin){merge(k,options[0].n);join();changed=true;break;}
  }
 }
 for(const s of segments){
  const at=level(s.deltas)!,own=fit(s,at),chance=Math.max(...LIMITS.chanceShifts.map(shift=>fit(s,at+shift)));
  if(own<LIMITS.minSegmentFit||own<chance*2)return null;
 }
 if(segments.length>LIMITS.maxSegments)return null;
 if(segments.some(s=>size(s)<LIMITS.minSegmentLines||!s.deltas.length))return null;
 const plan=segments.map(s=>({from:original[s.start]!,delta:level(s.deltas)!}));
 if(rate===1&&plan.every(s=>Math.abs(s.delta)<.3))return null; // already in sync; nothing to retime
 if(plan.some(s=>s.delta<LIMITS.earliest||s.delta>LIMITS.latest))return null;
 return {segments:plan,matched,...(rate!==1?{rate}:{})};
}

function segmentAt(plan:RetimePlan,time:number):number{
 let at=0;for(const [k,s] of plan.segments.entries()){if(time>=s.from-1e-6)at=k;else break;}
 return at;
}
export function retimeAt(plan:RetimePlan,time:number):number{
 return time*(plan.rate??1)+plan.segments[segmentAt(plan,time)]!.delta;
}
export function retimeTimeline(timeline:number[],plan:RetimePlan):number[]{return timeline.map(t=>retimeAt(plan,t));}

const WITHIN_SECOND={tolerance:1,share:.82,third:.8,margin:.2,chanceGap:.5,chanceShifts:[-13,-8,-5,-3,3,5,8,13]};
function shareWithin(timeline:number[],track:number[],shift:number,tolerance=WITHIN_SECOND.tolerance,rate=1):number{
 let j=0,hits=0;
 for(const start of timeline){const t=start*rate+shift;while(j<track.length&&track[j]!<t-tolerance)j++;if(j<track.length&&Math.abs(track[j]!-t)<=tolerance)hits++;}
 return timeline.length?hits/timeline.length:0;
}
export function withinOneSecond(timeline:number[],track:number[]):boolean{
 if(timeline.length<50||track.length<50)return false;
 const sorted=[...timeline].sort((a,b)=>a-b),third=Math.floor(sorted.length/3);
 const share=shareWithin(sorted,track,0);
 if(share<WITHIN_SECOND.share)return false;
 if([0,1,2].some(i=>shareWithin(sorted.slice(i*third,(i+1)*third),track,0)<WITHIN_SECOND.third))return false;
 const chance=Math.max(...WITHIN_SECOND.chanceShifts.map(shift=>shareWithin(sorted,track,shift)));
 return share-chance>=WITHIN_SECOND.margin||(share-chance)/(1-chance)>=WITHIN_SECOND.chanceGap;
}
