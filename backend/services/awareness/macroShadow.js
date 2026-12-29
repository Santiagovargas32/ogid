import {getAwarenessSource} from './awarenessCatalog.js';
import {canonicalizeArticleUrl} from '../news/articleUrl.js';
import {editorialClaim} from '../news/editorialClaim.js';

const channel=id=>getAwarenessSource('awareness-'+id);
const regulator=(id,host,path)=>({
  sourceId:'awareness-'+id+'-releases',name:id.toUpperCase(),adapter:'regulator-html',
  url:'https://'+host+path,articlePath:path+'/',kind:'regulatory_release',domains:['regulatory'],
  minPollIntervalMs:900000,timezone:'America/New_York'
});

// A separate allowlist. No generated searches, credentials or issuer universe.
export const macroChannels=Object.freeze([
  channel('fed-calendar'),channel('fed-calendar-next'),channel('fed-releases'),
  {...channel('fed-releases'),sourceId:'awareness-fed-monetary',name:'Federal Reserve Monetary Policy',
    url:'https://www.federalreserve.gov/feeds/press_monetary.xml'},
  ...['calendar','cpi','empsit','ppi','jolts','eci'].map(id=>channel('bls-'+id)),
  {...channel('bea-schedule'),sourceId:'awareness-bea-ics',adapter:'ics',
    url:'https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics'},
  regulator('sec','www.sec.gov','/newsroom/press-releases'),
  regulator('cftc','www.cftc.gov','/PressRoom/PressReleases')
].map(source=>{
  const hostname=new URL(source.url).hostname;
  return Object.freeze({...source,hostname,role:'official',official:true,admissionState:'shadow',
    enabled:true,priority:5,adaptivePollIntervalMs:null,macroShadow:true,
    rssItemAllowedHosts:[hostname,hostname.replace(/^www\./,'')],requireSourceTimestamp:true});
}));
const ids=new Set(macroChannels.map(s=>s.sourceId));
export const isMacroShadow=id=>ids.has(id);

export function rotationProgress(feeds,statuses,since){
  // The original macro pilot measures one full rotation of its reference cohort.
  feeds=feeds.filter(feed=>!feed.regional);
  const required=new Set(feeds.map(f=>f.sourceId));
  if(!since||required.size!==45||feeds.length!==45)return 0;
  const seen=new Set();
  for(const s of statuses||[]){
    if(required.has(s.sourceId)&&s.enabled&&s.healthStatus==='healthy'&&
      Date.parse(s.lastSuccessfulCheckAt)>=since&&Date.parse(s.lastCommittedAt)>=since)seen.add(s.sourceId);
  }
  return seen.size;
}

// Retain both receipts. Deduplicate only the private view of the same official
// release, preserving separate calendar occurrences and recurring BLS URLs.
export function macroSummary(store){
  const sources=macroChannels.map(({sourceId})=>{
    const row=store.sourceStatuses.get(sourceId);
    return {sourceId,status:row?.status||'waiting',checkedAt:row?.lastPoll?.completedAt??null,
      outcome:row?.lastPoll?.outcome??null,httpStatus:row?.httpStatus??null,parsed:row?.lastPoll?.parsed??0};
  });
  const seen=new Set();
  let duplicates=0,calendar=0,publications=0,bitcoinMentions=0,macroContext=0,cancelled=0;
  for(const e of store.events.values()){
    const id=e.source?.sourceId;
    if(!ids.has(id))continue;
    const link=canonicalizeArticleUrl(e.canonicalUrl);
    const key=e.publishedAt&&link?link+'|'+e.publishedAt:e.eventId;
    if(seen.has(key)){duplicates++;continue;}
    seen.add(key);
    if(e.status==='cancelled'){cancelled++;continue;}
    if(e.status==='scheduled')calendar++;else publications++;
    if(/\b(bitcoin|btc|btcusdt)\b/i.test(e.title))bitcoinMentions++;
    else if(e.domains?.includes('macro')||editorialClaim(e)?.btcScope==='context')macroContext++;
  }
  return {sources,unique:seen.size,calendar,publications,cancelled,duplicates,bitcoinMentions,macroContext};
}
