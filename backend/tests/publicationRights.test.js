// Sin proveedores, credenciales ni datos previos. Una SQLite desechable por caso.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lstatSync, mkdtempSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import './testSetup.cjs';
import { migrate } from '../storage/migrate.js';
import { SqlNewsArchive } from '../storage/sqlNewsArchive.js';
import { SqlNewsCorpus } from '../storage/sqlNewsCorpus.js';
import { articleIdentity, publicationDate, publisherScope } from '../services/news/articleIdentity.js';
import { parseFeedArticles } from '../services/news/providers/rssProvider.js';

const now = () => Date.parse('2026-10-12T10:04:00Z');
const title = 'Boletín del puerto';
const excerpt = 'Resumen de prueba del puerto';
const url = 'https://alfa.example.org/noticia/1';

function rss({publisher='Diario Alfa', link='', headline=title, guid='A001', feed='canal-a'}={}) {
  const xml = '<rss><channel><title>' + publisher + '</title><item><title>' + headline + '</title>' +
    '<description>' + excerpt + '</description><guid isPermaLink="false">' + guid + '</guid>' +
    (link ? '<link>' + link + '</link>' : '') + '<pubDate>2026-10-12T10:00:00Z</pubDate></item></channel></rss>';
  const [v] = parseFeedArticles(xml, publisher, {type:'rss', sourceId:feed}, 1, now());
  return {...v, id:articleIdentity(v), receivedAt:new Date(now()).toISOString()};
}

async function replay(inputs, check) {
  const fs = statfsSync(tmpdir());
  assert.ok(fs.bavail * fs.bsize > 512 * 2**20, 'Sin margen para la prueba temporal');
  const dir = mkdtempSync(join(tmpdir(), 'ogid-kan36-publicaciones-'));
  const identity = lstatSync(dir);
  const filename = join(dir, 'fixture.sqlite');
  async function opened(task) {
    const db = new Database(filename);
    let archive;
    try {
      db.pragma('journal_mode=WAL');
      db.pragma('synchronous=FULL');
      assert.equal(db.pragma('synchronous', {simple:true}), 2);
      migrate(db);
      archive = new SqlNewsArchive(db, {now});
      return await task(archive, db);
    } finally {
      try { archive?.close(); } finally { if (db.open) db.close(); }
    }
  }
  try {
    let first;
    for (const row of inputs) {
      await opened(archive => {
        archive.ingest([row]);
        first ??= archive.getItem(row.id).article;
      });
    }
    await opened(async (archive, db) => {
      const corpus = new SqlNewsCorpus(archive);
      try {
        const { news } = await corpus.getArchiveFeed({q:'Boletín'});
        const count = db.prepare('SELECT count(*) FROM articles').pluck().get();
        await check({first, news, count, archive});
      } finally { corpus.close?.(); }
    });
  } finally {
    const current = lstatSync(dir);
    assert.ok(current.isDirectory() && current.ino === identity.ino && current.dev === identity.dev);
    assert.ok(readdirSync(dir,{withFileTypes:true}).every(x => x.isFile() &&
      /^fixture\.sqlite(?:-shm|-wal|-journal)?$/.test(x.name)));
    rmSync(dir, {recursive:true});
  }
}

for (const [label, rows] of [
  ['aparece el enlace', [rss(), rss({link:url})]],
  ['desaparece el enlace', [rss({link:url}), rss()]],
  ['solo cambia un UTM', [rss({link:url}), rss({link:url+'?utm_source=prueba'})]]
]) {
  test('Mismo editor, GUID, fecha y titular cuando ' + label, async () => {
    assert.ok(rows[0].provenance.guidHash);
    assert.equal(rows[0].provenance.guidHash, rows[1].provenance.guidHash);
    assert.deepEqual(publisherScope(rows[0]), publisherScope(rows[1]));
    await replay(rows, ({first,news,count,archive}) => {
      assert.equal(count, 1, 'Se duplicó la publicación en SQLite');
      assert.equal(news.length, 1);
      for (const row of rows) {
        const value = archive.getItem(row.id).article;
        assert.equal(value.id, first.id, 'Se perdió un ID anterior');
        assert.equal(value.contentRevision, first.contentRevision);
      }
    });
  });
}

