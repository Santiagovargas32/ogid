import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrate} from '../storage/migrate.js';
import {readWorld} from '../services/world/read.js';
import {assess,recordCoverage} from '../services/world/indices.js';
import {artwork} from '../services/news/articleArtwork.js';
import {parseFeedArticles} from '../services/news/providers/rssProvider.js';
import {projectOperation} from '../utils/researchProjection.js';
import {getOperation} from '../contracts/ogidOperations.js';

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
 const first=read();
 assert.equal(first.total,3);assert.equal(first.items[0].excerpt,null);
 const next=read({cursor:first.nextCursor});
 assert.equal(next.items[0].id,'gd-1');
 const projected=projectOperation(getOperation('world.archive'),next);
 assert.equal(projected.items[0].publishedAt,null);
 assert.equal(projected.items[0].detectedAt,'2026-02-01');
 assert.equal(read({country:'CO',cursor:first.nextCursor}).error,'CURSOR_EXPIRED');
 assert.equal(read({},null).total,1);
 db.prepare("UPDATE articles SET payload_json=?").run(JSON.stringify({...a,url:'https://example.org/a',publicationStatus:'withdrawn'}));
 assert.equal(read().total,1);
 assert.equal(read().items[0].kind,'candidate');
 db.close();
});

test('media is denied by default, licensed credits require an exact trusted origin and current permission',()=>{
 const source={sourceId:'rss-guardian-world'};
 const xml='<rss><channel><item><title>A report</title><link>https://www.theguardian.com/world</link><media:content url="https://i.guim.co.uk/picture.jpg"><media:license href="https://creativecommons.org/licenses/by/4.0/"/><media:credit>Photographer</media:credit></media:content></item></channel></rss>';
 const row={...parseFeedArticles(xml,'RSS',source)[0],...source};
 assert.equal(artwork(row)?.credit,'Photographer');
 for(const change of [{artwork:null},{sourceId:'other'},{leadImageUrl:'http://127.0.0.1/x.jpg'},{publicationStatus:'withdrawn'}])assert.equal(artwork({...row,...change}),null);
});
