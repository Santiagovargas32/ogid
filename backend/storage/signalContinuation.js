import {randomUUID} from 'node:crypto';
import {stableHash} from '../utils/stableHash.js';
import {AppError} from '../utils/error.js';
import {validateMeasurement} from '../services/intel/signalCorrelator.js';
import {CycleContinuations} from './cycleContinuations.js';
import {storeNewsContext} from './sqlNewsArchive.js';
import {admitResearchAwareness} from './researchAwarenessContinuation.js';
import {scenarioFrameId,stageScenarioFrame} from './scenarioContinuation.js';

const domains = ['news','market'];
const phase = 'signal-measurement';
const scope = domain => 'signals:' + domain;
const staging = domain => 'signal-pending:' + domain;

function mismatch() {
  throw new AppError('Medición de señales incompatible.',409,'CONTINUATION_EFFECT_MISMATCH');
}

export function stageSignal(runtime, {jobId,domain,measurement,sourceFrame=null,newsContext=null,researchAwareness=null,
  scenarioInstruments=null}) {
  validateMeasurement(measurement);
  if (!domains.includes(domain) || !measurement.cutAt) mismatch();
  if (sourceFrame && (domain !== 'news' || sourceFrame.cutAt !== measurement.cutAt ||
      !Number.isSafeInteger(sourceFrame.archiveRevision) || sourceFrame.archiveRevision < 0 ||
      !/^[a-f0-9]{64}$/.test(sourceFrame.inputHash) ||
      Object.keys(sourceFrame).length !== (newsContext ? 4 : 3))) mismatch();
  if (Boolean(newsContext)!==Boolean(sourceFrame?.contextHash) ||
      newsContext && (newsContext.observedAt!==measurement.cutAt || newsContext.dataAsOf!==measurement.cutAt ||
        newsContext.bucket!==measurement.cutAt.slice(0,13) ||
        stableHash(newsContext)!==sourceFrame.contextHash)) mismatch();
  if (researchAwareness && (!newsContext || researchAwareness.observedAt!==measurement.cutAt)) mismatch();
  if (scenarioInstruments!==null && (!newsContext || !Array.isArray(scenarioInstruments))) mismatch();
  const {db} = runtime;
  const ledger = new CycleContinuations(db);
  const input = {version:1, domain, cutAt:measurement.cutAt, measurementHash:stableHash(measurement),
    ...(sourceFrame ? {sourceFrame} : {})};
  return db.transaction(() => {
    const exists = db.prepare('SELECT 1 FROM acquisition_jobs WHERE job_id=?').get(jobId);
    const previous=exists ? ledger.get({jobId}).input : null;
    let awarenessJob;
    if (researchAwareness) {
      if (exists && !previous.researchAwareness) mismatch();
      if (!exists) awarenessJob=admitResearchAwareness(db,researchAwareness);
      const researchJobId = previous?.researchAwareness.jobId || awarenessJob.jobId;
      input.researchAwareness = {jobId:researchJobId,selectionHash:stableHash(researchAwareness)};
    }
    if (scenarioInstruments!==null) {
      if (exists && !previous.scenarioFrame) mismatch();
      const scenario=exists ? previous.scenarioFrame : stageScenarioFrame(runtime,{
        sourceFrame,instrumentIds:scenarioInstruments,awarenessJob
      });
      input.scenarioFrame={jobId:scenario.jobId,selectionHash:stableHash(scenarioInstruments)};
    }
    const job = ledger.admit({jobId, scope:scope(domain), phase, input});
    if (!exists) {
      if(newsContext)storeNewsContext(db,newsContext);
      runtime.save(staging(domain),{jobId,measurement});
    }
    return job;
  }).immediate();
}

export function applySignal(runtime, auth) {
  const {db} = runtime;
  const ledger = new CycleContinuations(db);
  const target = runtime.services.signals;
  let before = null;
  try {
    return db.transaction(() => {
      const job = ledger.get(auth), {domain,measurementHash} = job.input;
      if (job.phase !== phase || job.input.version !== 1 || !domains.includes(domain) || job.scope !== scope(domain)) mismatch();
      const transitionId = 'signal-measurement-' + auth.cursor;
      if (job.lastTransition?.id === transitionId) {
        return ledger.advance({...auth,phase,input:job.input,complete:true,transitionId});
      }
      ledger.assertOwner({descriptor:job},auth);
      if (auth.cursor !== job.cursor || job.status !== 'pending') mismatch();
      const staged = runtime.load(staging(domain));
      if (staged?.jobId !== job.jobId || stableHash(staged.measurement) !== measurementHash) mismatch();
      before = structuredClone(target.history);
      const startedAt = new Date().toISOString();
      const outcome = runtime.recordSignalMeasurement(target,staged.measurement);
      const counts = outcome === 'superseded' ? {discarded:1} : {processed:1};
      db.prepare("INSERT INTO pipeline_runs VALUES(?,'signals',?,?,'healthy',?,NULL)")
        .run(job.jobId,startedAt,new Date().toISOString(),JSON.stringify(counts));
      db.prepare('DELETE FROM runtime_snapshots WHERE kind=?').run(staging(domain));
      return ledger.advance({...auth,phase,input:{...job.input,outcome},complete:true,transitionId});
    }).immediate();
  } catch (error) {
    if (before) {
      target.history = before;
      target.invalidatePersistenceCache();
    }
    throw error;
  }
}

