// No usa proveedores, credenciales, noticias reales, bases del usuario ni puertos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './testSetup.cjs';
import { migrate } from '../storage/migrate.js';
import { SqlNewsArchive } from '../storage/sqlNewsArchive.js';
import { RssCanonicalPipeline } from '../services/news/rssCanonicalPipeline.js';
import { buildCanonicalRssCatalog } from '../services/news/rssCanonicalCatalog.js';

import Database from 'better-sqlite3';
import {NewsSelectionTracker} from '../../frontend/js/newsFeedModel.js';
import {SqlNewsCorpus} from '../storage/sqlNewsCorpus.js';
import {articleIdentity} from '../services/news/articleIdentity.js';
import {parseFeedArticles} from '../services/news/providers/rssProvider.js';
import {normalizeArticles} from '../services/normalizeService.js';
import {NewsArchive} from '../services/research/newsArchive.js';

const published = '2026-10-12T10:00:00Z';
const reference = Date.parse(published);

async function replay({link, restart, future = true, other = false, change = false}) {
  const root = tmpdir();
  const space = statfsSync(root);
  assert.ok(space.bavail * space.bsize > 512 * 2 ** 20, 'Falta margen temporal para el ensayo');
  const dir = mkdtempSync(join(root, 'ogid-kan36-'));
  const dirStat = lstatSync(dir);
  const filename = join(dir, 'fixture.sqlite');
  let clock = reference + (future ? -600000 : 60000);
  const now = () => clock;
  let name = 'Alfa', title = 'Mar Rojo', db, archive, pipeline;
  const incoming = [], snapshots = [];
  function xml() {
    const url = link ? '<link>https://' + name.toLowerCase() + '.example.org/origen</link>' : '';
    return '<rss><channel><title>Diario ' + name + '</title><item><title>' + title + '</title>'
      + url + '<description>Reporte de prueba en el Mar Rojo</description><pubDate>'
      + published + '</pubDate></item></channel></rss>';
  }
  function open() {
    db = new Database(filename);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    assert.equal(db.pragma('synchronous', {simple: true}), 2);
    migrate(db);
    archive = new SqlNewsArchive(db, {now});
    const host = name.toLowerCase();
    const feed = {feedId:host, sourceId:host, label:'Diario ' + name,
      url:'https://' + host + '.example.org/feed', minPollIntervalMs:1};
    pipeline = new RssCanonicalPipeline({
      catalog:buildCanonicalRssCatalog({primaryFeeds:[feed]}), now, random:() => .5,
      fetchImpl:async () => new Response(xml()),
      onCollected:rows => {
        for (const row of rows) incoming.push([row.id, row.provenance.publishedAtQuality]);
        archive.ingest(rows);
      }
    });
  }
  async function close() {
    try { await pipeline?.stop(); }
    finally {
      pipeline = undefined;
      try { archive?.close(); }
      finally { archive = undefined; if (db?.open) db.close(); }
    }
  }
  try {
    open();
    for (let i=0; i<2; ++i) {
      if (i) {
        clock += 600000;
        if (other) name = 'Beta';
        if (change) title = 'Mar Rojo · corrección del comunicado';
        if (restart) { await close(); open(); }
      }
      const result = await pipeline.runCycle();
      assert.equal(result.meta.feedStatus[0].status, 'ok');
      if(future&&!other&&!change){
        assert.equal(incoming.at(-1)[1],i?'source':'future');
        if(i)assert.equal(incoming[0][0],incoming[1][0]);
      }
      const rows = db.prepare('SELECT article_id AS id, payload_json FROM articles ORDER BY article_id').all();
      if(other&&i){
        assert.equal(db.prepare('SELECT count(DISTINCT source_id) AS n FROM article_sources').get().n,2);
        assert.equal(new Set(incoming.map(([id])=>archive.getItem(id).article.id)).size,2);
      }
      snapshots.push(rows.map(row => ({id:row.id, content:JSON.parse(row.payload_json).contentRevision})));
    }
    assert.equal(snapshots[0].length, 1);
    return { incoming, first:snapshots[0][0], last:snapshots[1] };
  } finally {
    await close();
    const current = lstatSync(dir);
    assert.ok(current.isDirectory() && current.ino === dirStat.ino && current.dev === dirStat.dev);
    assert.ok(readdirSync(dir, {withFileTypes:true}).every(item => item.isFile()
      && /^fixture\.sqlite(?:-shm|-wal|-journal)?$/.test(item.name)));
    rmSync(dir, {recursive:true});
  }
}

