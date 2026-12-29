import http from 'node:http';
import {isIPv4} from 'node:net';
import {isDashboardAsset} from './classicAssets.js';

function privateAddress(ip) {
  return isIPv4(ip) && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip);
}

export function dashboardLanOptions(env) {
  const {OGID_RADAR_LAN_HOST:host,OGID_RADAR_LAN_CLIENT:client}=env;
  if (!host && !client) return;
  if (!privateAddress(host) || !privateAddress(client) || host===client)
    throw Error('OGID_RADAR_LAN_HOST and OGID_RADAR_LAN_CLIENT require two distinct private IPv4 addresses');
  return {host,client,admin:env.OGID_RADAR_LAN_ADMIN==='1'};
}

// Match the exact read requests made by the dashboard, including query strings.
const worldRead=url=>{
  if(/^\/api\/world\/photo\/article-[a-f0-9]{32}$/.test(url))return true;
  if(url.length>1200||!/^\/api\/world\/(?:archive|instability|coverage|history|evidence|summary|activity|comparison|anomalies|trends|alerts)(?:\?|$)/.test(url))return false;
  const query=new URLSearchParams(url.split('?')[1]);
  return [...query.keys()].every(k=>/^(country|region|topic|language|kind|episode|from|to|q|source|limit|cursor|baseline|days|sort|page|hours|year|scope|category|level|evidence)$/.test(k)&&query.getAll(k).length===1);
};
const profiles=/^\/api\/situations\?limit=50&maxBytes=196608&profile=(?:geo|agenda|macro|regulation|crypto)$/;
const revisions=/^\/api\/situations\/situation-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/revisions\?limit=20$/;
const reads=new Set(['/','/api/situations?limit=50&maxBytes=196608','/api/intel/news','/api/intel/awareness-snapshot?domain=geopolitical,security&limit=100']);
const adminReads=new Set(['/api/situations/status','/admin','/js/admin.js','/js/resourceView.js','/api/health','/api/admin/api-limits']);
const queue=/^\/api\/admin\/review-queue\?limit=10(?:&cursor=[a-f0-9]{24}\.\d{1,7})?$/;
const rawPage=/^\/api\/admin\/news-raw\?dataset=(?:intel|rss-aggregate)&page=(?:[1-9]\d{0,3}|10000)&pageSize=100$/;

export function createDashboardLan({host,client,admin=false},app,handleUpgrade) {
  const allowedSocket=socket=>socket.localAddress===host && socket.remoteAddress===client;
  function permitted(req,upgrade=false) {
    const authority=host+':'+req.socket.localPort;
    const {headers}=req;
    return allowedSocket(req.socket) && headers.host===authority &&
      ((!upgrade && !('origin' in headers)) || headers.origin==='http://'+authority) &&
      headers['sec-fetch-site']!=='cross-site' &&
      !Object.keys(headers).some(key=>/^(?:forwarded$|x-forwarded-|x-real-ip$|authorization$|x-admin-token$|x-ogid-)/.test(key));
  }
  const lan=http.createServer((req,res)=>{
    const adminRead=admin && (adminReads.has(req.url) || queue.test(req.url) || rawPage.test(req.url));
    if (!permitted(req) || !['GET','HEAD'].includes(req.method) ||
        !(reads.has(req.url) || worldRead(req.url) || profiles.test(req.url) || revisions.test(req.url) || isDashboardAsset(req.url) || adminRead)) {
      res.writeHead(403,{'Connection':'close'}).end();
      return;
    }
    req.lanAdminRead=adminRead;
    req.dashboardOnly=!admin;
    app(req,res);
  });
  lan.on('connection',socket=>{
    if (!allowedSocket(socket)) socket.destroy();
  });
  lan.on('upgrade',(req,socket,head)=>{
    if (req.method!=='GET' || req.url!=='/ws' || !permitted(req,true)) return socket.destroy();
    req.lanView=admin ? 'admin' : 'dashboard';
    handleUpgrade(req,socket,head);
  });
  return lan;
}