export class SignalContinuation {
  constructor(manager) {
    Object.assign(this,{manager, owner:randomUUID(), memory:new Map(), active:new Map()});
  }

  pending(domain) {
    return this.manager.request('continuation.scope',{scope:scope(domain)});
  }

  async unconfirmed(domain, pendingJobId) {
    const intent = this.memory.get(domain);
    if (!intent || intent.jobId === pendingJobId) return null;
    try { await this.manager.request('continuation.get',{jobId:intent.jobId}); }
    catch (error) {
      if (error.code !== 'CONTINUATION_UNKNOWN') throw error;
      return {jobId:intent.jobId,researchAwarenessJobId:intent.researchAwareness?.jobId ?? null,
        scenarioJobId:intent.scenarioInstruments ? scenarioFrameId(intent.sourceFrame,intent.scenarioInstruments) : null};
    }
    return null;
  }

  async recover(domain) {
    const job = await this.pending(domain);
    return job ? this.apply(job.jobId) : null;
  }

  run(domain, capture) {
    return this.schedule(domain,capture(),null,true);
  }

  admitNews(measurement, sourceFrame, newsContext, researchAwareness, scenarioInstruments) {
    return this.schedule('news',measurement,sourceFrame,false,newsContext,researchAwareness,scenarioInstruments);
  }

  async schedule(domain,measurement,sourceFrame,confirm,newsContext=null,researchAwareness=null,scenarioInstruments=null) {
    const inputs = sourceFrame ? [phase,domain,measurement,sourceFrame] : [phase,domain,measurement];
    if (researchAwareness) inputs.push(stableHash(researchAwareness));
    if (scenarioInstruments) inputs.push({scenarioInstruments});
    const intent = {jobId:'signal-' + stableHash(inputs),domain,measurement,sourceFrame,
      ...(newsContext ? {newsContext} : {}),...(researchAwareness ? {researchAwareness} : {}),
      ...(scenarioInstruments ? {scenarioInstruments} : {})};
    const active = this.active.get(domain);
    if (active) {
      if (active.jobId === intent.jobId && active.confirm===confirm) return active.task;
      throw new AppError('Medición en curso.',409,'CONTINUATION_SCOPE_BUSY');
    }
    const task = this.resumeAndStage(intent,confirm);
    this.active.set(domain,{jobId:intent.jobId,task,confirm});
    try { return await task; }
    finally { this.active.delete(domain); }
  }

  async resumeAndStage(intent, confirm) {
    const previous = this.memory.get(intent.domain);
    if (previous && previous.jobId !== intent.jobId) await this.finish(previous);
    return this.finish(intent,confirm);
  }

  async finish(intent, confirm=true) {
    const {domain,jobId} = intent;
    this.memory.set(domain,intent);
    try {
      const pending = await this.pending(domain);
      if (pending) {
        const resumed = pending.jobId===jobId && !confirm ? pending : await this.apply(pending.jobId);
        if (resumed.jobId===jobId) {
          this.memory.delete(domain);
          return resumed;
        }
      }
      let staged;
      try {
        staged = await this.manager.request('continuation.signalStage',intent);
      } catch (error) {
        if (confirm || error.code!=='STORAGE_OUTCOME_UNKNOWN') throw error;
        try { staged = await this.manager.request('continuation.get',{jobId}); }
        catch (lookup) { error.receiptLookupCode=lookup.code; }
        if(staged?.input.measurementHash!==stableHash(intent.measurement) ||
           stableHash(staged.input.sourceFrame ?? null)!==stableHash(intent.sourceFrame) ||
           (staged.input.researchAwareness?.selectionHash ?? null)!==
             (intent.researchAwareness ? stableHash(intent.researchAwareness) : null) ||
           (staged.input.scenarioFrame?.selectionHash ?? null)!==
             (intent.scenarioInstruments ? stableHash(intent.scenarioInstruments) : null)) throw error;
      }
      const receipt = confirm && staged.status!=='complete' ? await this.apply(jobId) : staged;
      this.memory.delete(domain);
      return receipt;
    } catch (error) {
      if (!['STORAGE_RESOURCE_PRESSURE','STORAGE_OUTCOME_UNKNOWN'].includes(error.code)) this.memory.delete(domain);
      throw error;
    }
  }

  async apply(jobId) {
    const job = await this.manager.request('continuation.claim',{jobId,owner:this.owner});
    if (!job) {
      const existing=await this.manager.request('continuation.get',{jobId});
      if(existing.status==='complete')return existing;
      throw new AppError('Medición reclamada.',503,'STORAGE_CONTINUATION_BUSY');
    }
    const auth = {jobId,owner:this.owner,fence:job.fence,cursor:job.cursor};
    try {
      return await this.manager.request('continuation.signalApply',auth);
    } catch (error) {
      if (error.code !== 'STORAGE_OUTCOME_UNKNOWN') throw error;
      let receipt;
      try { receipt = await this.manager.request('continuation.get',{jobId}); }
      catch (lookup) { error.receiptLookupCode = lookup.code; }
      if (receipt?.fence === job.fence && receipt.lastTransition?.id === 'signal-measurement-'+job.cursor
          && receipt.status === 'complete') return receipt;
      throw error;
    }
  }
}
