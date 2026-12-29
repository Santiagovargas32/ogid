import {computeCountryInstability} from '../services/intel/countryInstabilityService.js';
import {params} from './researchController.js';

import {newsFreshness,NEWS_FRESHNESS_POLICY} from '../services/news/newsFreshness.js';

// Signals refer to a publication, not a confirmed event. Only the first
// material version, observed and published in this session, is eligible.
export function publicationNotice(row,startedAt,now) {
  const published=Date.parse(row.publishedAt),seen=Date.parse(row.archiveFirstSeenAt);
  if(!startedAt || row.provider!=='rss' || row.dataMode!=='observed' || row.synthetic ||
    row.publicationStatus==='withdrawn' || row.contentRevision!==1 || row.publishedAtQuality!=='source' ||
    !(startedAt<published && published<=seen && seen<=now && now-published<=NEWS_FRESHNESS_POLICY.publicationMs))
    return null;
  if(row.classification?.modality && row.classification.modality!=='reported')return null;
  return ['critical','elevated'].includes(row.threatLevel)?'priority':'new';
}

export async function getAggregateNews(req,res) {
  const {force,stored,...query}=req.query;
  const input=params({query},'news.aggregate');
  const data=await res.app.locals.business.news.getFeed({...input,rssOnly:true});
  res.json({ok:true,data});
}

export async function getNews(req,res) {
  const {config,business}=req.app.locals;
  const query={...req.query};
  if (query.includeOlder==='1') query.includeOlder='true';
  if (query.includeOlder==='0') query.includeOlder='false';
  const input=params({query},'intel.news');
  if (input.countries?.includes('ALL')) input.countries=[];
  const displayLimit=config.news.displayLimit;
  const archive=input.q || input.includeOlder || input.page>1 || input.windowHours;
  if (!archive) input.limit=Math.min(displayLimit,input.limit??displayLimit);
  const {news,meta}=await business.news.getLiveFeed(input);
  const {countries,meta:current}=req.app.locals.stateManager.getSnapshot();
  const now=Date.now();
  const radar=config.radarStartedAt && !archive;
  const freshness=radar?newsFreshness({...meta,lastSuccessfulCheckAt:current.corpus?.lastSuccessfulCheckAt},now):undefined;
  const items=radar?news.map(({leadImageUrl,imageUrl,urlToImage,...row})=>({...row,notice:publicationNotice(row,config.radarStartedAt,now)})):news;
  const readMeta={newsRead:{...meta,freshness,displayLimit,limit:input.limit}};
  if(config.news.lightRadar){
    return res.json({ok:true,data:{news:items,meta:readMeta}});
  }
  const ranking=news.length?computeCountryInstability({snapshot:{countries},articles:news}).ranking:[];
  const metrics={countries,ranking,anomalies:req.app.locals.signalCorrelator.getAnomalies()};
  res.json({ok:true,data:{news:items,metrics,meta:readMeta}});
}

export async function getAwareness(req,res) {
  const {business,config}=req.app.locals;
  const filters=params(req,'awareness');
  const radar=req.app.locals.radarAwareness;
  const data=radar?radar.snapshot(filters):await business.awareness.getSnapshot({filters,mode:config.awareness.mode,publicView:true});
  res.json({ok:true,data});
}
