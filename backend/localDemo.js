import {shareSamples} from './storage/resourceBroadcast.js';
import http from 'node:http';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {lstatSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
import express from 'express';
import {createSocketServer} from './websocket/socketServer.js';
import healthRoutes from './routes/healthRoutes.js';
import {StorageManager} from './storage/StorageManager.js';
import {armRuntimeLimit} from './utils/runtimeLimit.js';

const host='127.0.0.1', port=3097;
import {mountClassic} from './classicAssets.js';
import {sensitiveRouteAuth} from './middleware/sensitiveRouteAuth.js';

// Deliberate allowlist. No normal routes, refresh scheduler, providers, alerts,
// credentials, models or writable endpoints are mounted in the local profile.
export async function runDemo(limit,{generation=false}={}){
  const dir=mkdtempSync(fileURLToPath(new URL('./.ogid-demo-',import.meta.url)));
  const identity=lstatSync(dir);
  const storage=new StorageManager({enabled:true,businessEnabled:true,localDemo:true,
    databasePath:join(dir,'fixture.sqlite'),isolateAnalysis:false,resourcePressureEnabled:true,volumeControlEnabled:true});
  const app=express(),server=http.createServer(app);
  const sockets=createSocketServer({server,requiredHost:host+':'+port,stateManager:{getSnapshot:()=>({news:[]})}});
  const origin='http://'+host+':'+port;
  Object.assign(app.locals,{demo:true,storageManager:storage,socketServer:sockets,runtimeMetrics:{ready:false},
    config:{security:{allowLocalAdmin:true,allowLanAdmin:false}}});
  app.disable('x-powered-by');
  app.use((req,res,next)=>{
    res.set('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self' ws://127.0.0.1:3097; frame-ancestors 'none'; base-uri 'none'");
    res.set('Cache-Control','no-store');
    if(req.headers.host!==host+':'+port || req.headers.origin&&req.headers.origin!==origin ||
      req.method!=='GET'||req.headers['sec-fetch-site']==='cross-site')return res.sendStatus(403);
    next();
  });
  app.use('/api',healthRoutes);
  mountClassic(app, sensitiveRouteAuth, {demo:true});
  app.get('/api/demo/news', async (req,res)=>{
    const {escenario} = req.query;
    if (Object.keys(req.query).some(key=>key!=='escenario') ||
        (escenario!==undefined && escenario!=='mapa')) return res.sendStatus(400);
    const data = await storage.request('demo.news',{scenario:escenario});
    res.json({ok:true,data});
  });
  app.use((_req,res)=>res.status(404).json({ok:false}));
  app.use((_error,_req,res,_next)=>res.status(503).json({ok:false}));
  let resolveStop,unsubscribe,closeGeneration;
  const stopped=new Promise(resolve=>{resolveStop=resolve;});
  let stopping=false;
  const stop=()=>{stopping=true;resolveStop();};
  // npm can forward the signal already delivered to the terminal group.
  // Keep shutdown idempotent until the writer and its files are closed.
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
  const disarm=armRuntimeLimit(limit,stop);
  storage.on('failed',()=>{process.exitCode=1;stop();});
  try {
    await storage.start();
    if(stopping)return;
    const news=await storage.request('demo.seed',{includeMap:true,includeReceipt:generation});
    if(news.length!==12 || news.reduce((sum,n)=>sum+n.revision,0)!==13)throw Error('Demo corpus mismatch');
    if(stopping)return;
    unsubscribe=shareSamples(storage,sockets);
    app.locals.runtimeMetrics.ready=true;
    server.listen(port,host);await once(server,'listening');
    console.log('OGID · Demostración local · datos ficticios · '+origin);
    if(generation && !stopping) {
      const {demoGeneration}=await import('./storage/demoGeneration.js');
      closeGeneration=demoGeneration(storage);
    }
    await stopped;
  }finally{
    disarm();
    unsubscribe?.();
    await sockets.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    let cleanupError;
    try{await closeGeneration?.();}catch(error){cleanupError=error;}
    await storage.close();
    const current=lstatSync(dir);
    if(current.ino!==identity.ino || current.dev!==identity.dev || !current.isDirectory() ||
      readdirSync(dir,{withFileTypes:true}).some(f=>!f.isFile()||!/^fixture\.sqlite(?:-wal|-shm|-journal)?$/.test(f.name)))
      throw Error('Demo directory changed. Preserved for inspection.');
    rmSync(dir,{recursive:true});
    process.off('SIGINT',stop);process.off('SIGTERM',stop);
    if(cleanupError)throw cleanupError;
    console.log('OGID · demostración detenida · base de prueba liberada');
  }
}
