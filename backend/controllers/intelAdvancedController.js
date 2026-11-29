import { parseCountries, parsePositiveInt } from "../utils/filters.js";
import { AppError } from "../utils/error.js";
import { BASELINE_COUNTRIES } from "../utils/countryCatalog.js";
import { getOperation, parseOperationQuery } from "../contracts/ogidOperations.js";
import { operatorBody } from "./researchController.js";

function mapResponse(data) {
  return {
    ok: true,
    data
  };
}

function requestOptions(req, res, {
  defaultCountries = null,
  alignAnomalyWindow = false,
  strictAdvancedContract = false
} = {}) {
  const config = res.app.locals.config;
  const countryDefaults = Array.isArray(defaultCountries) ? defaultCountries : config.watchlistCountries || [];
  if (strictAdvancedContract) {
    const requestedWindowHours = Number(req.query.windowHours ?? 24);
    const requestedActiveWindowHours = Number(req.query.activeWindowHours ?? requestedWindowHours);
    const requestedBaselineDays = Number(req.query.baselineDays ?? 7);
    if (!Number.isInteger(requestedWindowHours) || requestedWindowHours < 6 || requestedWindowHours > 48) {
      throw new AppError("windowHours must be an integer between 6 and 48.", 400, "INVALID_ADVANCED_WINDOW");
    }
    if (!Number.isInteger(requestedActiveWindowHours) || requestedActiveWindowHours !== requestedWindowHours) {
      throw new AppError("activeWindowHours must match windowHours for the shared advanced snapshot.", 400, "MISMATCHED_ADVANCED_WINDOW");
    }
    if (![7, 30].includes(requestedBaselineDays)) {
      throw new AppError("baselineDays must be 7 or 30.", 400, "INVALID_BASELINE_WINDOW");
    }
  }
  const windowHours = parsePositiveInt(req.query.windowHours, 24, { min: 6, max: 168 });
  const requestedBaselineDays = parsePositiveInt(req.query.baselineDays, 7, { min: 1, max: 30 });
  return {
    countries: parseCountries(req.query.countries, countryDefaults),
    force: req.query.force === "1" || req.query.force === "true",
    stored: (res.app.locals.business && !["1","true"].includes(req.query.force)) || req.query.stored === "1" || req.query.stored === "true",
    windowHours,
    maxEvents: parsePositiveInt(req.query.maxEvents, 450, { min: 50, max: 1000 }),
    activeWindowHours: parsePositiveInt(
      req.query.activeWindowHours,
      alignAnomalyWindow ? Math.min(48, windowHours) : 2,
      { min: 1, max: 48 }
    ),
    baselineDays: requestedBaselineDays
  };
}

async function advancedSnapshot(req, res, options = {}) {
  const input = requestOptions(req,res,options);
  const service = res.app.locals.advancedIntelligenceService;
  if (["1","true"].includes(req.query.stored)) {
    if (input.force) throw new AppError("stored and force are mutually exclusive.",400,"CONFLICTING_ADVANCED_MODE");
    if (!service.getStoredSnapshot) return {
      schemaVersion:'advanced-intelligence-snapshot-v1',generatedAt:null,
      lifecycle:{status:'unavailable',reason:'storage-unavailable',errorCode:'ANALYSIS_STORAGE_UNAVAILABLE',
        snapshotAvailable:false,jobId:null,asOf:null,stale:true,requiredRevision:null,calculatedRevision:null}
    };
    return service.getStoredSnapshot(input,options.countryOnly === true);
  }
  return service.getSnapshot(input);
}

export async function getAdvancedIntelligenceSnapshot(req, res) {
  res.json(mapResponse(await advancedSnapshot(req, res, {
    alignAnomalyWindow: true,
    strictAdvancedContract: true
  })));
}