test('El mismo GUID de editores diferentes identifica dos publicaciones', async () => {
  const a = rss(), b = rss({publisher:'Diario Beta', feed:'canal-b'});
  await replay([a,b], ({news,count,archive}) => {
    assert.equal(count, 2);
    assert.equal(news.length, 2);
    assert.notEqual(archive.getItem(a.id).article.id, archive.getItem(b.id).article.id);
  });
});

test('La corrección material en el mismo enlace sí cambia la versión', async () => {
  const a = rss({link:url}), b = rss({link:url,headline:'Boletín del puerto corregido'});
  await replay([a,b], ({first,archive,count}) => {
    const current = archive.getItem(b.id).article;
    assert.equal(count, 1);
    assert.equal(current.id, first.id);
    assert.equal(current.contentRevision, first.contentRevision + 1);
  });
});

const open = {...rss({link:url}), usagePolicy:'standard-link-out', description:excerpt};
test('Una retirada no vuelve a entregar el titular ni el extracto en el feed de archivo', async () => {
  await replay([open, {...open, publicationStatus:'withdrawn'}], ({news}) => {
    // Se admite omisión o marcador neutro, sin pedir el borrado de la auditoría privada.
    assert.equal(news.some(row => JSON.stringify(row).includes(title) || JSON.stringify(row).includes(excerpt)),
      false, 'La búsqueda sigue exponiendo el texto retirado');
  });
});
test('Una restricción explícita impide volver a ampliar el extracto por repetición', async () => {
  const restricted = {...open,usagePolicy:'headline-only-link-out'};
  await replay([open,restricted,open], ({news}) => {
    assert.equal(news.length, 1);
    assert.equal(Boolean(news[0].excerpt), false);
  });
});
test('Sin política de uso acreditada el feed no amplía el contenido al extracto', async () => {
  const missing = {...open, provenance:{...open.provenance}};
  delete missing.usagePolicy;
  delete missing.provenance.contentPolicy;
  await replay([missing], ({news}) => {
    assert.equal(news.length, 1);
    assert.equal(Boolean(news[0].excerpt), false, 'Extracto visible sin política acreditada');
  });
});

for (const stamp of ['2026-02-30T10:00:00Z','2026-04-31T09:00:00Z']) {
  test('Fecha civil inexistente ' + stamp, () => {
    const value = publicationDate(stamp, now());
    assert.equal(value.publishedAt, null, 'Se normalizó a otro día una fecha imposible');
    assert.equal(value.publishedAtQuality, 'invalid');
  });
}
test('Conservar un día bisiesto válido', () => {
  assert.equal(publicationDate('2024-02-29T10:00:00Z', now()).publishedAt, '2024-02-29T10:00:00.000Z');
});
test('Respetar el desplazamiento UTC explícito', () => {
  assert.equal(publicationDate('2026-10-12T10:00:00+02:00', now()).publishedAt, '2026-10-12T08:00:00.000Z');
});

import {deduplicateRssArticles} from '../services/news/rssDeduplicator.js';
import {SituationStore} from '../storage/situations.js';
import {projectPublication} from '../services/news/publicationRights.js';

test('Reenlace, repetición y dos rutas conservan enlace, clave y procedencia',async()=>{
  const a=rss(), b=rss({link:url,feed:'otra'}), c=rss({link:url+'?utm_source=third'});
  await replay([a,b,a,c,b],({count,archive,first})=>{
    assert.equal(count,1);
    const item=archive.getItem(c.id).article;
    assert.equal(item.id,first.id);
    assert.equal(item.url,url);
    assert.equal(item.contentRevision,1);
    assert.ok(item.provenances.some(p=>!p.url));
    assert.ok(item.provenances.some(p=>p.url===url&&p.sourceId==='otra'));
  });
  for (const pair of [[a,b],[b,a]]) {
    const {items}=deduplicateRssArticles(pair);
    assert.equal(items.length,1);
    assert.equal(items[0].url,url);
    assert.equal(items[0].provenances.length,2);
  }
});

