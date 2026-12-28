// The scheduler, HTTP and WebSocket consumers share a single committed cut.
// Requests to view a stored page never enter the collection path.
export default class RefreshOrchestratorService {
  constructor({stateManager,business,manager,socketServer,config,monitor}) {
    Object.assign(this,{stateManager,business,manager,socketServer,config,monitor});
  }

  async project() {
    const epoch=this.rightsEpoch;
    const projection=await this.business.news.getProjection({countries:this.config.watchlistCountries});
    if(epoch!==this.rightsEpoch)return;
    this.stateManager.updateIntel(projection);
    if(!this.config.news.lightRadar)this.signals.recordSnapshot(this.stateManager.getSnapshot(),{items:projection.signalCorpus});
    this.socketServer.broadcast('update',{news:projection.news,meta:projection.meta,countries:projection.riskResult?.countries});
    return projection;
  }

  runManualRefresh() {return this.runCycle();}

  runCycle() {
    if (this.collecting) return this.collecting;
    this.collecting=this.collect().finally(()=>{this.collecting=null;});
    return this.collecting;
  }

  async collect() {
    if (this.config.news.providers.length) await this.manager.request('news.collect',{});
    const cut=await this.project();
    // Never overlap the two network pools. A failed official source must not
    // prevent the already committed RSS cut reaching clients or the backup.
    if(!this.stopped && this.awareness){
      try {
        await this.monitor.run('awareness',()=>this.awareness.collect(),{
          counts:r=>({processed:r.results?.length??0,degraded:r.status!=='ok',reason:r.code??null}),
          revision:r=>r.snapshot.revision
        });
      } catch { /* PipelineMonitor records the failure and the next tick retries. */ }
    }
    if(!this.stopped && cut)this.maintenance?.schedule(cut.meta.revision);
    return cut;
  }

  start() {
    if (!this.config.news.providers.length || this.timer) return;
    const schedule=(delay=this.config.news.intervalMs)=>{
      if (this.stopped) return;
      this.timer=setTimeout(async()=>{
        try {await this.runCycle();}
        catch(error) {this.monitor.update('news',{status:'degraded',errorCode:error.code||'NEWS_COLLECTION_FAILED'});}
        finally {schedule();}
      },delay);
      this.timer.unref();
    };
    schedule(this.config.radarStartedAt ? 0 : this.config.news.intervalMs);
  }

  async stop() {
    this.stopped=true;
    clearTimeout(this.timer);
    await this.awareness?.stop();
    await this.maintenance?.stop();
    await this.collecting;
  }
}
