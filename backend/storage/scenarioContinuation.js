import {randomUUID} from 'node:crypto';
import {CycleContinuations} from './cycleContinuations.js';
import {stableHash} from '../utils/stableHash.js';
import {AppError} from '../utils/error.js';
import {readMeta} from './sqlRepositories.js';
import {eventIndexView} from './eventIndex.js';
import {getInstrumentById} from '../services/market/instrumentRegistry.js';
import {RESEARCH_AWARENESS_SCOPE} from './researchAwarenessContinuation.js';

const scope = 'research:scenarios';
const phase = 'scenario-evaluation';
const framePhase = 'scenario-inputs';
const staging = 'scenario-evaluation-input';
const transient = new Set(['STORAGE_RESOURCE_PRESSURE','STORAGE_OUTCOME_UNKNOWN','STORAGE_BACKPRESSURE',
  'STORAGE_NOT_READY','STORAGE_WORKER_FAILED','STORAGE_QUERIES_UNAVAILABLE','STORAGE_READ_TIMEOUT',
  'STORAGE_CONTINUATION_BUSY','CONTINUATION_SCOPE_BUSY','SCENARIO_AWARENESS_PENDING']);

function mismatch() {
  throw new AppError('Evaluación de escenarios incompatible.',409,'CONTINUATION_EFFECT_MISMATCH');
}
function busy() {
  return new AppError('Evaluación de escenarios en curso.',503,'STORAGE_CONTINUATION_BUSY');
}

export const scenarioFrameId = (sourceFrame,instrumentIds) => 'scenario-frame-' + stableHash([sourceFrame,instrumentIds]);

function frameRevisions(db,instrumentIds,policy) {
  const instruments=[...new Set([...instrumentIds,...(policy.benchmarkInstrumentId ? [policy.benchmarkInstrumentId] : [])])];
  // The writer and reader may expose different bookkeeping revisions for the
  // same registry entries. Bind the definitions used by the calculation.
  const catalog=stableHash(instruments.map(id=>{
    const {identityRevision,...instrument}=getInstrumentById(id) || {};
    return instrument;
  }));
  return {
    research:readMeta(db,'research.revision',0),
    candleWatermark:db.prepare('SELECT coalesce(max(rowid),0) FROM candle_revisions').pluck().get(),
    eventIndex:eventIndexView(db).generation,
    catalog
  };
}

export function stageScenarioFrame(runtime,{sourceFrame,instrumentIds,awarenessJob}) {
  if (!Array.isArray(instrumentIds) || instrumentIds.length>50 || new Set(instrumentIds).size!==instrumentIds.length ||
      instrumentIds.some(id=>getInstrumentById(id)?.verificationStatus!=='verified') ||
      !Number.isFinite(Date.parse(sourceFrame?.cutAt))) mismatch();
  const {db}=runtime;
  const policy={...runtime.services.scenarios.policy};
  const input={version:1,sourceFrame,instrumentIds,policy,at:sourceFrame.cutAt,
    methodVersion:policy.methodVersion,revisions:frameRevisions(db,instrumentIds,policy),
    precedingAwarenessJobId:awarenessJob?.status==='pending' ? awarenessJob.jobId : null};
  return new CycleContinuations(db).admit({
    jobId:scenarioFrameId(sourceFrame,instrumentIds),scope,phase:framePhase,input
  });
}

function scenarioFrameRevision(db,input) {
  let expected=input.revisions;
  if (input.precedingAwarenessJobId) {
    const awareness=new CycleContinuations(db).get({jobId:input.precedingAwarenessJobId});
    if (awareness.scope!==RESEARCH_AWARENESS_SCOPE) mismatch();
    if (awareness.status==='pending') {
      throw new AppError('La selección previa de Awareness está pendiente.',503,'SCENARIO_AWARENESS_PENDING');
    }
    if (awareness.input.researchContinuous!==true || awareness.input.researchStart!==expected.research ||
        !Number.isSafeInteger(awareness.input.researchEnd)) return null;
    expected={...expected,research:awareness.input.researchEnd};
  }
  const present=frameRevisions(db,input.instrumentIds,input.policy);
  return stableHash(present)===stableHash(expected) ? present : null;
}

export function readScenarioFrame(runtime,input) {
  const revision=scenarioFrameRevision(runtime.db,input);
  const prepared=revision && runtime.services.scenarios.prepare({instrumentIds:input.instrumentIds},{at:input.at,policy:input.policy});
  return {prepared,revision};
}

