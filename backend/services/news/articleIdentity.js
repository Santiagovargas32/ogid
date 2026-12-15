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

// A supplied date may be in the future. Its evaluation is separate from the
// source value. Preserve offset and precision, never invent a reception date.
export function sourceDate(value){
  const raw=typeof value==='string'?value.trim():'';
  if(!raw||raw.length>128||!/^[-+\w:,./\s]+$/.test(raw))return null;
  const zone=raw.match(/(?:Z|UTC|GMT|[+-]\d\d:?\d\d|[ECMP][SD]T)$/i)?.[0]??null;
  const precision=/:\d\d\.\d+/.test(raw)?'fraction':/\d:\d\d:\d\d/.test(raw)?'second':/\d:\d\d/.test(raw)?'minute':'day';
  const time=Date.parse(!zone&&precision!=='day'?raw.replace('T',' ')+' UTC':raw);
  return Number.isFinite(time)?{raw,zone,precision,instant:new Date(time).toISOString()}:null;
}

export function suppliedTime(article){
  const p=article.provenance;
  if(p?.publishedAtBasis==='updated'||String(p?.publishedAtQuality).startsWith('fallback-'))return null;
  return p?.sourceDate?.instant??sourceDate(article.publishedAt)?.instant??null;
}

export function articleIdentity(article={}){
  const url=canonicalizeArticleUrl(article.url);
  const guid=article.provenance?.guidHash||guidDigest(article.guid);
  const seed=url?'url:'+url:JSON.stringify([publisherScope(article),
    guid?['guid',guid]:['title',normalize(article.title),suppliedTime(article)]]);
  return 'news-'+digest(seed).slice(0,32);
}

export function publicationDate(value,now=Date.now()){
  if(!value)return {publishedAt:null,publishedAtQuality:'missing'};
  const date=sourceDate(value);
  if(!date)return {publishedAt:null,publishedAtQuality:'invalid'};
  if(Date.parse(date.instant)>now+300_000)return {publishedAt:null,publishedAtQuality:'future'};
  return {publishedAt:date.instant,publishedAtQuality:'source'};
}