test('No hay puente ante GUID reciclado, conflicto de URL o ámbito desconocido',async()=>{
  const a=rss({link:url}), b=rss({link:url+'/different'});
  const later=rss();
  later.publishedAt=later.provenance.sourceDate.raw=later.provenance.sourceDate.instant='2026-10-12T10:01:00Z';
  later.id=articleIdentity(later);
  const unknown=link=>({title,provider:'rss',url:link,provenance:{...a.provenance,sourceType:'generated_search'}});
  const candidates=[a,b,rss(),later,unknown(''),unknown(url+'/opaque')];
  assert.equal(deduplicateRssArticles(candidates).items.length,6);
  await replay([...candidates,a,b],({count,archive})=>{
    assert.equal(count,6);
    assert.equal(archive.getItem(a.id).article.url,url);
    assert.equal(archive.getItem(b.id).article.url,b.url);
    assert.equal(archive.getItem(later.id).article.url,null);
  });
});

test('Calendario de fuente antes del desplazamiento de zona, RSS y Atom',async()=>{
  for(const stamp of ['Thu, 31 Apr 2026 09:00:00 GMT','1900-02-29','2026-04-00','2026-13-01','2026-02-29T23:59:59-05:00']){
    assert.equal(publicationDate(stamp,now()).publishedAtQuality,'invalid',stamp);
  }
  assert.equal(publicationDate('2000-02-29T00:01:00+05:30',now()).publishedAt,'2000-02-28T18:31:00.000Z');
  assert.equal(publicationDate('Wed, 31 Dec 2025 23:59:59 -0200',now()).publishedAt,'2026-01-01T01:59:59.000Z');
  const stamp='2026-04-31T12:15:00+02:00';
  const [v]=parseFeedArticles('<feed><entry><title>'+title+'</title><published>'+stamp+'</published></entry></feed>','Alfa',{},1,now());
  await replay([{...v,id:articleIdentity(v)}],({first})=>{
    assert.equal(first.publishedAt,null);
    assert.equal(first.provenance.publishedAtQuality,'invalid');
    assert.deepEqual(first.provenance.sourceDate,{raw:stamp,zone:'+02:00',precision:'second',instant:null});
    assert.equal(first.receivedAt,new Date(now()).toISOString());
  });
});

