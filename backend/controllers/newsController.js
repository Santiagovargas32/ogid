import {computeCountryInstability} from '../services/intel/countryInstabilityService.js';
import {params} from './researchController.js';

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
  const {countries}=req.app.locals.stateManager.getSnapshot();
  const ranking=news.length?computeCountryInstability({snapshot:{countries},articles:news}).ranking:[];
  const metrics={countries,ranking,anomalies:req.app.locals.signalCorrelator.getAnomalies()};
  res.json({ok:true,data:{news,metrics,meta:{newsRead:{...meta,displayLimit,limit:input.limit}}}});
}

export async function getAwareness(req,res) {
  const {business,config}=req.app.locals;
  const filters=params(req,'awareness');
  const data=await business.awareness.getSnapshot({filters,mode:config.awareness.mode,publicView:true});
  res.json({ok:true,data});
}
