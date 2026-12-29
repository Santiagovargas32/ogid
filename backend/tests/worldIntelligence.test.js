import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrate} from '../storage/migrate.js';
import {readWorld} from '../services/world/read.js';
import {recordCoverage} from '../services/world/indices.js';
import {stamp,HOUR,DAY,trends} from '../services/world/activity.js';
import {baseline,signals,planHours,saveHours,validHours,comparableHours,readHours} from '../services/world/hours.js';
import {archiveDays,localDays,HourlySeries} from '../services/world/rollup.js';
import {getOperation,parseOperationQuery} from '../contracts/ogidOperations.js';
import {projectOperation} from '../utils/researchProjection.js';
import {interrupts} from '../../frontend/js/awareness.js';

const now=Date.parse('2026-03-03T00:00:00Z');
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'ogid-series-')),root=join(dir,'history'),path=join(dir,'local.sqlite');
  mkdirSync(root);
  const db=new Database(path);migrate(db);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  function put(id,patch={}){
    const row={id,title:'Missile strike kills five in Spain',url:'https://example.org/'+id,
      receivedAt:stamp(now-1000),provider:'rss',publishedAt:stamp(now-60000),revision:1,contentRevision:1,
      provenance:{publishedAtQuality:'source'},usagePolicy:'headline-only-link-out',publisherId:'sample',
      dataMode:'observed',language:'en',countryMentions:['ES'],threatLevel:'elevated',...patch};
    db.prepare("INSERT OR REPLACE INTO articles VALUES(?,?,null,?,?,?,?,?,'headline-only-link-out',?)").run(
      row.id,row.title,row.url,row.publishedAt,row.receivedAt,row.receivedAt,row.revision,JSON.stringify(row));
  }
  return {db,root,put,path};
}
test('the full measured corpus precedes paging, an attributed priority is not a verified incident',t=>{
  const {db,put}=fixture(t);
  db.transaction(()=>{
    for(let i=0;i<105;i++)put('sample-'+i);
    put('copied',{url:'https://example.org/sample-1'});
    put('withdrawn',{publicationStatus:'withdrawn'});
    put('private',{synthetic:true});
    put('prospective',{title:'Country braces for a missile strike',excerpt:'private words'});
    put('future',{publishedAt:stamp(now+10000)});
    put('undated',{provenance:{publishedAtQuality:'fallback'}});
  })();
  const summary=()=>readWorld(db,'intelligence.summary',{},null,now);
  const a=summary();
  assert.equal(a.summary.total,106);
  assert.equal(a.summary.priority,105);
  assert.equal(a.items[0].country,'ES');
  assert.equal(a.items[0].total,106);
  assert.equal(a.items[0].combined,null);
  assert.equal(a.items[0].delta,null);
  assert.equal(a.summary.anomalies,null);
  assert.ok(a.series.some(r=>r.missing));
  assert.deepEqual(summary(),a);
  const live=()=>readWorld(db,'intelligence.summary',{page:2},null,now);
  const second=live();
  assert.equal(second.revision,a.revision);
  assert.deepEqual(second.items,readWorld(db,'intelligence.summary',{cursor:a.nextCursor},null,now).items);
  const first=readWorld(db,'alerts.classified',{limit:60},null,now);
  assert.equal(first.total,105);
  assert.equal(readWorld(db,'alerts.classified',{cursor:first.nextCursor,limit:60},null,now).items.length,45);
  const all=readWorld(db,'alerts.classified',{scope:'all',category:'agenda'},null,now);
  assert.equal(all.items[0].priority,false);
  assert.doesNotMatch(JSON.stringify(projectOperation(getOperation('alerts.classified'),all)),/private words/);
  put('sample-0',{revision:2,publicationStatus:'withdrawn'});
  assert.equal(summary().summary.total,105);
  assert.equal(readWorld(db,'intelligence.summary',{cursor:a.nextCursor},null,now).error,'CURSOR_EXPIRED');
  assert.equal(live().items.length,10);
  assert.notEqual(live().items[0].country,summary().items[0].country);
  assert.throws(()=>parseOperationQuery({page:'0'},getOperation('intelligence.summary')));
  assert.equal(readWorld(db,'alerts.classified',{cursor:first.nextCursor},null,now).error,'CURSOR_EXPIRED');
});

test('coverage merges successive RSS batches, recalculates changed hours and keeps empty observations distinct from gaps',t=>{
  const {db,put}=fixture(t);
  const feed=(id,checked)=>({sourceId:id,enabled:true,lastSuccessfulCheckAt:checked?stamp(checked):null});
  recordCoverage(db,[feed('a',now-2000),feed('b')],now-2000);
  recordCoverage(db,[feed('a'),feed('b',now-1000)],now-1000);
  assert.deepEqual(readHours(db,now)[0].channels,['a','b']);
  put('current');
  const first=planHours(db,now);
  assert.equal(first.updates.length,1);saveHours(db,first);
  assert.equal(validHours(db,now)[0].values.ES.total,1);
  assert.deepEqual(planHours(db,now).updates,[]);
  put('current',{revision:2,publicationStatus:'withdrawn'});
  const next=planHours(db,now);
  assert.equal(next.updates.length,1);
  saveHours(db,next);
  assert.deepEqual(validHours(db,now)[0].values,{});
  db.prepare("INSERT OR REPLACE INTO runtime_meta VALUES('news.meta',?)").run(JSON.stringify({rightsEpoch:2}));
  assert.equal(saveHours(db,first).confirmed,false);
  assert.equal(validHours(db,now).length,0);
  recordCoverage(db,[feed('a',now+31*DAY)],now+31*DAY);
  assert.equal(readHours(db,now).length,0);
});

