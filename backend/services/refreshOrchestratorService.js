// The scheduler, HTTP and WebSocket consumers share a single committed cut.
// Requests to view a stored page never enter the collection path.
export default class RefreshOrchestratorService {
  constructor({stateManager,business,manager,socketServer,config,monitor}) {
    Object.assign(this,{stateManager,business,manager,socketServer,config,monitor});
  }

  async project() {
    if(!this.collecting)this.situations?.wake();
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
    const {news}=this.config;
    const reserve=this.awareness?.dueCount?.() ?? 0;
    let cut,rssError,failed=false;
    this.nextPollAt=null;
    try {
      const options=news.lightRadar ? {maxFeedsPerCycle:Math.max(1,(news.rssFeedsPerCycle || 5)-reserve)} : {};
      const result=news.providers.length ? await this.manager.request('news.collect',options) : null;
      this.nextPollAt=result?.nextPollAt;
      if(!result?.skipped || !news.lightRadar)cut=await this.project();
    } catch (error) {
      // Finish the independent official turn before reporting RSS failure.
      rssError=error;
    }
    // Never overlap the two network pools. A failed official source must not
    // prevent the already committed RSS cut reaching clients or the backup.
    if(!this.stopped && this.awareness && (reserve || !this.awareness.dueCount)){
      try {
        await this.monitor.run('awareness',()=>this.awareness.collect(reserve || undefined),{
          counts:r=>({processed:r.results?.length??0,degraded:r.status!=='ok',reason:r.code??null}),
          revision:r=>r.snapshot.revision
        });
      } catch { failed=true; /* PipelineMonitor records the failure and the next tick retries. */ }
    }
    if(!this.stopped && !reserve)this.awareness?.project?.();
    if(!this.stopped && this.situations)
      await this.situations.sync(failed?[]:this.awareness?.visible.events.values());
    if(rssError)throw rssError;
    if(!this.stopped && cut)this.maintenance?.schedule(cut.meta.revision);
    return cut;
  }

  nextDelay() {
    const {intervalMs,lightRadar}=this.config.news;
    if(!lightRadar)return intervalMs;
    const until=this.nextPollAt-Date.now();
    // Bound a cold backlog to one batch per minute, including retry storms.
    return Math.min(intervalMs || 60000,60000,until>0 ? Math.max(1000,until) : Infinity);
  }

  start() {
    if (!this.config.news.providers.length || this.timer) return;
    const schedule=(delay=this.nextDelay())=>{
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
    await this.situations?.stop();
    await this.awareness?.stop();
    await this.maintenance?.stop();
    await this.collecting;
  }
}
