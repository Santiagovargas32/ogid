// Internal execution descriptors complement the public API contracts. Routing,
// timeout semantics and worker enforcement must consume the same descriptor.
import {boundedNewsSearch} from './newsSearchRead.js';
import {boundedDomainPage} from './storageReadPages.js';
const queries = {
  situations:['list','detail','revisions','changes','status'],
  admin:['history','historyRevision'], sources:['status','holdings'], history:['get','coverage','coverageState','coverageStates','repairPlan'], imports:['datasets','datasetsPage'],
  news:['search','getItem','getHistory','coverage','getFeed','getLiveFeed','sourceAssessments','sourceAssessment','sourceCoverage','sourceDossiers','sourceDossier','sourceDossierDrafts','sourceDossierDraft','comparisons','comparison','comparisonClaim','comparisonChanges'],
  candles:['query','latest','has','hasCandle','coverageSummary'], awareness:['getSnapshot'], events:['search']
};
const analysis = new Set(['market','technical','indicators','conditions','advanced','map','coupling','portfolio']);
const controls = new Set(['heartbeat','cancel','interruptClaim','cancelAcknowledged','progress','state','publish','link','expireLeases','control']);
// Indexed, bounded authorization checks are prerequisites for cancellation
// and SSE recovery. They need the same reserved lane as lease/run control.
const controlReads = new Set(['runControl','deviceAuth','sessionAccess']);
// Panel metadata has bounded pagination and does not hydrate a news corpus.
// Creating a session or recording a request is a journal commit, not inference.
const boundedAgentReads = new Set(['sessions','messages','alerts','workerHealth','analysisSnapshotAccess']);
// Frozen pages and individual results retain normal-pressure admission, but
// do not wait for an unrelated CPU calculation's global heavy reservation.
const payloadAgentReads = new Set(['run','evidence','evidenceChunk','clusters','analysisDetail','analysisSections']);
const conversationJournal = new Set(['sessionCreate','requestAgent']);
// Small provider-series calculations use bounded SQL candle pages.
// They must remain usable while the analytical worker owns a long corpus job.
// Weekly aggregation, imported files and benchmark joins keep normal admission.
// Derived persistence still goes through the writer RPC: this is not pureRead.
function boundedTechnicalRead(input) {
  if(input.service!=='technical'||input.method!=='get'||!Array.isArray(input.args)||input.args.length!==1)return false;
  const query=input.args[0];
  if(!query||typeof query!=='object'||Array.isArray(query))return false;
  const limit=query.limit??500;
  return Number.isSafeInteger(limit)&&limit>=1&&limit<=500&&
    ['1day','1h','30min','15min','5min'].includes(query.interval??'1day')&&
    query.datasetId==null&&query.benchmarkInstrumentId==null;
}
export function storageOperationContract(operation,input={}) {
  if(operation==='demo.news')return {role:'queries',pureRead:true,workClass:'read',resourceClass:'bounded-read',effects:'read-only',acquisition:false};
  if(operation==='storage.verify')return {role:'queries',pureRead:true,workClass:'maintenance',resourceClass:'maintenance',effects:'read-only',acquisition:false};
  if(operation==='runtime.load' && ['advanced-stored','country-stored','conditions-stored'].includes(input.kind)) {
    return {role:'queries',pureRead:true,workClass:'read',resourceClass:'payload',effects:'read-only',acquisition:false};
  }
  if(operation==='runtime.load' && input.kind==='market-presentation-current'){
    return {role:'queries',pureRead:true,workClass:'read',resourceClass:input.options?.withFrame===false?'bounded-read':'payload',effects:'read-only',acquisition:false};
  }
  if(['snapshot.countryPrepare','snapshot.marketConditionsPrepare'].includes(operation))return {role:'writer',pureRead:false,workClass:'commit',resourceClass:'commit',effects:'may-commit',acquisition:false};
  if(['snapshot.countryCalculate','snapshot.marketConditionsCalculate'].includes(operation))return {role:'analysis',pureRead:false,workClass:'calculation',resourceClass:'heavy',effects:'may-commit',acquisition:false};
  if(operation.startsWith('continuation.')){
    const pureRead=['continuation.get','continuation.pending','continuation.scope'].includes(operation);
    return {role:pureRead?'queries':'writer',pureRead,workClass:pureRead?'read':'commit',resourceClass:pureRead?(operation==='continuation.pending'?'payload':'bounded-read'):['continuation.admit','continuation.pollReserve','continuation.marketQuoteReserve','continuation.financialAdmit','continuation.researchAwarenessAdmit'].includes(operation)?'acquisition':'commit',effects:pureRead?'read-only':'may-commit',acquisition:false};
  }
  const acquisition=['news.collect','news.supplemental','rss.fetch'].includes(operation) || operation==='domain.call' &&
    (input.service==='rss' && input.method==='refresh' || ['sources','history'].includes(input.service) && input.method==='run');
  const controlRead=['agent.call','agent.read'].includes(operation)&&controlReads.has(input.method);
  const boundedAgentRead=['agent.call','agent.read'].includes(operation)&&boundedAgentReads.has(input.method);
  const payloadAgentRead=['agent.call','agent.read'].includes(operation)&&payloadAgentReads.has(input.method);
  const journal=operation==='agent.call'&&conversationJournal.has(input.method);
  const technicalRead=operation==='domain.call'&&boundedTechnicalRead(input);
  const newsPageRead=operation==='domain.call'&&boundedNewsSearch(input);
  const domainPageRead=operation==='domain.call'&&boundedDomainPage(input);
  const pureRead=controlRead||boundedAgentRead||payloadAgentRead||['market.persist.pending','market.persist.status','market.project.pending','market.project.status','agent.read','scenarios.prepare','runtime.load','storage.status'].includes(operation) ||
    operation==='domain.call' && Boolean(queries[input.service]?.includes(input.method));
  let role='writer';
  if(pureRead)role=operation==='scenarios.prepare'?'analysis':'queries';
  if(technicalRead)role='queries';
  if(operation==='storage.status')role='writer';
  if(operation==='runtime.load' && !['awareness','maintenance-inputs','dashboard-analysis','advanced-job','market-publication-receipt'].includes(input.kind))role='writer';
  if(operation==='agent.snapshot' || operation==='domain.call' && !technicalRead && (analysis.has(input.service) || input.service==='forecasts' && input.method==='evaluate' || input.service==='news' && input.method==='getProjection'))role='analysis';
  if(operation==='market.project.calculate')role='analysis';
  const domainControl=operation==='domain.call'&&(input.service==='sources'&&input.method==='stop'||input.service==='history'&&input.method==='cancel');
  const workClass=controlRead?'control':['snapshot.renew','snapshot.fail'].includes(operation)||domainControl?'control':operation==='agent.call' && controls.has(input.method)?'control':
    // Journal pages are bounded business commits. Waiting for every acquisition
    // workflow to end would starve them while RSS releases the writer for I/O.
    // Expired snapshot recovery likewise updates at most 64 indexed jobs.
    journal||operation==='snapshot.recover'||operation==='agent.call'&&input.method==='alertSync'?'commit':
    ['domain.indexPage','storage.checkpoint','storage.verify','storage.import'].includes(operation) || operation==='domain.call' && input.service==='news' && input.method==='enrichEditorialPage'?'maintenance':
    acquisition?'acquisition':['market.persist.admit','market.persist.page','market.project.fail','market.project.reconcile','analysis.persist','runtime.save','pipeline.record'].includes(operation)?'commit':pureRead?'read':'calculation';
  const cheapRead=boundedAgentRead||operation==='runtime.load'&&input.kind==='market-publication-receipt'||['storage.status','market.persist.status','market.persist.pending','market.project.status','market.project.pending'].includes(operation)||operation==='agent.read'&&input.method==='status'||operation==='domain.call'&&(input.service==='situations'&&input.method==='status');
  const resourceClass=workClass==='control'?'control':operation==='market.persist.admit'?'acquisition':journal||operation==='market.persist.page'||operation==='agent.call'&&input.method==='alertSync'?'journal':
    workClass==='commit'?'commit':cheapRead?'bounded-read':operation==='runtime.load'&&!['maintenance-inputs','dashboard-analysis','provider-quota','ai','awareness','rss-canonical','rss'].includes(input.kind)?'payload':payloadAgentRead||technicalRead||newsPageRead||domainPageRead?'payload':workClass==='maintenance'?'maintenance':acquisition?'acquisition':'heavy';
  return {role,pureRead,workClass,resourceClass,effects:pureRead?'read-only':acquisition?'acquisition-and-commit':'may-commit',acquisition};
}
