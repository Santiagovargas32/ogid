// Passive sample of the running local radar. Output is bounded to one
// JSONL stream and excludes article contents, endpoints and feed names.
import {setTimeout as delay} from 'node:timers/promises';
const expected=process.argv[2];
if(!/^[a-f0-9]{40}$/.test(expected||''))throw Error('Provide the expected Git SHA');
const interval=300000,cycles=process.argv[3]==='--once'?0:288;
const start=Date.now(),began=performance.now();
let last,firstProcess,missed=0,gaps=0,unhealthy=0;
const latency=[];
async function get(path,sample){
  const before=performance.now();
  try{
    const response=await fetch('http://127.0.0.1:3000/api/'+path,{redirect:'error',signal:AbortSignal.timeout(10000)});
    const {ok,data}=await response.json();
    if(response.ok&&ok)return data;
    sample.failed.push(path+' '+response.status);
  }catch{sample.failed.push(path);}
  finally{sample.ms[path]=Math.round(performance.now()-before);}
}
for(let i=0;i<=cycles;i++){
  const remaining=began+i*interval-performance.now();
  if(remaining>0)await delay(remaining);
  const at=Date.now();
  if(last&&(at-last>interval+15000||at-last<interval-15000))gaps++;
  last=at;
  const row={n:i,at:new Date(at).toISOString(),ms:{},failed:[]};
  const [h,r]=await Promise.all([get('health',row),get('health/ready',row)]);
  const sha=h?.build?.checkoutCommitAtStart;
  if(h&&sha!==expected){console.log(JSON.stringify({...row,reason:'version-changed',expected,sha}));process.exit(1);}
  if(h){
    firstProcess??=h.server.startedAt;
    const s=h.storage,feeds=s.worker?.rss?.catalogStatus||[];
    Object.assign(row,{sha,started:h.server.startedAt,status:h.status,ready:r?.status,mode:h.sourceMode,
      pressure:s.resourcePressure?.state,wal:s.walCheckpoint?.backpressure,rssBytes:h.server.memory?.rss,
      hdd:s.volumes?.HDD?.valid,feeds:feeds.length,seen:feeds.filter(f=>f.lastSuccessfulCheckAt).length,
      recent:feeds.filter(f=>at-Date.parse(f.lastSuccessfulCheckAt)<3600000).length,
      latency:h.rssLatency?.regular});
    if(h.status!=='ok'||r?.status!=='ready'||firstProcess!==row.started)unhealthy++;
    if(row.ready==='ready'&&row.pressure==='normal'){
      const d=await get('world/summary',row);
      if(d?.summary){
        row.activity=d.summary;row.hours=d.coverage.reference;latency.push(row.ms['world/summary']);
      }
    }
  }
  if(row.failed.length||!row.activity)missed++;
  console.log(JSON.stringify(row));
  if(at-start>cycles*interval+interval)break;
}
latency.sort((a,b)=>a-b);
console.log(JSON.stringify({expected,elapsedMs:Date.now()-start,missed,unhealthy,gaps,measurements:latency.length,
  p95SummaryMs:latency[Math.ceil(.95*latency.length)-1]??null}));