for (const restart of [false,true]) {
  const mode = restart ? 'tras reapertura' : 'en la misma sesión';
  for (const link of [false,true]) {
    const subject = link ? 'B · con URL' : 'A · sin URL';
    test(subject + ' · misma noticia al pasar de fecha futura a válida · ' + mode, async t => {
      const result = await replay({link,restart});
      t.diagnostic(JSON.stringify(result));
      assert.equal(result.last.length, 1, 'El mismo XML produjo dos publicaciones');
      assert.equal(result.last[0].id, result.first.id, 'Se perdió la identidad ya emitida');
      assert.equal(result.last[0].content, result.first.content, 'El reloj por sí solo creó una revisión material');
    });
  }
}
for (const link of [false,true]) {
  const mode = link ? 'con URL' : 'sin URL';
  test('control · misma fecha ya admisible y mismo editor · ' + mode, async () => {
    const result = await replay({link, restart:true, future:false});
    assert.deepEqual(result.last, [result.first]);
  });
  test('C · dos editores con el mismo titular y fecha conservan dos publicaciones · ' + mode, async t => {
    const result = await replay({link, restart:true, future:false, other:true});
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.incoming.length, 2);
    assert.notEqual(result.incoming[0][0], result.incoming[1][0]);
    assert.equal(result.last.length, 2, 'Se fusionaron dos editores distintos por compartir titular y fecha');
    assert.ok(result.last.some(row => row.id === result.first.id));
  });
}
test('control · una corrección real en la misma URL mantiene ID y cambia contenido', async () => {
  const result = await replay({link:true, restart:true, future:false, change:true});
  assert.equal(result.last.length, 1);
  assert.equal(result.last[0].id, result.first.id);
  assert.equal(result.last[0].content, result.first.content + 1);
});

function sampleArticle({publisher='Diario Alfa',route='canal-a',guid='',at=published,headline='Mar Rojo',link='',clock=reference}={}){
  const [article]=parseFeedArticles('<rss><channel><title>'+publisher+'</title><item><title>'+headline+'</title>'
    +(link?'<link>'+link+'</link>':'')+(guid?'<guid isPermaLink="false">'+guid+'</guid>':'')
    +(at?'<pubDate>'+at+'</pubDate>':'')+'</item></channel></rss>',publisher,{sourceId:route},1,clock);
  return {...article,id:articleIdentity(article),receivedAt:new Date(clock).toISOString()};
}

test('the five-minute threshold affects validation alone',()=>{
  const rows=[-300001,-300000,-299999].map(delta=>sampleArticle({clock:reference+delta}));
  assert.deepEqual(rows.map(a=>a.provenance.publishedAtQuality),['future','source','source']);
  assert.equal(new Set(rows.map(a=>a.id)).size,1);
  assert.equal(rows[0].publishedAt,null);
  assert.equal(rows[1].publishedAt,new Date(reference).toISOString());
  for(const a of rows){
    assert.equal(a.provenance.sourceDate.raw,published);
    assert.equal(a.provenance.sourceDate.zone,'Z');
    assert.equal(a.provenance.sourceDate.precision,'second');
    assert.equal(a.provenance.publishedAtBasis,'pubDate');
  }
  assert.equal(sampleArticle({at:null}).publishedAt,null);
  const a={publisher:'Diario Alfa',title:'Mar Rojo',publishedAt:published};
  assert.equal(articleIdentity(a),articleIdentity({...a,receivedAt:'2026-10-12T09:50:00Z'}));
  assert.equal(new Set(rows.map(a=>normalizeArticles([a])[0].identity)).size,1);
});