test('Una retirada se aplica a cortes históricos, incluso antes de consumir la invalidación',async()=>{
  const secret='Missile strike in Kyiv privateAlpha';
  const report={...open,title:secret,language:'en',threatLevel:'critical',description:'privateExcerpt near Kyiv',excerpt:'privateExcerpt near Kyiv'};
  await replay([report],async({archive,first})=>{
    const db=archive.db;
    const corpus=new SqlNewsCorpus(archive);
    const store=new SituationStore(db,{now});
    const groups=archive.comparisonStore;
    const drain=()=>{ for(let i=0;i<30;i++) if(!store.processPage().hasMore)return;assert.fail('continuation'); };
    const check=value=>assert.doesNotMatch(JSON.stringify(value),/privateAlpha|privateExcerpt/);
    try {
      drain();
      assert.equal(first.excerpt,report.excerpt);
      const groupId=groups.list({articleId:first.id}).items[0].groupId;
      const claims=groups.detail({groupId}).items[0].claims;
      assert.equal(claims.length,2);
      const situation=store.list().items[0];
      assert.ok(situation);
      assert.match(JSON.stringify(store.alerts()),/privateAlpha/);
      const cut=store.upper();
      const watermark=db.prepare('SELECT max(rowid) FROM article_revisions').pluck().get();
      const historical=()=>corpus.readAnalytical({asOf:new Date(now()).toISOString(),revisionWatermark:watermark});
      assert.match(JSON.stringify(await historical()),/privateExcerpt/);
      await corpus.read({now:now()});
      archive.ingest([{id:'other',title:'Russia daily',url:url+'/other',publishedAt:report.publishedAt}]);
      const page=archive.search({limit:1});
      assert.ok(page.nextCursor);
      archive.ingest([{...report,title:secret+' updated',revisionReason:'correction'}]);
      drain();
      archive.ingest([{id:report.id,publicationStatus:'withdrawn'}]);
      assert.throws(()=>archive.search({cursor:page.nextCursor}),{code:'CURSOR_EXPIRED'});
      assert.equal(archive.search({q:'privateAlpha'}).total,0);
      archive.ingest([{...report,publicationStatus:'published'}]);
      assert.equal(archive.getItem(report.id).article.contentRevision,3);
      assert.equal(archive.getItem(first.id).article.publicationStatus,'withdrawn');
      check(projectPublication(first,archive.getItem(first.id).article));
      check(await corpus.read({now:now()}));
      check(await historical());
      check(await corpus.getArchiveFeed());
      for(const claim of claims)assert.throws(()=>groups.claim({claimId:claim.claimId}),{code:'COMPARISON_NOT_FOUND'});
      for (let i=0;i<2;i++) {
        check(groups.list());check(groups.detail({groupId}));check(groups.changes());
        check(store.alerts());check(store.list());check(store.changes());
        check(store.detail({id:situation.id,atSequence:cut}));
        check(store.revisions({id:situation.id}));
        drain();
      }
      assert.equal(db.prepare('SELECT count(*) FROM article_permitted_excerpts WHERE article_id=?').pluck().get(first.id),2);
      assert.deepEqual(db.pragma('foreign_key_check'),[]);
    }finally{corpus.close();}
  });
});

test('Reapertura después de rectificación, retirada y reintento no recupera textos',async()=>{
  await replay([open,{...open,title:title+' updated'},{...open,publicationStatus:'withdrawn'},open],({archive,count,first,news})=>{
    assert.equal(count,1);
    assert.deepEqual(news,[]);
    const current=archive.getItem(open.id).article;
    assert.equal(current.contentRevision,3);
    assert.equal(current.id,first.id);
    assert.equal(current.title,undefined);
    assert.equal(current.excerpt,undefined);
    assert.equal(current.publicationStatus,'withdrawn');
  });
});

import {checkArticleDependencies} from '../storage/articleDependencies.js';

test('Inventario de referencias directas y derivadas de publicación',async()=>{
  await replay([open],({archive})=>{
    assert.deepEqual(checkArticleDependencies(archive.db),{missing:[],unknown:[]});
    archive.db.exec('CREATE TABLE new_reference(article_id TEXT)');
    assert.deepEqual(checkArticleDependencies(archive.db).unknown,['new_reference']);
  });
});

test('El derecho más estricto también protege extractos históricos, cachés y reivindicaciones',async()=>{
  await replay([open],async({archive,first})=>{
    const groups=archive.comparisonStore;
    const groupId=groups.list({articleId:first.id}).items[0].groupId;
    const claim=groups.detail({groupId}).items[0].claims[1];
    assert.equal(claim.text,excerpt);
    const corpus=new SqlNewsCorpus(archive);
    try {
      assert.equal((await corpus.getArchiveFeed()).news[0].excerpt,excerpt);
      archive.ingest([{...open,usagePolicy:'unknown'}]);
      archive.ingest([open]);
      assert.equal(archive.getItem(open.id).article.excerpt,null);
      assert.equal((await corpus.getArchiveFeed()).news[0].excerpt,null);
      assert.throws(()=>groups.claim({claimId:claim.claimId}),{code:'COMPARISON_NOT_FOUND'});
      assert.equal(projectPublication(first,archive.getItem(open.id).article).excerpt,null);
    }finally{corpus.close();}
  });
});
