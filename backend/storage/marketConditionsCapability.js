import {MarketConditionsService} from '../services/market/marketConditionsService.js';
import {getInstrumentById} from '../services/market/instrumentRegistry.js';
import {AppError} from '../utils/error.js';
import {stableHash} from '../utils/stableHash.js';
import {FrozenConditionCandles} from './frozenConditionCandles.js';

export const CONDITIONS_CAPABILITY = 'market-conditions-v1';

export function captureMarketConditionsContext(context = {}, {instrumentId} = {}) {
  const frozen = new Map((context.instruments || []).map(row=>[row.instrumentId,row]));
  const ids = [...new Set(context.selectedInstrumentIds || frozen.keys())];
  if(ids.length>50)throw new AppError("Universo de mercado demasiado grande.",400,"INVALID_INSTRUMENTS");
  const instruments=ids.map(id=>{
    const registered=getInstrumentById(id);
    const instrument=frozen.get(id) ?? registered;
    if(registered?.verificationStatus!=="verified" || instrument?.verificationStatus!=="verified") {
      throw new AppError("Instrumento no verificado.",400,"UNRESOLVED_INSTRUMENT");
    }
    // The writer validates identity but preserves the catalog revision captured
    // by the requester. Its registry can have a different identityRevision.
    return instrument;
  });
  if(instrumentId && !ids.includes(instrumentId)) {
    throw new AppError("Instrumento fuera del corte de mercado.",404,"INSTRUMENT_NOT_FOUND");
  }
  const awareness=context.awareness || context.snapshot?.awareness || {};
  const {mode='off',revision=0,recent=[],upcoming=[],sourceStatus=[]}=awareness;
  const {market={},insights=[],meta={}}=context.snapshot || {};
  return JSON.parse(JSON.stringify({
    instruments, awareness:{mode,revision,recent,upcoming,sourceStatus},
    snapshot:{market:{quotes:market.quotes || {},revision:market.revision ?? null,updatedAt:market.updatedAt ?? null},insights,
      meta:{lastRefreshAt:meta.lastRefreshAt || null,sourceMeta:meta.sourceMeta || {},dataQuality:meta.dataQuality || {}}},
    intradayMetrics:context.intradayMetrics || {},intradayCandlesEnabled:context.intradayCandlesEnabled===true
  }));
}

export async function calculateFrozenMarketConditions(runtime, job) {
  if(!runtime.analysisOnly || job?.capability!==CONDITIONS_CAPABILITY) {
    throw new AppError('Trabajo de mercado incompatible.',409,'ANALYSIS_JOB_STATE');
  }
  const {asOf,options,revisions,context}=job;
  const {windowMin,anchor,countries,instrumentId}=options;
  const coverageWindow=anchor==='last-close'?168:Math.max(1,windowMin/60);
  const corpus=await runtime.newsCorpus.readAnalytical({asOf,windowHours:coverageWindow,
    revisionWatermark:revisions.articleWatermark,awarenessMode:context.awareness.mode || 'off'});
  const snapshot={...context.snapshot,meta:{...context.snapshot.meta,newsArchiveRevision:revisions.news}};
  const candleStore=new FrozenConditionCandles(runtime.db,{watermark:revisions.candleWatermark});
  const market=new MarketConditionsService({candleStore,now:()=>new Date(asOf),intradayCandlesEnabled:context.intradayCandlesEnabled===true,
    stateManager:{getSnapshot:()=>snapshot,getMarketSignalCorpus:()=>corpus.marketSignalCorpus},
    awarenessService:{getSnapshot:()=>context.awareness},marketWatchlistService:{selectedInstruments:()=>context.instruments},
    intradayCandleService:{getMetrics:()=>context.intradayMetrics}});
  const result=market.getSnapshot({windowMin,anchor,countries});
  const {inputManifest:articles,...coverage}=corpus.meta;
  const inputManifest={articles,contextHash:stableHash(context),candleWatermark:revisions.candleWatermark};
  const symbols=instrumentId?result.symbols.filter(row=>row.instrumentId===instrumentId):result.symbols;
  return {...result,symbols,capability:CONDITIONS_CAPABILITY,filters:options,inputsAsOf:asOf,inputRevisions:revisions,
    inputHash:stableHash([CONDITIONS_CAPABILITY,options,asOf,revisions,inputManifest]),inputManifest,
    newsCoverage:{...coverage,revision:revisions.news},
    reproducibility:{articles:'immutable article revisions',candles:'immutable canonical 5min revisions',
      context:'captured in durable job',complete:!coverage.legacyAvailabilityCount&&!coverage.analysisTruncated,
      legacyAvailabilityCount:coverage.legacyAvailabilityCount}};
}