export async function getCountryInstability(req, res) {
  const snapshot = await advancedSnapshot(req, res, { defaultCountries: [], countryOnly:true });
  if(!snapshot.generatedAt)return res.json(mapResponse(snapshot));
  const result = snapshot.countryInstability;
  res.json(
    mapResponse({
      generatedAt: snapshot.generatedAt,
      lifecycle: snapshot.lifecycle,
      ranking: result.ranking,
      countries: result.countries,
      window: snapshot.window,
      corpus: snapshot.corpus,
      quality: snapshot.quality,
      methodology: result.methodology
    })
  );
}

const countryCatalog = new Set(BASELINE_COUNTRIES.map(row=>row.iso2));
function countryCapabilityOptions({countries=[],windowHours=24}) {
  if(countries.some(country=>!countryCatalog.has(country))) {
    throw new AppError("País no disponible para la metodología.",400,"UNSUPPORTED_COUNTRY");
  }
  return {countries:[...countries].sort(),windowHours};
}

export async function getCountryCalculationResult(req,res) {
  let query;
  try {
    query=parseOperationQuery(req.query,getOperation("intel.country-instability.result"));
  } catch {
    throw new AppError("Filtros de país inválidos.",400,"INVALID_COUNTRY_FILTERS");
  }
  const options=countryCapabilityOptions(query);
  const service=res.app.locals.advancedIntelligenceService;
  if(!service.getCountryResult) {
    return res.json(mapResponse({schemaVersion:"country-instability-snapshot-v1",capability:"country-instability-v1",
      generatedAt:null,filters:{countries:options.countries},lifecycle:{status:"unavailable",reason:"storage-unavailable",
        errorCode:"ANALYSIS_STORAGE_UNAVAILABLE",snapshotAvailable:false,jobId:null,asOf:null,
        stale:true,requiredRevision:null,calculatedRevision:null}}));
  }
  res.json(mapResponse(await service.getCountryResult(options)));
}

export async function requestCountryCalculation(req,res) {
  const {requestId,...input}=operatorBody(req,"intel.country-instability.request");
  const options=countryCapabilityOptions(input);
  const service=res.app.locals.advancedIntelligenceService;
  if(!service.requestCountry)throw new AppError("Almacenamiento de análisis no disponible.",503,"ANALYSIS_STORAGE_UNAVAILABLE");
  const result=await service.requestCountry({requestId,...options});
  res.status(["queued","running"].includes(result.status)?202:200).json(mapResponse(result));
}

export async function getHotspotsV2(req, res) {
  const snapshot = await advancedSnapshot(req, res, { defaultCountries: [] });
  if(!snapshot.generatedAt)return res.json(mapResponse(snapshot));
  res.json(
    mapResponse({
      generatedAt: snapshot.generatedAt,
      lifecycle: snapshot.lifecycle,
      hotspots: snapshot.hotspots,
      eventCount: snapshot.corpus.eventCount,
      window: snapshot.window,
      corpus: snapshot.corpus,
      quality: snapshot.quality,
      methodology: snapshot.methodology
    })
  );
}

export async function getIntelAnomalies(req, res) {
  const snapshot = await advancedSnapshot(req, res, { defaultCountries: [] });
  if(!snapshot.generatedAt)return res.json(mapResponse(snapshot));
  res.json(mapResponse({
    ...snapshot.anomalies,
    generatedAt: snapshot.generatedAt,
      lifecycle: snapshot.lifecycle,
    corpus: snapshot.corpus,
    quality: snapshot.quality,
    methodology: snapshot.methodology.anomaly
  }));
}

export async function getAdvancedJobStatus(req,res){
  const jobId=String(req.query.jobId||'');
  if(!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId))throw new AppError('jobId requerido.',400,'INVALID_ANALYSIS_JOB');
  if(res.app.locals.storageManager?.state==='disabled')throw new AppError('Trabajo desconocido.',404,'ANALYSIS_JOB_UNKNOWN');
  res.json({ok:true,data:await res.app.locals.storageManager.request('runtime.load',{kind:'advanced-job',options:{jobId}})});
}