test('scoped GUID survives correction and another route, a republication and a later bulletin stay distinct',()=>{
  const a=sampleArticle({guid:'001'});
  const another=sampleArticle({guid:'001',route:'canal-b'});
  const correction=sampleArticle({guid:'001',headline:'Corrección'});
  const b=sampleArticle({guid:'001',publisher:'Diario Beta'});
  assert.equal(a.id,another.id);
  assert.equal(a.id,correction.id);
  assert.notEqual(a.id,b.id);
  const later=sampleArticle({at:'2026-10-12T17:00:00Z'});
  assert.notEqual(sampleArticle().id,later.id);
  const archive=new NewsArchive({now:()=>reference});
  archive.ingest([a,another,b,correction,later,sampleArticle()]);
  assert.equal(archive.records.size,4);
  const story=archive.getItem(a.id).article;
  assert.equal(story.contentRevision,2);
  assert.equal(story.provenances.length,2);
  assert.equal(story.excerpt,null);
  assert.equal(story.publisherId,null);
  assert.notEqual(story.id,archive.getItem(b.id).article.id);
});

test('archive metadata is searchable after re-evaluation without re-emitting a material change',()=>{
  let now=reference-600000;
  const archive=new NewsArchive({now:()=>now});
  const changes=[];
  archive.onIngest=rows=>changes.push(...rows);
  const first=sampleArticle({clock:now});
  archive.ingest([first]);
  const before=archive.getItem(first.id).article;
  now=reference;
  archive.ingest([sampleArticle()]);
  const after=archive.getItem(first.id).article;
  assert.equal(after.id,before.id);
  assert.equal(after.contentRevision,1);
  assert.equal(after.archiveFirstSeenAt,before.archiveFirstSeenAt);
  assert.equal(after.archiveChangedAt,before.archiveChangedAt);
  assert.equal(after.publishedAt,new Date(reference).toISOString());
  assert.equal(after.provenance.publishedAtQuality,'source');
  assert.equal(changes.length,1);
  assert.equal(archive.search({from:new Date(reference).toISOString()}).total,1);
});

test('previous schema payload, replay, correction and withdrawal keep ID and aliases',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ogid-news-legacy-'));
  const file=join(dir,'fixture.sqlite');
  let db,archive;
  const close=()=>{archive?.close();if(db?.open)db.close();};
  t.after(()=>{close();rmSync(dir,{recursive:true});});
  let time=reference-600000;
  function open(){
    db=new Database(file);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    migrate(db);
    archive=new SqlNewsArchive(db,{now:()=>time});
  }
  open();
  const original=sampleArticle({clock:time});
  const oldId='article-a9ed1f2c9f80b79b0ccc8dc6b5c56dfd';
  const oldAlias='news-36e4b00c989f655c03b019628bae0b31';
  const first=new Date(time).toISOString();
  // Prior rows have no raw date, scoped GUID or identity metadata.
  const legacy={id:oldId,originalIds:[oldAlias],title:original.title,sourceName:'Diario Alfa',provider:'rss',
    sourceId:'canal-a',url:null,publishedAt:null,updatedAt:null,excerpt:null,usagePolicy:'headline-only-link-out',
    provenance:{publishedAtQuality:'future',publishedAtBasis:'pubDate'},provenances:[],revision:1,contentRevision:1,
    receivedAt:first,archiveFirstSeenAt:first,archiveLastSeenAt:first,archiveChangedAt:first};
  db.transaction(()=>archive.save(legacy))();
  close();
  time=reference;
  open();
  const current=sampleArticle();
  archive.ingest([current]);
  close();open();
  archive.ingest([current]);
  for(const key of [oldId,oldAlias,current.id]){
    const record=archive.getItem(key).article;
    assert.equal(record.id,oldId);
    assert.equal(record.contentRevision,1);
    assert.equal(record.archiveFirstSeenAt,first);
  }
  assert.equal(archive.search({from:new Date(reference).toISOString()}).total,1);
  assert.equal(db.prepare('SELECT payload_json FROM article_revisions WHERE article_id=? AND revision=1').get(oldId).payload_json,JSON.stringify(legacy));
  const other=sampleArticle({publisher:'Diario Beta',route:'canal-b'});
  archive.ingest([{...other,aliases:['ambiguous']},{...current,aliases:['ambiguous']}]);
  assert.throws(()=>archive.getItem('ambiguous'),{code:'NEWS_ALIAS_AMBIGUOUS'});
  assert.notEqual(archive.getItem(other.id).article.id,oldId);
  const linked=sampleArticle({link:'https://alfa.example.org/story'});
  archive.ingest([linked]);
  const publishedId=archive.getItem(linked.id).article.id;
  archive.ingest([{...linked,title:'Corrección de la fuente'}]);
  archive.ingest([{...linked,title:'Retirada del comunicado',publicationStatus:'withdrawn'}]);
  close();open();
  const last=archive.getItem(publishedId).article;
  assert.equal(last.contentRevision,3);
  assert.equal(last.publicationStatus,'withdrawn');
  assert.equal(db.prepare('SELECT count(*) n FROM article_revisions WHERE article_id=?').get(publishedId).n,3);
  const corpus=new SqlNewsCorpus(archive);
  try{
    const rows=await corpus.getArchiveFeed({q:'Mar Rojo'});
    assert.equal(rows.news.length,2);
    assert.equal(new Set(rows.news.map(row=>row.identity)).size,2);
  }finally{corpus.close();}
  assert.deepEqual(db.pragma('foreign_key_check'),[]);
  assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
});


