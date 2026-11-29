import {randomUUID} from 'node:crypto';
import {CycleContinuations} from './cycleContinuations.js';
import {stableHash} from '../utils/stableHash.js';
import {AppError} from '../utils/error.js';

const scope = 'research:scenarios';
const phase = 'scenario-evaluation';
const staging = 'scenario-evaluation-input';
const transient = new Set(['STORAGE_RESOURCE_PRESSURE','STORAGE_OUTCOME_UNKNOWN','STORAGE_BACKPRESSURE',
  'STORAGE_NOT_READY','STORAGE_WORKER_FAILED','STORAGE_QUERIES_UNAVAILABLE','STORAGE_READ_TIMEOUT',
  'STORAGE_CONTINUATION_BUSY','CONTINUATION_SCOPE_BUSY']);

function mismatch() {
  throw new AppError('Evaluación de escenarios incompatible.',409,'CONTINUATION_EFFECT_MISMATCH');
}
function busy() {
  return new AppError('Evaluación de escenarios en curso.',503,'STORAGE_CONTINUATION_BUSY');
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

  remove(remove) {
    if (this.active) return Promise.reject(busy());
    return this.start(null, async () => {
      await this.resumePending();
      return remove();
    });
  }

  start(key, work) {
    const task = work().catch(error => {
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

  async apply(jobId) {
    const job = await this.manager.request('continuation.claim',{jobId,owner:this.owner});
    if (!job) throw busy();
    const auth = {jobId,owner:this.owner,fence:job.fence,cursor:job.cursor};
    try {
      return await this.manager.request('continuation.scenarioApply',auth);
    } catch (error) {
      if (error.code!=='STORAGE_OUTCOME_UNKNOWN') throw error;
      let saved;
      try { saved=await this.manager.request('continuation.get',{jobId}); }
      catch (lookup) { error.receiptLookupCode=lookup.code; }
      if (saved?.fence===job.fence && saved.lastTransition?.id==='scenario-evaluation-'+job.cursor &&
          saved.status==='complete') return saved;
      throw error;
    }
  }

  async shutdownReport() {
    await this.active?.task.catch(()=>{});
    const rows = [];
    const unacknowledged = this.prepared?.jobId;
    try {
      const job = await this.pending();
      if (job) rows.push({domain:'research',phase,jobId:job.jobId,cursor:job.cursor,durable:true});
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
