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
    this.hostDeferred=news.lightRadar&&this.manager.pressure?.allowRadarTick?.()===false;
    if(this.hostDeferred)return;
    this.awareness?.observeRotation?.(news.rssFeeds,this.config.radarStartedAt);
    const reserve=Math.min(2,Math.max(0,(news.rssFeedsPerCycle||5)-1),this.awareness?.dueCount?.() ?? 0);
    let cut,rssError,failed=false;
    this.nextPollAt=null;
    try {
      const options=news.lightRadar ? {maxFeedsPerCycle:Math.max(1,(news.rssFeedsPerCycle || 5)-reserve)} : {};
      const result=news.providers.length ? await this.manager.request('news.collect',options) : null;
      this.nextPollAt=result?.nextPollAt;
      if(!result?.skipped || !news.lightRadar)cut=await this.project();
      const poll=result?.sourceMeta?.rssAcquisition?.acquisition;
      if(cut && poll?.successfulChecks>0 && poll.successfulChecks===poll.attempted && this.monitor?.stages?.get('news')?.errorCode)
        this.monitor.update('news',{status:'completed',errorCode:null,reason:null,lastSuccessAt:new Date().toISOString()});
      if(news.lightRadar&&Number.isFinite(this.nextPollAt)){
        // Eligibility may predate the current batch. Measure stage freshness
        // against the next scheduler turn, never against a queued channel's age.
        const now=Date.now(),nextRunAt=new Date(now+this.nextDelay(now)).toISOString();
        for(const id of ['news.acquire','news.persist','news.projection','news.normalize','news.classify','news.select'])
          this.monitor?.schedule?.(id,{nextRunAt,intervalMs:60000});
      }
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
    if(!this.stopped&&cut)this.hourly?.schedule();
    if(!this.stopped && cut)this.maintenance?.schedule(cut.meta.revision);
    return cut;
  }

  nextDelay(now=Date.now()) {
    const {intervalMs,lightRadar}=this.config.news;
    if(!lightRadar)return intervalMs;
    const idle=Math.min(intervalMs || 60000,60000);
    if((this.manager.pressure?.status().state??'normal')!=='normal')return idle;
    if(this.hostDeferred || (this.awareness?.macroStartedAt && this.awareness.dueCount()>0))return Math.min(idle,5000);
    const due=this.nextPollAt;
    // Wake after a completed batch only. The canonical selector still owns
    // jitter, per-publisher minima, host cooldowns and Retry-After.
    if(Number.isFinite(due)&&due>0)return Math.min(idle,due<=now?5000:Math.max(1000,due-now));
    return idle;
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
    await this.hourly?.stop();
    await this.collecting;
  }
}
