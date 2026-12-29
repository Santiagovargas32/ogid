import {projectNewsMeta} from '../services/news/newsFreshness.js';
import {healthDiagnostics} from '../services/healthDiagnostics.js';
import { BACKEND_BUILD } from "../utils/buildIdentity.js";

import { isAdminAuthorized } from "../middleware/sensitiveRouteAuth.js";
const SERVER_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

export function getHealth(req, res) {
  const socketServer = res.app.locals.socketServer;
  const config = res.app.locals.config;
  const storage=res.app.locals.storageManager?.getStatus?.() || null;
  const meta = projectNewsMeta(res.app.locals.stateManager?.getMeta?.() || {});
  const websocket = socketServer?.getHealth?.() || {
    clientCount: socketServer?.clientCount?.() ?? 0,
    path: config?.wsPath || "/ws",
    heartbeatMs: config?.wsHeartbeatMs ?? null,
    activeConnections: [],
    lastConnection: null,
    lastDisconnection: null
  };
  const administrative = isAdminAuthorized(req, config?.security);
  const publicWebsocket = { clientCount:websocket.clientCount, path:websocket.path, heartbeatMs:websocket.heartbeatMs,
    metrics:websocket.metrics, activeConnections:[], lastConnection:null, lastDisconnection:null };

  res.setHeader('Cache-Control','private, no-store');
  const diagnostics=healthDiagnostics(res.app.locals,meta,Date.now(),storage);
  const adminStorage=s=>{
    if(!s)return s;
    const {databasePath,nativeThreadId,analysis,queries,...safe}=s;
    return {...safe,analysis:adminStorage(analysis),queries:adminStorage(queries)};
  };
  res.json({
    ok: true,
    data: {
      ...(administrative && res.app.locals.radarLatency?{rssLatency:res.app.locals.radarLatency.snapshot()}:{}),
      status:diagnostics.operational.status==='ok'&&diagnostics.quality.status==='ok'?'ok':'degraded',diagnostics,
      demo:res.app.locals.demo===true,
      awareness:res.app.locals.radarAwareness?.reviews,
      ...(administrative?{macroShadow:res.app.locals.radarAwareness?.macroStatus?.()}:{}),
      storage: administrative ? adminStorage(storage) : storage && {state:storage.state,businessStorage:storage.businessStorage,lastErrorCode:storage.lastErrorCode,resourcePressure:storage.resourcePressure&&{state:storage.resourcePressure.state,critical:storage.resourcePressure.critical,reason:storage.resourcePressure.reason,ageMs:storage.resourcePressure.ageMs},queue:storage.queue,queries:storage.queries&&{state:storage.queries.state,queue:storage.queries.queue,lastErrorCode:storage.queries.lastErrorCode},analysis:storage.analysis&&{state:storage.analysis.state,queue:storage.analysis.queue,lastErrorCode:storage.analysis.lastErrorCode}},
      pipeline: res.app.locals.pipelineMonitor?.snapshot() || {},
      server:administrative?{pid:process.pid,nodeVersion:process.version,startedAt:SERVER_STARTED_AT,memory:process.memoryUsage()}:{startedAt:SERVER_STARTED_AT},
      build: BACKEND_BUILD,
      effectiveSchemaVersion: storage?.migrations?.length ? Math.max(...storage.migrations.map(row=>Number(row.version))) : null,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      websocketClients: websocket.clientCount ?? 0,
      websocket: administrative ? websocket : publicWebsocket,
      lastRefreshAt: meta.lastRefreshAt,
      refreshIntervalMs: meta.refreshIntervalMs,
      sourceMode: meta.sourceMode,
      dataQuality: meta.dataQuality || {},
      watchlistCountries: meta.watchlistCountries || [],
    }
  });
}
