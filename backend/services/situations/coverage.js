const DAY=86400000;
export const COVERAGE_METHOD='situation-coverage-v1';

// A page is an attributed sample. Multiple revisions can belong to the same
// publication, and different publishers need not be independent.
export function coverageSample(rows,partial=false){
  const publishers=new Set(),origins=new Set(),publications=new Set();
  const denials=[],reports=[],resolutions=[];
  let visible=0;
  for(const row of rows){
    if(row.publicationStatus==='withdrawn'||row.verification==='needs-review'||!row.title)continue;
    visible++;
    const ref=row.sourceChange;
    if(ref?.sourceId)publications.add(JSON.stringify([ref.stream,ref.sourceId]));
    const publisher=row.publisherId||row.officialSourceId,origin=row.originChainId||row.editorial?.originId;
    if(publisher)publishers.add(publisher);
    if(origin)origins.add(origin);
    if(row.modality==='negated'||row.editorial?.stage==='denied')denials.push(row.sequence);
    else if(row.editorialChange==='resolved')resolutions.push(row.sequence);
    else if(row.modality==='reported'&&(!row.editorial||['reported','adopted','in_force','released'].includes(row.editorial.stage)))reports.push(row.sequence);
  }
  return {methodVersion:COVERAGE_METHOD,partial,visible,publications:publications.size,identifiedPublishers:publishers.size,
    documentedOrigins:origins.size,independentOrigins:null,reports,denials,resolutions};
}

// Only windows with separately established source coverage can support a
// comparison. The caller must supply reviewed event identities, never counts
// of headlines or model scores. Historical windows end before the current one.
export function compareWindows(current,history=[]){
  const allowed=window=>window && [6,24].includes(window.hours) && window.cohort &&
    Number.isFinite(window.end) && window.coverage>=0.8 && window.coverage<=1 &&
    !window.gap && Array.isArray(window.events);
  const result={methodVersion:COVERAGE_METHOD,direction:'insufficient',comparable:0,minimum:14,
    minimumCoverage:0.8,windowHours:current?.hours??null,reason:'coverage-unknown'};
  if(!allowed(current))return result;
  const span=current.hours*3600000;
  const windows=new Map();
  for(const entry of history){
    if(!allowed(entry)||entry.cohort!==current.cohort||entry.hours!==current.hours||
      entry.end>current.end-span||entry.end<current.end-28*DAY||(current.end-entry.end)%DAY!==0)continue;
    windows.set(entry.end,entry);
  }
  result.comparable=windows.size;
  if(windows.size<result.minimum)return {...result,reason:'insufficient-history'};
  function changes(window){
    const rising=new Set(),falling=new Set();
    for(const event of window.events){
      if(!event.id||event.supported!==true||!event.evidence||
        !(event.at>window.end-span&&event.at<=window.end)||event.withdrawn)continue;
      if(event.transition==='escalation')rising.add(event.id);
      if(event.transition==='resolution')falling.add(event.id);
    }
    return {rising:rising.size,falling:falling.size};
  }
  const {rising,falling}=changes(current);
  const prior=[...windows.values()].map(changes).map(x=>x.rising).sort((a,b)=>a-b);
  const reference=prior[Math.floor(prior.length/2)];
  const base={...result,rising,falling,reference};
  if(rising&&falling)return {...base,direction:'mixed',reason:'opposed-material-changes'};
  if(falling)return {...base,direction:'decrease',reason:'documented-resolution'};
  if(rising>reference)return {...base,direction:'increase',reason:'more-supported-events'};
  if(rising===reference)return {...base,direction:'stable',reason:'matching-supported-count'};
  return {...base,reason:'no-documented-resolution'};
}

export function assessHistory(items,partial){
  const sample=coverageSample(items,partial);
  // A page cannot establish the health of the expected channels. Retain the
  // factual transitions even when the trend must be withheld.
  return {sample,trend:compareWindows(null)};
}