test('Z is sample-based and excludes the tested hour, gaps, changed cohorts and insufficient coverage',()=>{
  const hours=Array.from({length:25},(_,i)=>({at:now-(25-i)*HOUR,cohort:'A',expected:1,channels:['feed'],values:{}}));
  hours.at(-1).values.ES={total:2,categories:{security:2}};
  const result=signals(hours,now);
  assert.equal(result.ready,true);assert.equal(result.items.length,2);
  assert.equal(result.items[0].mean,0);assert.equal(result.items[0].z,null);
  assert.equal(baseline(1,Array(24).fill(0)).anomaly,false);
  const mixed=baseline(5,Array.from({length:24},(_,i)=>i%2));
  assert.equal(mixed.median,.5);assert.ok(mixed.deviation>.5);assert.ok(mixed.z>1.2);
  assert.ok(comparableHours(hours,now,6));
  for(const patch of [{cohort:'B'},{gap:true},{channels:[]}]){
    const copy=structuredClone(hours);Object.assign(copy[17],patch);
    assert.equal(signals(copy,now).ready,false);assert.equal(comparableHours(copy,now,6),false);
  }
  assert.equal(signals(hours,now+HOUR).ready,false);
});

test('daily series is compact, scoped to permission epoch, and cannot follow links',t=>{
  const {root}=fixture(t);
  const hours=[{at:now-HOUR,expected:1,channels:['private-channel'],rights:3,values:{ES:{total:3,priority:1,categories:{security:1}}}}];
  for(let i=0;i<2;i++)archiveDays(root,hours,now);
  assert.deepEqual(localDays(root,'ES',now,3,90),[{date:'2026-03-02',observed:1,covered:1,total:3,priority:1}]);
  assert.deepEqual(localDays(root,'ES',now,4,90),[]);
  const file=join(root,'../series/2026-03-02.json');
  assert.doesNotMatch(readFileSync(file,'utf8'),/private-channel/);
  symlinkSync(file,join(root,'../series/2026-03-01.json'));
  assert.equal(localDays(root,'ES',now,3,90).length,1);
});
test('background rollup defers under pressure, shares work, persists via business writer and survives reopen',async t=>{
  const {db,path,put}=fixture(t);
  put('current');
  recordCoverage(db,[{sourceId:'a',enabled:true,lastSuccessAt:stamp(now-10)}],now-10);
  let pressure=true,calls=0;
  const hourly=new HourlySeries({options:{databasePath:path},getStatus:()=>({resourcePressure:{state:pressure?'critical':'normal'}}),
    request:(op,input)=>{assert.equal(op,'analysis.persist');calls++;return saveHours(db,input.record);}},false);
  hourly.schedule(now);assert.ok(!hourly.pending);
  pressure=false;hourly.schedule(now);hourly.schedule(now);
  await hourly.pending;await hourly.stop();assert.equal(calls,1);
  const second=new Database(path,{readonly:true});
  try{assert.equal(validHours(second,now)[0].values.ES.total,1);}finally{second.close();}
});
test('comparison denominators use sampled type and days, not the current publication volume',t=>{
  const {db,root}=fixture(t);
  const file=new Database(join(root,'year.db'));
  file.exec("PRAGMA user_version=1; CREATE TABLE batches(key,digest,receivedAt); CREATE TABLE records(id,date,country,region,topic,title,url,source,eventCode,detectedAt,batch); INSERT INTO batches VALUES('gd','1','2025-01-03');");
  for(const [id,date,country,eventCode] of [['1','01','ES',null],['2','02','UY',null],['3','01','ES','15']])
    file.prepare("INSERT INTO records VALUES(?,?,?,'EU','geo','Title',?,'example.org',?,null,'gd')").run(id,'2025-01-'+date,country,'https://example.org/'+id,eventCode);
  file.close();
  const data=readWorld(db,'countries.comparison',{country:'ES',year:'2025'},root,now);
  assert.equal(data.coverage.missing.length,11);
  const {headline,candidate}=data.items[0].groups;
  assert.equal(headline.share,.5);assert.equal(headline.days,2);assert.equal(headline.perDay,.5);
  assert.equal(candidate.share,1);
  assert.equal(readWorld(db,'countries.comparison',{country:'ES'},null,now).coverage.historyEnabled,false);
  assert.throws(()=>parseOperationQuery({},getOperation('countries.comparison')));
  assert.throws(()=>parseOperationQuery({hours:'10000'},getOperation('countries.activity')));
});
test('word frequencies stay separate by language and silent observations cannot interrupt reading',()=>{
  const rows=['en','es'].flatMap(language=>[1,2,3].map(id=>({language,publisherId:'p'+id,id,headline:'Índigo índigo'})));
  assert.equal(trends(rows,[],false).length,2);
  assert.ok(trends(rows,[],false).every(t=>t.total===3&&t.change===null));
  const card={key:'case/1',notify:true,severity:'low'};
  assert.equal(interrupts(card),false);
  assert.equal(interrupts({...card,change:'correction'}),true);
  assert.equal(interrupts({...card,severity:'elevated'}),true);
  assert.equal(interrupts({...card,notify:false,change:'correction'}),false);
});
