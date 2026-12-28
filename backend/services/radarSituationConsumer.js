import {randomUUID} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';

// A single drain per process. The SQLite writer owns all durable state,
// including the per-page receipt for a lost acknowledgement.
export class RadarSituationConsumer {
  constructor({business,manager,socketServer}) {
    this.store=business.situations;
    this.manager=manager;
    this.socketServer=socketServer;
  }

  async sync(events=[]) {
    const entries=Array.from(events,e=>[e.source.sourceId,e.eventId,e.revision]);
    const result=await this.store.syncRadar({entries});
    if(result.admissionRevision!==this.revision){
      this.revision=result.admissionRevision;
      this.socketServer.broadcast('situations:update:v1',{});
    }
    this.wake();
  }

  wake() {
    if(this.closed)return;
    this.pending=true;
    if(this.task||this.retry)return;
    this.task=this.drain().catch(error=>{
      this.errorCode=error.code||'SITUATION_DRAIN_FAILED';
      if(this.closed)return;
      this.retry=setTimeout(()=>{this.retry=null;this.wake();},5000);
      this.retry.unref();
    }).finally(()=>{
      this.task=null;
      if(this.pending)this.wake();
    });
  }

  async drain() {
    while(this.pending&&!this.closed){
      this.pending=false;
      let state=await this.store.status();
      while(!this.closed && (this.requestId || state.hasMore)){
        await yieldTurn();
        if(this.closed)return;
        this.manager.pressure?.assert('heavy');
        this.requestId??='radar-page:'+randomUUID();
        const started=performance.now(),prior=state.outboxSequence;
        state=await this.store.processPage({limit:25,budgetMs:15,requestId:this.requestId});
        this.requestId=null;
        this.lastPageMs=performance.now()-started;
        this.errorCode=null;
        if(prior!==state.outboxSequence)this.socketServer.broadcast('situations:update:v1',{});
        if(!state.processed && state.hasMore)throw new Error('Empty page with backlog');
      }
    }
  }

  async stop() {
    this.closed=true;
    clearTimeout(this.retry);
    await this.task;
  }
}
