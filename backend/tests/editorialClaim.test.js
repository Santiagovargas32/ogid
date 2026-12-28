import Database from 'better-sqlite3';
import {migrate} from '../storage/migrate.js';
import {SituationStore} from '../storage/situations.js';
import {SqlAwarenessStore} from '../storage/sqlAwarenessStore.js';
import {rssAlerts,situationCards,matchesProfile} from '../../frontend/js/awareness.js';
import {classifyNews} from '../services/news/newsClassification.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {editorialClaim,editorialTransition} from '../services/news/editorialClaim.js';

const cases=JSON.parse(readFileSync(new URL('./fixtures/editorialCases.json',import.meta.url)));
const groups=Map.groupBy(cases,item=>item.testGroup);
for(const rows of groups.values()){
  const contexts=new Map();
  for(const {id,input,oracle} of rows.sort((a,b)=>a.order-b.order)){
    test('editorial rules and transition '+id,()=>{
      const claim=editorialClaim(input,{lab:true});
      assert.ok(claim);
      const previous=contexts.get(claim.contextKey);
      const change=editorialTransition(input,claim,previous,{now:Date.parse(input.observedAt)});
      if(change!=='none')contexts.set(claim.contextKey,claim);
      for(const tag of oracle.requiredTopics)assert.ok(claim.topics.includes(tag),tag);
      for(const tag of oracle.forbiddenTopics||[])assert.ok(!claim.topics.includes(tag),tag);
      const result={...claim,change,observationCount:claim.observations?.length,
        unknownLevelsStayNull:claim.observations?.every(row=>row.level===null)};
      for(const [key,value] of Object.entries(oracle))
        if(!['requiredTopics','forbiddenTopics'].includes(key))assert.deepEqual(result[key],value,id+' '+key);
      if(change!=='none'){
        for(const patch of [{synthetic:true},{admitted:false},{dataMode:'demo'},{publishedAt:null},{stale:true}]){
          assert.equal(editorialTransition({...input,...patch},claim,previous,{now:Date.parse(input.observedAt)}),'none');
        }
      }
    });
  }
}

const inputFor=id=>cases.find(row=>row.id===id).input;

test('identifiers, scope and issuer constrain editorial decisions',()=>{
  const direct=inputFor('C01'),now=Date.parse(direct.observedAt);
  for(const patch of [{sourceRole:'press'},{channel:'rss'},{language:'uk'},{title:'Bitget suspends ETHUSDT perpetual futures trading'}]){
    const input={...direct,...patch};
    assert.equal(editorialTransition(input,editorialClaim(input),null,{now}),'none');
  }
  assert.equal(editorialClaim(direct,{profile:{venue:'Bitget',pair:'BTCUSDT',product:'spot'}}).btcScope,'related');
  assert.equal(editorialClaim({...inputFor('C05'),verifiedInScope:false}).btcScope,'related');
  assert.equal(editorialClaim(inputFor('G15')).allowExactPoint,false);
  const meeting=inputFor('I07'),minutes=inputFor('I09');
  assert.equal(editorialClaim(meeting).contextKey,editorialClaim(minutes).contextKey);
  assert.notEqual(editorialClaim(meeting).contextKey,editorialClaim({...meeting,body:'Board of Governors'}).contextKey);
  assert.notEqual(editorialClaim(meeting).contextKey,editorialClaim({...meeting,meetingId:'different'}).contextKey);
});

