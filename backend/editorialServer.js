import {HourlySeries} from './services/world/rollup.js';
import {RadarLatency} from './services/radarLatency.js';
import {RadarSituationConsumer} from './services/radarSituationConsumer.js';
import {RadarAwareness} from './services/awareness/radarAwareness.js';
import {RadarMaintenance} from './storage/radarMaintenance.js';
import {SignalCorrelatorService} from './services/intel/signalCorrelator.js';
import ManualRefreshService from './services/manualRefreshService.js';
import {shareSamples} from './storage/resourceBroadcast.js';
import http from 'node:http';
import {once} from 'node:events';
import express from 'express';
import helmet from 'helmet';
import {StorageManager} from './storage/StorageManager.js';
import {createBusinessAdapters} from './storage/businessAdapters.js';
import {createStateManager} from './state/stateManager.js';
import {createSocketServer} from './websocket/socketServer.js';
import {PipelineMonitor} from './services/pipelineMonitor.js';
import RefreshOrchestratorService from './services/refreshOrchestratorService.js';
import {NEWS_SOURCE_CATALOG,projectLegacyRssFeeds} from './services/news/newsSourceCatalog.js';
import {RUNTIME_POLICY} from './config/runtimePolicy.js';
import {mountClassic} from './classicAssets.js';
import {createDashboardLan} from './dashboardLan.js';
import {mcpOperatorAuth,readOperatorCredentials} from './middleware/mcpOperatorAuth.js';
import {sensitiveRouteAuth} from './middleware/sensitiveRouteAuth.js';
import routes from './routes/index.js';
import {AppError,errorHandler,notFoundHandler} from './utils/error.js';
import {armRuntimeLimit,readRuntimeLimit} from './utils/runtimeLimit.js';
import {createLogger} from './utils/logger.js';

import {providers} from './storage/editorialScope.js';