function supersededFrame(runtime,ledger,job,auth,transitionId) {
  const result={changes:0,asOf:job.input.at,methodVersion:job.input.methodVersion,status:'superseded',
    reason:'scenario-input-revisions-changed'};
  if (job.phase===phase) runtime.db.prepare('DELETE FROM runtime_snapshots WHERE kind=?').run(staging);
  return ledger.advance({...auth,phase:job.phase,input:{...job.input,result},complete:true,transitionId});
}

export function commitScenarioFrame(runtime,{auth,prepared,revision}) {
  const {db}=runtime;
  const ledger=new CycleContinuations(db), transitionId=framePhase+'-'+auth.cursor;
  return db.transaction(()=>{
    const job=ledger.get(auth);
    if (job.scope!==scope || !job.input.sourceFrame) mismatch();
    if (job.lastTransition?.id===transitionId) {
      return ledger.advance({...auth,phase:job.phase,input:job.input,complete:job.status==='complete',transitionId});
    }
    ledger.assertOwner({descriptor:job},auth);
    if (job.phase!==framePhase || job.status!=='pending' || job.cursor!==auth.cursor) mismatch();
    const current=scenarioFrameRevision(db,job.input);
    if (!current || stableHash(current)!==stableHash(revision)) {
      return supersededFrame(runtime,ledger,job,auth,transitionId);
    }
    if (prepared?.at!==job.input.at || stableHash(prepared.policy)!==stableHash(job.input.policy) ||
        !Array.isArray(prepared.contexts) || prepared.contexts.length!==job.input.instrumentIds.length ||
        prepared.contexts.some((context,index)=>context.ctx?.instrumentId!==job.input.instrumentIds[index])) mismatch();
    runtime.save(staging,{jobId:job.jobId,prepared});
    return ledger.advance({...auth,phase,input:{...job.input,count:prepared.contexts.length,preparedHash:stableHash(prepared)},
      complete:false,transitionId});
  }).immediate();
}

export function stageScenarios(runtime, {jobId, prepared}) {
  if (!Number.isFinite(Date.parse(prepared?.at)) || !prepared.policy?.methodVersion ||
      !Array.isArray(prepared.contexts) || prepared.contexts.length > 50) mismatch();
  const {db} = runtime;
  const ledger = new CycleContinuations(db);
  const descriptor = {version:1, at:prepared.at, methodVersion:prepared.policy.methodVersion,
    count:prepared.contexts.length, preparedHash:stableHash(prepared)};
  return db.transaction(() => {
    const exists = db.prepare('SELECT 1 FROM acquisition_jobs WHERE job_id=?').get(jobId);
    const job = ledger.admit({jobId, scope, phase, input:descriptor});
    if (!exists) runtime.save(staging,{jobId,prepared});
    return job;
  }).immediate();
}

export function applyScenarios(runtime, auth) {
  const {db} = runtime;
  const {alerts,scenarios} = runtime.services;
  const ledger = new CycleContinuations(db);
  const transitionId = 'scenario-evaluation-' + auth.cursor;
  let touched = false;
  try {
    return db.transaction(() => {
      const job = ledger.get(auth);
      if (job.scope!==scope || job.phase!==phase || job.input.version!==1) mismatch();
      if (job.lastTransition?.id===transitionId) {
        return ledger.advance({...auth,phase,input:job.input,complete:true,transitionId});
      }
      ledger.assertOwner({descriptor:job},auth);
      if (job.status!=='pending' || job.cursor!==auth.cursor) mismatch();
      const staged = runtime.load(staging);
      if (staged?.jobId!==job.jobId || stableHash(staged.prepared)!==job.input.preparedHash) mismatch();
      if (job.input.sourceFrame && !scenarioFrameRevision(db,job.input)) {
        return supersededFrame(runtime,ledger,job,auth,transitionId);
      }

      touched = true;
      const result = scenarios.applyPrepared(staged.prepared);
      db.prepare('DELETE FROM runtime_snapshots WHERE kind=?').run(staging);
      db.prepare("INSERT INTO pipeline_runs VALUES(?,'research',?,?,'healthy',?,NULL)")
        .run(job.jobId,staged.prepared.at,new Date().toISOString(),JSON.stringify({changed:result.changes}));
      return ledger.advance({...auth,phase,input:{...job.input,result},complete:true,transitionId});
    }).immediate();
  } catch (error) {
    // The nested alert transaction may already have updated its in-memory view.
    if (touched) {
      try { alerts.reload(); } catch (reloadError) { error.reloadError=reloadError; }
    }
    throw error;
  }
}

