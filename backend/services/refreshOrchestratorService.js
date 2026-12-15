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
    this.signals.recordSnapshot(this.stateManager.getSnapshot(),{items:projection.signalCorpus});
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
    return this.project();
  }

  start() {
    if (!this.config.news.providers.length || this.timer) return;
    const schedule=()=>{
      if (this.stopped) return;
      this.timer=setTimeout(async()=>{
        try {await this.runCycle();}
        catch(error) {this.monitor.update('news',{status:'degraded',errorCode:error.code||'NEWS_COLLECTION_FAILED'});}
        finally {schedule();}
      },this.config.news.intervalMs);
      this.timer.unref();
    };
    schedule();
  }

  async stop() {
    this.stopped=true;
    clearTimeout(this.timer);
    await this.collecting;
  }
}