const log=createLogger('backend/server');
export function createAppServer(options={}) {
  const watchlistCountries=options.watchlistCountries??RUNTIME_POLICY.watchlistCountries;
  const config={
    port:options.port??Number(process.env.PORT||3000),
    host:'127.0.0.1',watchlistCountries,
    radarStartedAt:options.storage?.localRadar?Date.now():null,
    security:{allowLocalAdmin:!['false','0'].includes(process.env.ALLOW_LOCAL_ADMIN),allowLanAdmin:false,
      adminApiToken:process.env.ADMIN_API_TOKEN,...options.security},
    awareness:{...RUNTIME_POLICY.awareness,mode:'off',...options.awareness},
    news:{...RUNTIME_POLICY.news,watchlistCountries,providers:[],sourceCatalog:NEWS_SOURCE_CATALOG,
      rssFeeds:projectLegacyRssFeeds(),...options.news}
  };
  config.news.providers=config.news.providers.filter(provider=>providers.has(provider));
  if (process.env.NODE_ENV==='test' && !options.storageManager && options.storage?.enabled && !options.storage.databasePath) {
    throw Error('Explicit fixture database required');
  }
  const manager=options.storageManager??new StorageManager(options.storage);
  const enabled=manager.options.enabled && manager.options.businessEnabled;
  const app=express(),server=http.createServer(app);
  const stateManager=createStateManager();
  const latency=config.news.lightRadar?new RadarLatency():null;
  app.locals.radarLatency=latency;
  app.locals.worldHistory=options.worldHistory===true&&options.backupRadar===true;
  if(latency)manager.on('rss-timing',entries=>latency.record(entries));
  const socketServer=createSocketServer({server,latency,stateManager,heartbeatMs:options.wsHeartbeatMs});
  const lan=config.radarStartedAt && options.lan ? createDashboardLan(options.lan,app,socketServer.handleUpgrade) : null;
  const business=enabled?createBusinessAdapters(manager,{
    onCommit:()=>orchestrator.project()
  }):null;
  const report={primaryCause:null,cleanupErrors:[],unconfirmedPersistence:[]};
  const monitor=new PipelineMonitor({
    persist:enabled?(id,stage)=>manager.request('runtime.save',{kind:'pipeline-stage',payload:{id,stage}}):null
  });
  if(config.news.lightRadar){
    monitor.register('awareness',{kind:'event'});
    monitor.register('news',{kind:'event'});
  }
  const orchestrator=new RefreshOrchestratorService({stateManager,manager,business,socketServer,monitor,config});
  if(options.backupRadar && manager.options.localRadar && enabled)
    orchestrator.maintenance=new RadarMaintenance(manager,options.archiveUUID);
  if(manager.options.localRadar && enabled && config.awareness.mode==='shadow'){
    orchestrator.awareness=app.locals.radarAwareness=new RadarAwareness(manager,config.awareness,summary=>{
      stateManager.setAwareness(summary);
      socketServer.broadcast('awareness:update:v1',{});
    });
  }
  orchestrator.signals=new SignalCorrelatorService();
  app.locals.signalCorrelator=orchestrator.signals;
  app.locals.manualRefresh=new ManualRefreshService({orchestrator});
  const runtimeMetrics={ready:false,start(){this.ready=true;}};
  Object.assign(app.locals,{config,stateManager,storageManager:manager,socketServer,business,
    newsArchive:business?.news,pipelineMonitor:monitor,runtimeMetrics,shutdownReport:report,
    mcpOperatorCredentials:options.mcpOperatorCredentials??readOperatorCredentials(process.env.MCP_OPERATOR_CREDENTIAL_FILE)});
  app.disable('x-powered-by');
  app.use(helmet({contentSecurityPolicy:{useDefaults:false,directives:{
    defaultSrc:["'none'"],scriptSrc:["'self'"],styleSrc:["'self'"],imgSrc:["'self'"],
    fontSrc:["'self'"],connectSrc:["'self'"],frameAncestors:["'none'"],baseUri:["'none'"]
  }}}));
  app.use((req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if (req.headers.origin && req.headers.origin!=='http://'+req.headers.host) return res.sendStatus(403);
    if (req.headers['sec-fetch-site']==='cross-site') return res.sendStatus(403);
    next();
  });
  app.use(express.json({limit:'256kb'}),mcpOperatorAuth,sensitiveRouteAuth);
  mountClassic(app,sensitiveRouteAuth);
  app.use('/api',(req,res,next)=>{
    if (req.path.startsWith('/health') || ['/admin/pipeline-status','/admin/history'].includes(req.path)) return next();
    if (!runtimeMetrics.ready || !enabled) return next(new AppError('Storage not ready',503,'STORAGE_NOT_READY'));
    next();
  },routes);
  app.use(notFoundHandler,errorHandler);

  let starting,stopping,unsubscribe;
  manager.on('failed',error=>{report.primaryCause??={code:error.code,causeCode:error.causeCode};runtimeMetrics.ready=false;});
  manager.on('news-restricted',epoch=>{
    orchestrator.rightsEpoch=epoch;
    stateManager.updateIntel({sourceMode:'unavailable'});
    orchestrator.signals=app.locals.signalCorrelator=new SignalCorrelatorService();
    socketServer.restrictNews();
  });
  manager.on('stage',(id,stage)=>monitor.update(id,stage));
  async function activate() {
    server.listen(config.port,config.host);
    await once(server,'listening');
    log.info('http_listening',{port:server.address().port});
    await manager.start();
    if (stopping) throw new AppError('Stopping',503,'STORAGE_NOT_READY');
    if (enabled) {
      const {sourceCatalog,...news}=config.news;
      await manager.request('domain.configure',{news,rss:{rssFeeds:news.rssFeeds,
        ...(config.radarStartedAt?{news}:{})},
        awarenessMode:config.awareness.mode,newsRetentionDays:news.retentionDays,apiLimits:RUNTIME_POLICY.apiLimits});
      await orchestrator.awareness?.init();
      if(manager.options.localRadar && news.lightRadar){
        orchestrator.hourly=new HourlySeries(manager,app.locals.worldHistory);
        orchestrator.situations=new RadarSituationConsumer(orchestrator);
        await orchestrator.situations.sync(orchestrator.awareness?.visible.events.values());
      }
      await orchestrator.project();
      await monitor.flush();
    }
    if (stopping || report.primaryCause) throw new AppError('Stopping',503,'STORAGE_NOT_READY');
    if (config.security.allowLocalAdmin) unsubscribe=shareSamples(manager,socketServer);
    runtimeMetrics.start();
    if (lan) {
      lan.listen(server.address().port,options.lan.host);
      try {
        await once(lan,'listening');
        log.info('dashboard_lan_listening',{port:lan.address().port});
      } catch(error) {
        // A missing interface must not affect local collection or widen the bind.
        log.warn('dashboard_lan_unavailable',{code:error.code});
      }
    }
    if (enabled && !options.disableBackgroundRefresh) orchestrator.start();
    log.info('server_started',{port:server.address().port});
  }
  async function drain() {
    runtimeMetrics.ready=false;
    const close=async(phase,fn)=>{
      try {await fn();}
      catch(error) {report.cleanupErrors.push({phase,code:error.code||'SHUTDOWN_FAILED'});}
    };
    await starting?.catch(()=>{});
    await close('scheduler',()=>orchestrator.stop());
    unsubscribe?.();
    if(lan?.listening) await close('lan',()=>new Promise(resolve=>lan.close(resolve)));
    await close('sockets',()=>socketServer.close());
    if(server.listening) await close('http',()=>new Promise(resolve=>server.close(resolve)));
    await monitor.flush();
    for(const [id,stage] of Object.entries(monitor.snapshot())){
      if (id.endsWith('.persistence') && stage.status==='blocked') {
        report.unconfirmedPersistence.push({phase:id,code:stage.errorCode});
      }
    }
    await close('storage',()=>manager.close());
    log.info('server_stopped',report);
    const failure=report.cleanupErrors[0]??report.unconfirmedPersistence[0];
    if(failure && !report.primaryCause) throw Object.assign(Error(failure.code),failure);
  }
  return {app,server,config,storageManager:manager,orchestrator,
    start:()=>starting??=activate(),stop:()=>stopping??=drain()};
}

export async function run(options={}) {
  const limit=readRuntimeLimit(process.argv.slice(2));
  const runtime=createAppServer(options);
  let stop;
  const stopped=new Promise(resolve=>{stop=resolve;});
  const interrupt=()=>stop('SIGINT'),terminate=()=>stop('SIGTERM');
  process.on('SIGINT',interrupt);process.on('SIGTERM',terminate);
  runtime.storageManager.on('failed',()=>{process.exitCode=1;stop('storage');});
  const disarm=armRuntimeLimit(limit,stop);
  if(limit!==null) log.info('runtime_limit_armed',{limit});
  try {
    runtime.start().catch(error=>stop(error));
    const signal=await stopped;
    if(signal instanceof Error) throw signal;
    log.info('shutdown_signal_received',{signal});
  } finally {
    disarm();
    process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);
    await runtime.stop();
  }
}
