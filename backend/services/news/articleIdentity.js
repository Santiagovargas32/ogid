import {createHash} from 'node:crypto';
import {canonicalizeArticleUrl} from './articleUrl.js';
export {canonicalizeArticleUrl};

const normalize=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const digest=value=>createHash('sha256').update(value).digest('hex');

// RSS GUIDs are opaque within a publisher, not global claims of authorship.
// Two queries can discover the same item. A search label is never its editor.
export function publisherScope(article={}){
  const resolution=article.publisherResolution;
  const candidate=normalize(article.publisherCandidate?.name || resolution?.candidateName || article.publisher || article.source?.publisher);
  const channel=normalize(article.sourceId||article.source?.sourceId||article.provenance?.sourceId);
  if(resolution?.reason==='conflicting-identities')return ['conflict',candidate,channel];
  if(article.publisherId&&resolution?.status==='resolved')return ['publisher',article.publisherId];
  const discovery=article.source?.type==='generated_search'||article.provenance?.sourceType==='generated_search';
  const label=normalize(article.sourceName||article.source?.name);
  if(candidate&&(!discovery||candidate!==label||article.publisherCandidate?.name))return ['candidate',candidate];
  if(discovery)return ['unknown-discovery',normalize(article.provenance?.queryProvider||article.provider)];
  return label?['candidate',label]:['source',channel||normalize(article.provider)];
}

export function guidDigest(value){
  const guid=typeof value==='string'?value.trim():'';
  return guid&&guid.length<=1024&&!/[\x00-\x1f<>]/.test(guid)?digest(guid):null;
}

// Date.parse normalizes some nonexistent days. Check the source calendar
// before applying any offset (the UTC day can legitimately be different).
function civilDateExists(raw) {
  const numeric=/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=$|T|\s)/i.exec(raw);
  const dayFirst=/\b(\d{1,2})[ -]+([a-z]{3,})[ -]+(\d{4})\b/i.exec(raw);
  const monthFirst=/\b([a-z]{3,})\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(raw);
  const us=/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(raw);
  const parts=numeric||dayFirst||monthFirst||us;
  if (!parts) return true;
  const months=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const year=Number(numeric?parts[1]:parts[3]);
  const month=numeric?Number(parts[2]):us?Number(parts[1]):months.indexOf(parts[dayFirst?2:1].slice(0,3).toLowerCase())+1;
  const day=Number(parts[numeric?3:dayFirst?1:2]);
  const leap=year%4===0 && (year%100!==0 || year%400===0);
  return day>=1 && day<=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][month-1];
}

// A supplied date may be in the future. Its evaluation is separate from the
// source value. Preserve offset and precision, never invent a reception date.
export function sourceDate(value){
  const raw=typeof value==='string'?value.trim():'';
  if(!raw||raw.length>128||!/^[-+\w:,./\s]+$/.test(raw))return null;
  const zone=raw.match(/(?:Z|UTC|GMT|[+-]\d\d:?\d\d|[ECMP][SD]T)$/i)?.[0]??null;
  const precision=/:\d\d\.\d+/.test(raw)?'fraction':/\d:\d\d:\d\d/.test(raw)?'second':/\d:\d\d/.test(raw)?'minute':'day';
  const time=civilDateExists(raw)?Date.parse(!zone&&precision!=='day'?raw.replace('T',' ')+' UTC':raw):NaN;
  return {raw,zone,precision,instant:Number.isFinite(time)?new Date(time).toISOString():null};
}

export function suppliedTime(article){
  const p=article.provenance;
  if(p?.publishedAtBasis==='updated'||String(p?.publishedAtQuality).startsWith('fallback-'))return null;
  if (p?.sourceDate?.raw) return sourceDate(p.sourceDate.raw)?.instant ?? null;
  return sourceDate(article.publishedAt)?.instant??null;
}

// A GUID is only a bridge between linked and unlinked observations with
// a named publisher and a corroborating source clock. Never use a query label.
export function guidWitness(article) {
  const guid=article.provenance?.guidHash||guidDigest(article.guid);
  const scope=publisherScope(article);
  const time=suppliedTime(article);
  if (!guid || !time || !['publisher','candidate'].includes(scope[0])) return null;
  return 'witness-'+digest(JSON.stringify([scope,guid,time]));
}

export function articleIdentity(article={}){
  const url=canonicalizeArticleUrl(article.url);
  const guid=article.provenance?.guidHash||guidDigest(article.guid);
  const seed=url?'url:'+url:JSON.stringify([publisherScope(article),
    guid?['guid',guid,suppliedTime(article),guidWitness(article)?null:normalize(article.title)]:['title',normalize(article.title),suppliedTime(article)]]);
  return 'news-'+digest(seed).slice(0,32);
}

export function publicationDate(value,now=Date.now()){
  if(!value)return {publishedAt:null,publishedAtQuality:'missing'};
  const date=sourceDate(value);
  if(!date?.instant)return {publishedAt:null,publishedAtQuality:'invalid'};
  if(date.precision==='day')return {publishedAt:null,publishedAtQuality:'day'};
  if(Date.parse(date.instant)>now+300_000)return {publishedAt:null,publishedAtQuality:'future'};
  return {publishedAt:date.instant,publishedAtQuality:'source'};
}
