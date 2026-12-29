import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {mkdtempSync,rmSync,mkdirSync,symlinkSync,copyFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrate} from '../storage/migrate.js';
import {archiveTopic} from '../services/world/topics.js';
import {readWorld} from '../services/world/read.js';
import {assess,recordCoverage} from '../services/world/indices.js';
import {artwork} from '../services/news/articleArtwork.js';
import {parseFeedArticles} from '../services/news/providers/rssProvider.js';
import {projectOperation} from '../utils/researchProjection.js';
import {getOperation} from '../contracts/ogidOperations.js';

test('archive topics cover diplomacy and economic policy without asserting an alert',()=>{
 for(const title of ['UN security council members condemn attack','El canciller pide una tregua','政府が発表','Governo em negociação','مجلس الأمن يجتمع'])
   assert.equal(archiveTopic(title,[]),'geo',title);
 for(const title of ['El banco central de Uruguay interviene','Federal Reserve announces policy','L’économie française','الصين وتوقعات التضخم'])
   assert.equal(archiveTopic(title,[]),'economy',title);
 assert.equal(archiveTopic('Allies condemn strikes against Cuba',[],['CU']),'geo');
 for(const title of ['A new theatre opens','El delantero marca tres goles','A heart attack on the pitch'])
   assert.equal(archiveTopic(title,[]),'other',title);
});

test('closed-day country scores need independently covered history and explicit evidence on each axis',()=>{
 const db=new Database(':memory:');migrate(db);
 const end=Date.parse('2026-01-31'),day=86400000;
 for(let d=0;d<15;d++)for(let i=1;i<=4;i++){
   const now=end-day*d-i*day/4;
   recordCoverage(db,[{sourceId:'rss-1',enabled:true,lastSuccessAt:new Date(now).toISOString()}],now);
 }
 const w=Object.fromEntries(db.prepare("SELECT * FROM runtime_meta WHERE key LIKE 'world.coverage.%'").all().map(row=>[row.key.slice(-10),JSON.parse(row.value_json)]));
 const a={id:'a',at:end-1000,country:'ES',factor:'conflict',gravity:5,transition:'escalation',supported:true,evidence:[1]};
 const b={...a,id:'b',factor:'debt',gravity:2};
 assert.equal(assess('ES',end,w,[a]).combined,null);
 assert.equal(assess('ES',end,w,[a,{...b,withdrawn:true}]).combined,null);
 const result=assess('ES',end,w,[a,b]);
 assert.equal(result.geopolitical,30);assert.equal(result.economic,10);assert.equal(result.combined,20);
 w['2026-01-29'].gap=true;
 assert.equal(assess('ES',end,w,[a,b]).combined,null);
 db.close();
});