export class ScenarioContinuation {
  constructor(manager) {
    this.manager = manager;
    this.owner = randomUUID();
  }

  pending() {
    return this.manager.request('continuation.scope',{scope});
  }

  run(options, readOptions) {
    const key = stableHash(options);
    if (this.active) return this.active.key===key ? this.active.task : Promise.reject(busy());
    return this.start(key, async () => {
      const retry = this.prepared;
      const recovered = await this.resumePending();
      if (retry && retry.key===key) return recovered.input.result;

      const prepared = await this.manager.analysisManager.request('scenarios.prepare',options,readOptions);
      const intent = {jobId:'scenario-eval-'+randomUUID(),prepared,key};
      this.prepared = intent;
      return (await this.finish(intent)).input.result;
    });
  }

  recover() {
    return this.active?.task || this.start(null, () => this.resumePending());
  }

  resumeFrame(jobId) {
    if (this.active) return this.active.key===jobId ? this.active.task : Promise.reject(busy());
    return this.start(jobId,()=>this.apply(jobId));
  }

  remove(remove) {
    if (this.active) return Promise.reject(busy());
    return this.start(null, async () => {
      await this.resumePending();
      return remove();
    });
  }

  start(key, work) {
    const task = work().then(receipt => {
      this.deferred = false;
      return receipt;
    }).catch(error => {
      this.deferred = transient.has(error.code);
      if (!this.deferred) this.prepared = null;
      throw error;
    }).finally(() => { this.active=null; });
    this.active = {key,task};
    return task;
  }

  async resumePending() {
    const pending = await this.pending();
    let receipt = pending && await this.apply(pending.jobId);
    if (this.prepared) {
      receipt = receipt?.jobId===this.prepared.jobId ? receipt : await this.finish(this.prepared);
      this.prepared = null;
    }
    this.deferred = false;
    return receipt;
  }

  async finish({jobId,prepared}) {
    const staged = await this.manager.request('continuation.scenarioStage',{jobId,prepared});
    const receipt = staged.status==='complete' ? staged : await this.apply(jobId);
    this.prepared = null;
    this.deferred = false;
    return receipt;
  }

  async confirm(operation,input,auth,step) {
    try {
      return await this.manager.request(operation,input);
    } catch (error) {
      if (error.code!=='STORAGE_OUTCOME_UNKNOWN') throw error;
      let saved;
      try { saved=await this.manager.request('continuation.get',{jobId:auth.jobId}); }
      catch (lookup) { error.receiptLookupCode=lookup.code; }
      if (saved?.scope===scope && saved.fence===auth.fence && saved.lastTransition?.id===step+'-'+auth.cursor) return saved;
      throw error;
    }
  }

  async apply(jobId) {
    let job = await this.manager.request('continuation.claim',{jobId,owner:this.owner});
    if (!job) {
      const saved=await this.manager.request('continuation.get',{jobId});
      if (saved.scope===scope && saved.status==='complete') return saved;
      throw busy();
    }
    const authFor = value => ({jobId,owner:this.owner,fence:value.fence,cursor:value.cursor});
    if (job.phase===framePhase) {
      const auth=authFor(job);
      const timer=setInterval(()=>this.manager.request('continuation.renew',auth).catch(()=>{}),20000);
      timer.unref();
      try {
        const prepared=await this.manager.analysisManager.request('scenarios.prepare',{frame:job.input});
        job=await this.confirm('continuation.scenarioFramePrepare',{auth,...prepared},auth,framePhase);
      } finally { clearInterval(timer); }
      if (job.status==='complete') return job;
    }
    const auth=authFor(job);
    return this.confirm('continuation.scenarioApply',auth,auth,phase);
  }

  async shutdownReport() {
    await this.active?.task.catch(()=>{});
    const rows = [];
    const unacknowledged = this.prepared?.jobId;
    try {
      const job = await this.pending();
      if (job) rows.push({domain:'research',phase:job.phase,jobId:job.jobId,cursor:job.cursor,durable:true});
      if (unacknowledged && unacknowledged!==job?.jobId) {
        try { await this.manager.request('continuation.get',{jobId:unacknowledged}); }
        catch (error) {
          if (error.code!=='CONTINUATION_UNKNOWN') throw error;
          rows.push({domain:'research',phase,jobId:unacknowledged,verification:'unconfirmed',durable:false});
        }
      }
    } catch (error) {
      rows.push({domain:'research',phase,jobId:unacknowledged,verification:'unknown',durable:false,code:error.code});
    }
    return rows;
  }
}