test('the official journal preserves decisions, schedules, scope and vintages at a frozen cut',t=>{
  const db=new Database(':memory:');
  t.after(()=>db.close());
  migrate(db);
  let now=0;
  const store=new SituationStore(db,{now:()=>now});
  const awareness=new SqlAwarenessStore(db);
  const entries=[];
  store.syncRadar({entries});
  function append(key,patch={}){
    const input={...inputFor(key),...patch};
    now=Date.parse(input.observedAt);
    const eventId='doc-'+key;
    const event={eventId,source:{sourceId:input.sourceId,official:true},revision:1,
      title:input.title,kind:'editorial_document',status:'released',dataMode:'observed',
      publishedAt:input.publishedAt,observedAt:input.observedAt,canonicalUrl:'https://example.org/'+eventId,
      document:input};
    awareness.events.set(eventId,event);
    entries.push([input.sourceId,eventId,1]);
    store.syncRadar({entries});
    store.processPage();
    return store.list().items[0];
  }
  for(const keys of [['I01','I02','I03'],['I07','I08','I09'],['M04','M05','M06'],['C01','C03'],['G00','G07']]){
    const rows=keys.map(key=>append(key));
    assert.equal(new Set(rows.map(row=>row.id)).size,1);
    const id=rows[0].id;
    const versions=store.revisions({id});
    assert.equal(versions.assessment.sample.publications,keys.length);
    assert.equal(versions.assessment.trend.direction,'insufficient');
    const history=versions.items.reverse();
    assert.equal(history.length,keys.length);
    for(const [index,key] of keys.entries()){
      const {oracle}=cases.find(row=>row.id===key);
      const frozen=store.detail({id,atSequence:history[index].sequence});
      assert.equal(frozen.entity.editorialChange,oracle.change,key);
      const [card]=situationCards([frozen.entity],Date.parse(inputFor(key).observedAt));
      assert.equal(card.notify,oracle.change!=='none',key);
      if(key==='I07'||key==='I01')assert.ok(matchesProfile(card,'agenda'));
      if(key==='M05')assert.ok(matchesProfile(card,'macro'));
      if(key==='C01')assert.ok(matchesProfile(card,'crypto'));
      if(key==='G00')assert.ok(matchesProfile(card,'geo'));
      assert.equal(situationCards([{...frozen.entity,historical:true}],now)[0].notify,false);
      assert.equal(frozen.entity.editorial.stage,oracle.stage,key);
      assert.equal(frozen.items.length,index+1);
      assert.ok(frozen.items.some(row=>row.sourceUrl.endsWith('doc-'+key)));
      if(oracle.value)assert.equal(frozen.entity.editorial.value,oracle.value);
      assert.equal(frozen.entity.editorial.scheduledAt,inputFor(key).scheduledAt||null);
      if(key==='M05')assert.doesNotMatch(JSON.stringify(frozen),/revised to 0\.2/);
    }
  }
  assert.equal(db.prepare('SELECT count(*) n FROM geopolitical_alerts').get().n,0);
  const series=knownAt=>store.list({knownAt,profile:'macro',action:'cpi'}).items[0]?.editorial?.value;
  assert.equal(series(inputFor('M04').observedAt),undefined);
  assert.equal(series(new Date(Date.parse(inputFor('M05').observedAt)-1).toISOString()),undefined);
  assert.equal(series(inputFor('M05').observedAt),'0.3');
  assert.equal(series(inputFor('M06').observedAt),'0.2');
  const first=store.list({profile:'macro',limit:1});
  assert.ok(first.nextCursor);
  assert.throws(()=>store.list({profile:'crypto',cursor:first.nextCursor}),{code:'SITUATION_INVALID_CURSOR'});
  assert.equal(store.list({profile:'crypto',limit:1}).items[0].editorial.action,'trading.resumed');
  assert.equal(store.list({profile:'agenda',body:'FOMC',stage:'scheduled',atSequence:4}).items.length,1);
  assert.equal(store.status().domainSequence,13);
  assert.equal(store.status().outboxSequence,13);
  store.syncRadar({entries:[]});
  assert.doesNotMatch(JSON.stringify(store.list()),/Bitget|FOMC|SEC|Odesa|CPI/);
});

test('high headline weight does not turn a denial or forecast into a new alert',()=>{
  for(const key of ['G01','G02','G03']){
    const row=inputFor(key);
    const {classification,level}=classifyNews({text:row.title});
    const result=rssAlerts([{...row,classification,threatLevel:level,provider:'rss',
      dataMode:'observed',publishedAtQuality:'source'}],Date.parse(row.observedAt));
    assert.equal(result.length,key==='G01'?1:0);
  }
});

test('rate endpoints retain decimal precision and unknown levels',()=>{
  const base=inputFor('I08');
  const range=editorialClaim({...base,title:'FOMC raises federal funds target range to 4.125–4.50 percent from 4.00–4.25 percent'});
  assert.deepEqual(range.endpointDeltaBp,[12.5,25]);
  assert.equal(range.deltaBp,null);
  assert.deepEqual(range.previousRangePct,['4.00','4.25']);
  assert.equal(editorialClaim(inputFor('M01')).levelPct,null);
  assert.equal(editorialClaim(inputFor('M05')).surprise,null);
});