test('rechecking source time, historical arrivals and fixtures never announce breaking news',()=>{
  let now=reference-600000;
  const tracker=new NewsSelectionTracker({now:()=>now});
  tracker.observe([sampleArticle({clock:now})],'first');
  now=reference;
  const old=sampleArticle({at:'2020-01-01T10:00:00Z'});
  const fictitious={...sampleArticle({headline:'Simulated'}),synthetic:true};
  assert.deepEqual(tracker.observe([sampleArticle(),old,fictitious],'next'),{newIds:[],updatedIds:[]});
});

test('one committed receipt per time evaluation, no additional ingest for 304 or a stable 200',async t=>{
  let time=reference-300001, status=200;
  const deliveries=[];
  const pipeline=new RssCanonicalPipeline({
    now:()=>time,random:()=>0.5,
    catalog:buildCanonicalRssCatalog({primaryFeeds:[{feedId:'a',sourceId:'a',label:'Alfa',url:'https://example.org/a',minPollIntervalMs:1}]}),
    fetchImpl:async()=>new Response(status===304?null:'<rss><channel><title>Alfa</title><item><title>A</title><pubDate>'+published+'</pubDate></item></channel></rss>',{status}),
    onCollected:rows=>deliveries.push(...rows)
  });
  t.after(()=>pipeline.stop());
  await pipeline.runCycle();
  const changedAt=pipeline.state('a').lastContentChangeAt;
  for(status of [200,200,304]){
    time+=1000;
    await pipeline.runCycle();
    assert.equal(pipeline.state('a').lastContentChangeAt,changedAt);
  }
  assert.equal(deliveries.length,2);
  assert.equal(deliveries[0].id,deliveries[1].id);
  assert.deepEqual(deliveries.map(x=>x.provenance.publishedAtQuality),['future','source']);
});

test('search labels are routes, conflicting claims remain candidates and restricted excerpts stay private',()=>{
  const discovery=(label,sourceId)=>parseFeedArticles(
    '<rss><channel><title>'+label+'</title><item><title>Reporte de agencia</title><source>Diario Alfa</source>'
    +'<guid>report-1</guid><pubDate>'+published+'</pubDate></item></channel></rss>',
    label,{type:'generated_search',sourceId,queryProvider:'google-news-rss'},1,reference)[0];
  const a=discovery('Query A','a'),b=discovery('Query B','b');
  assert.equal(articleIdentity(a),articleIdentity(b));
  const archive=new NewsArchive({now:()=>reference});
  archive.ingest([{...a,description:'RESTRICTED'},{...b,usagePolicy:'standard-link-out',description:'RESTRICTED'}]);
  const {article}=archive.getItem(articleIdentity(a));
  assert.equal(article.provenances.length,2);
  assert.equal(article.publisherResolution.candidateName,'Diario Alfa');
  assert.equal(article.publisherId,null);
  assert.equal(article.originChainId,null);
  assert.doesNotMatch(JSON.stringify(article),/RESTRICTED/);
  const [conflict]=parseFeedArticles('<rss><channel><title>Search</title><item><title>Agency</title>'
    +'<link>https://www.bbc.com/story</link><source>Reuters</source></item></channel></rss>');
  assert.equal(conflict.publisherId,null);
  assert.equal(conflict.publisherResolution.reason,'conflicting-identities');
});