test('read active and historical data on one revision without resurrecting withdrawals',t=>{
 const dir=mkdtempSync(join(tmpdir(),'ogid-history-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const db=new Database(':memory:');migrate(db);
 const h=new Database(join(dir,'2026-02.sqlite'));
 h.exec(`PRAGMA user_version=1;
 CREATE TABLE batches(key,digest,receivedAt);
 CREATE TABLE records(id,date,country,region,topic,title,url,source,eventCode,detectedAt,batch);
 INSERT INTO batches VALUES('batch1','a','2026-05-01');
 INSERT INTO records VALUES('gd-1','2026-02-01','ES','EU','economy','El PIB de España sube','https://example.org/a','example.org',null,'2026-02-01','batch1');
 INSERT INTO records VALUES('gd-2','2026-02-01','ES','EU','geo',null,'https://example.org/2','example.org','19','2026-02-01','batch1');`);
 h.close();
 const a={id:'a',title:'El banco central de España sube los tipos',url:'https://example.org/live',receivedAt:'2026-03-01T10:00:00Z',revision:1,usagePolicy:'headline-only-link-out',excerpt:'private'};
 db.prepare("INSERT INTO articles VALUES('a','title',null,null,null,'2026-03-01','2026-03-01',1,'headline-only-link-out',?)").run(JSON.stringify(a));
 const read=(query={},root=dir)=>readWorld(db,'world.archive',{limit:1,country:'ES',...query},root,Date.parse('2026-03-02'));
 const byLanguage=read({from:'2026-02-01',to:'2026-02-28',language:'es'});
 assert.equal(byLanguage.items[0].language,'es');assert.equal(byLanguage.total,1);
 assert.equal(byLanguage.coverage.activeRecords,1);
 assert.equal(read({from:'2025-12-01',to:'2026-01-31'}).coverage.missing.join(','),'2025-12,2026-01');
 assert.equal(read({topic:'focus'}).total,3);
 const first=read();
 assert.equal(first.total,3);assert.equal(first.items[0].excerpt,null);
 // A fresh publication in March must not invalidate February's frozen page.
 const feb=read({to:'2026-02-28'});
 db.prepare("INSERT OR REPLACE INTO runtime_meta VALUES('news.meta',?)").run(JSON.stringify({revision:2}));
 const febNext=read({to:'2026-02-28',cursor:feb.nextCursor});
 assert.equal(febNext.revision,feb.revision);
 const next=read({cursor:first.nextCursor});
 assert.equal(next.items[0].id,'gd-1');
 const projected=projectOperation(getOperation('world.archive'),next);
 assert.equal(projected.items[0].publishedAt,null);
 assert.equal(projected.items[0].detectedAt,'2026-02-01');
 assert.equal(read({country:'CO',cursor:first.nextCursor}).error,'CURSOR_EXPIRED');
 assert.equal(read({},null).total,1);
 db.prepare("UPDATE runtime_meta SET value_json=? WHERE key='news.meta'").run(JSON.stringify({rightsEpoch:1,revision:2}));
 assert.equal(read({to:'2026-02-28',cursor:feb.nextCursor}).error,'CURSOR_EXPIRED');
 db.prepare("UPDATE articles SET payload_json=?").run(JSON.stringify({...a,url:'https://example.org/a',publicationStatus:'withdrawn'}));
 assert.equal(read().total,1);
 assert.equal(read().items[0].kind,'candidate');
 db.close();
});

test('disk discovery follows actual calendar rows in monthly, annual and nested files across years',t=>{
 const dir=mkdtempSync(join(tmpdir(),'ogid-years-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const db=new Database(':memory:');migrate(db);
 const read=(query={})=>readWorld(db,'world.archive',query,dir,Date.parse('2032-03-20'));
 const put=(name,dates)=>{
   const h=new Database(join(dir,name));
   h.exec(`PRAGMA user_version=1;
   CREATE TABLE batches(key,digest,receivedAt);
   CREATE TABLE records(id,date,country,region,topic,title,url,source,eventCode,detectedAt,batch);`);
   for(const date of dates){
     const key=date.startsWith('2002')?'official/argentina/'+date:'events/'+date;
     h.prepare("INSERT INTO batches VALUES(?,?,'2031-02-01')").run(key,key);
     h.prepare("INSERT INTO records VALUES(?,?,'AR','LATAM','economy','Central bank considers rate cuts',?,'example.org',null,?,?)").run(
       'id-'+date,date,'https://example.org/'+date,date,key);
   }
   h.close();
 };
 put('2002.sqlite',['2002-01-11','2002-07-12']);
 assert.equal(read().total,2);
 mkdirSync(join(dir,'2029'));
 put('2029/2029-03.sqlite',['2029-03-12']);
 put('additional.db',['2029-03-21','2030-01-02']);
 put('earlier.sqlite3',['1998-06-11']);
 copyFileSync(join(dir,'2002.sqlite'),join(dir,'copy.sqlite'));
 symlinkSync(join(dir,'2002.sqlite'),join(dir,'link.sqlite'));
 writeFileSync(join(dir,'unrelated.db'),'unrelated');
 const page=read({limit:3});
 assert.equal(page.total,6);
 assert.deepEqual(page.coverage.availableYears,['2030','2029','2002','1998']);
 assert.equal(page.coverage.databases,4);assert.equal(page.coverage.duplicates,1);assert.equal(page.coverage.skipped,2);
 assert.equal(page.coverage.months.find(m=>m.month==='2029-03').days,2);
 assert.deepEqual(page.items.map(v=>v.date),['2030-01-02','2029-03-21','2029-03-12']);
 const next=read({cursor:page.nextCursor,limit:3});
 assert.deepEqual(next.items.map(v=>v.date),['2002-07-12','2002-01-11','1998-06-11']);
 const official=read({episode:'argentina',from:'2002-01-01',to:'2002-01-31'});
 assert.equal(official.total,1);assert.equal(official.items[0].publishedDate,'2002-01-11');
 assert.equal(official.items[0].detectedAt,null);
 assert.equal(official.items[0].kind,'official');
 const pressDb=new Database(join(dir,'2002.sqlite'));
 pressDb.exec(`INSERT INTO batches VALUES('press/argentina/test','a','2020-05-01');
 INSERT INTO records VALUES('press1','2002-01-03','AR','LATAM','economy','El peso argentino','https://example.org/press','example.org',null,'2002-01-03','press/argentina/test');`);
 pressDb.close();
 const press=read({episode:'argentina',language:'es'});
 assert.equal(press.total,1);assert.equal(press.items[0].kind,'press');
 assert.equal(read({episode:'argentina',kind:'official'}).total,2);
 assert.equal(read({kind:'headline',from:'2002-01-01',to:'2002-12-31'}).total,0);
 assert.equal(read({from:'2029-03-01',to:'2030-01-31'}).total,3);
 db.close();
});

test('media is denied by default, licensed credits require an exact trusted origin and current permission',()=>{
 const source={sourceId:'rss-guardian-world'};
 const xml='<rss><channel><item><title>A report</title><link>https://www.theguardian.com/world</link><media:content url="https://i.guim.co.uk/picture.jpg"><media:license href="https://creativecommons.org/licenses/by/4.0/"/><media:credit>Photographer</media:credit></media:content></item></channel></rss>';
 const row={...parseFeedArticles(xml,'RSS',source)[0],...source};
 assert.equal(artwork(row)?.credit,'Photographer');
 for(const change of [{artwork:null},{sourceId:'other'},{leadImageUrl:'http://127.0.0.1/x.jpg'},{publicationStatus:'withdrawn'}])assert.equal(artwork({...row,...change}),null);
});
