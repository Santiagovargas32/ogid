import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import {ResourceAdmission} from '../storage/resourceAdmission.js';
import {VolumeBudget} from '../storage/volumeBudget.js';
import {storagePeak} from '../storage/resourceWork.js';
import { migrate } from '../storage/migrate.js';
import { SqlNewsArchive } from '../storage/sqlNewsArchive.js';
import { CycleContinuations } from '../storage/cycleContinuations.js';
import { SituationStore } from '../storage/situations.js';
import { createSocketServer } from '../websocket/socketServer.js';
import { articleIdentity, canonicalizeArticleUrl } from '../services/news/articleIdentity.js';
import { buildCanonicalRssCatalog } from '../services/news/rssCanonicalCatalog.js';
import { RssCanonicalPipeline } from '../services/news/rssCanonicalPipeline.js';

import {iso,timeline,bulletin} from '../services/news/redSeaFixture.js';

// Editorial target for KAN-36..43. Never feed these labels into the classifier.
const expected = {
  event: 'red-sea-port-1', precision: 'region', occurredAt: null, cause: null,
  closure: { withdrawnBy: [0,12], deniedBy: 10, uncorrected: [1,2,3,4,5,6,7,8,9] },
  delays: { supportedBy: [10,11] }, origins: ['a','authority','local']
};
test('red-sea-v1 labels distinguish republication, contradiction and revision', () => {
  assert.equal(new Set(timeline.map(p => p.url)).size, 12);
  assert.deepEqual([...new Set(timeline.map(p => p.origin))], expected.origins);
  assert.deepEqual(expected.delays.supportedBy.map(i => timeline[i].origin), ['authority','local']);
  assert.ok(expected.closure.uncorrected.every(i => timeline[i].origin === 'a' && timeline[i].title === bulletin));
  assert.equal(timeline[0].url, timeline[12].url);
  assert.equal(canonicalizeArticleUrl('https://A.example.org/port/?utm_source=r&b=2&a=1#x'), timeline[0].url + '?a=1&b=2');
  assert.equal(articleIdentity(timeline[0]), 'news-d2a61e571944fe060e2da1751b67be1c');
  assert.equal(articleIdentity({ ...timeline[0], url: timeline[0].url + '?utm_source=s' }), articleIdentity(timeline[12]));
  const noUrl = { title: bulletin, publisher: 'Agency A', publishedAt: iso('08:00') };
  assert.equal(articleIdentity(noUrl), articleIdentity({...noUrl, publisher:' agency  a ', fetchedAt:iso('09:05')}));
  assert.notEqual(articleIdentity(noUrl), articleIdentity({...noUrl, publisher:'Local'}));
});

function io() {
  if (process.platform !== 'linux') return {};
  return Object.fromEntries(readFileSync('/proc/self/io','utf8').trim().split('\n').map(line => {
    const [key,value] = line.split(': ');
    return [key, Number(value)];
  }));
}
function measurements(file, transactions) {
  const samples = {};
  const wal = () => statSync(file + '-wal',{throwIfNoEntry:false})?.size || 0;
  function start(job) {
    const initial = transactions(), bytes = io(), before = wal(), cpu = process.cpuUsage(), begin = performance.now();
    return () => {
      const ms = performance.now() - begin, usage = process.cpuUsage(cpu), end = io();
      const delta = k => k in end ? end[k] - bytes[k] : null;
      (samples[job] ??= []).push({ms, tx: transactions()-initial, cpuUs:usage.user + usage.system, rss:process.memoryUsage.rss(),
        read:delta('read_bytes'), write:delta('write_bytes'), rchar:delta('rchar'), wchar:delta('wchar'), wal:wal()-before});
    };
  }
  function report() {
    return Object.fromEntries(Object.entries(samples).map(([job,rows]) => {
      const times = rows.map(r => r.ms).sort((a,b) => a-b);
      const percentile = p => +times[Math.ceil(p * rows.length)-1].toFixed(3);
      const sum = k => rows[0][k] === null ? null : rows.reduce((acc,r) => acc + r[k], 0);
      return [job, { n:rows.length, ms:+sum('ms').toFixed(3), p50:percentile(.5), p95:percentile(.95),
        tx:sum('tx'), cpuUs:sum('cpuUs'), peakRss:Math.max(...rows.map(r => r.rss)), read:sum('read'), write:sum('write'),
        rchar:sum('rchar'), wchar:sum('wchar'), walGrowth:sum('wal') }];
    }));
  }
  return {start, report, wal};
}

test('red-sea-v1 real RSS, FULL archive, replay after lost ACK and ordered WS invalidations', {timeout:20000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'ogid-red-sea-')), file = join(dir,'fixture.sqlite');
  const metrics = measurements(file, () => tx), server = createServer(), readers = [];
  let clock = Date.parse(iso('08:00')), db, archive, journal, changes = 0, tx = 0;
  const now = () => clock;
  const state = { news: [] };
  const sockets = createSocketServer({server,stateManager:{getSnapshot:() => state}});
  t.after(async () => {
    await Promise.all(readers.map(async ws => {
      if (ws.readyState === WebSocket.OPEN) { ws.close(1000); await once(ws,'close'); }
      else ws.terminate();
    }));
    await sockets.close();
    server.close();
    archive?.close();
    if (db?.open) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  function open() {
    db = new Database(file,{verbose:sql => { if (/^COMMIT/i.test(sql)) tx++; }});
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    db.pragma('wal_autocheckpoint=0');
    assert.equal(db.pragma('synchronous',{simple:true}),2);
    migrate(db);
    archive = new SqlNewsArchive(db,{now});
    journal = new CycleContinuations(db,{now});
  }
  // Optional paired measurement on the pilot SSD. Keep the same logical
  // clock, HTTP fixtures, single writer, receipts and two WS consumers.
  let admissionGate,disks;
  if(process.env.OGID_RADAR_BENCH==='1'){
    admissionGate=new ResourceAdmission({enabled:true});
    disks=new VolumeBudget({databasePath:file});
    t.after(async()=>{await disks.close();await admissionGate.close();});
    await admissionGate.start();await disks.start();
  }
  const startup = metrics.start('startup');
  open();
  startup();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  for (let i=0;i<2;i++) {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/ws');
    readers.push(ws);
    assert.equal(JSON.parse((await once(ws,'message'))[0]).type,'ws:ready:v2');
  }
  const pipelines = new Map(), ages = [];
  for (const [index,entry] of timeline.entries()) {
    clock = Date.parse(entry.time) + 2000;
    let response, fromCommit, incoming = null;
    const feed = {feedId:entry.host, sourceId:'feed-' + entry.host, label:entry.host, url:'https://' + entry.host + '.example.org/feed',minPollIntervalMs:1};
    if (!pipelines.has(entry.host)) {
      const pipe = new RssCanonicalPipeline({catalog:buildCanonicalRssCatalog({primaryFeeds:[feed]}), now,
        random:() => .5, fetchImpl:async () => pipe.reply(), onCollected:rows => pipe.persistBatch(rows)});
      pipelines.set(entry.host,pipe);
    }
    const pipe = pipelines.get(entry.host);
    const date = index === 12 ? timeline[0].time : entry.time;
    const xml = '<rss><channel><item><title>' + entry.title + '</title><link>' + entry.url +
      '?utm_source=fixture</link><pubDate>' + new Date(date).toUTCString() + '</pubDate></item></channel></rss>';
    pipe.reply = () => new Response(xml,{headers:{ETag:'"v' + index + '"'}});
    const jobId = 'red-sea-' + index;
    if(disks){
      const probe=metrics.start('resources');
      admissionGate.assert('acquisition');
      await disks.refresh('SSD');
      disks.reserve(jobId,storagePeak('rss.fetch',{},Buffer.byteLength(xml),disks.policy));
      disks.dispatch(jobId);
      probe();
    }
    const admission = metrics.start('intent');
    journal.admit({jobId,scope:'news',phase:'archive',input:{index}});
    const step = {...journal.claim({jobId,owner:'only-writer'}),phase:'done',complete:true,transitionId:'commit-' + index};
    admission();
    if (index === 12) {
      const retry = metrics.start('failedAttempt');
      pipe.persistBatch = () => journal.advance(step, () => { throw Object.assign(Error('quota'),{code:'SQLITE_FULL'}); });
      await assert.rejects(pipe.runCycle(),{code:'SQLITE_FULL'});
      assert.equal(journal.get({jobId}).cursor,0);
      assert.equal(archive.getItem(articleIdentity(entry)).article.revision,1);
      assert.equal(pipe.state(entry.host).etag,'"v0"');
      retry();
    }
    const capture = metrics.start('rss');
    pipe.persistBatch = rows => {
      capture();
      assert.equal(rows.length,1);
      incoming = rows[0];
      assert.equal(incoming.id,articleIdentity(entry));
      ages.push(Date.parse(incoming.receivedAt) - Date.parse(entry.time));
      const committed = metrics.start('archive');
      response = journal.advance(step, () => archive.ingest(rows));
      committed();
      fromCommit = metrics.start('commitToBoth');
    };
    await pipe.runCycle();
    disks?.finish(jobId);
    assert.equal(response?.cursor,1);
    assert.equal(db.inTransaction,false);
    const read = metrics.start('detail');
    const stored = archive.getItem(incoming.id).article;
    assert.equal(stored.title,entry.title);
    assert.equal(stored.publishedAt,date);
    assert.equal(stored.url,entry.url);
    assert.equal(stored.contentRevision,index === 12 ? 2 : 1);
    assert.equal(stored.revision,index === 12 ? 2 : 1);
    if (entry.host === 'a') {
      assert.equal(stored.id,'article-270d8a25e2d6c5d8354def961744e4cd');
      assert.equal(stored.receivedAt,'2026-10-12T08:00:02.000Z');
    }
    read();
    if (!index) {
      const recovery = metrics.start('restart');
      archive.close(); db.close(); open();
      assert.equal(journal.advance(step, () => assert.fail('duplicate effect')).replayed,true);
      assert.deepEqual(archive.getItem(incoming.id).article,stored);
      recovery();
      pipe.persistBatch = () => assert.fail('unchanged RSS must not rewrite the archive');
      clock += 1000;
      const repeat = metrics.start('repeat');
      await pipe.runCycle();
      clock += 1000;
      pipe.reply = () => new Response(null,{status:304});
      assert.equal((await pipe.runCycle()).meta.feedStatus[0].status,'not-modified');
      repeat();
    }
    const delivery = metrics.start('wsPair');
    const pending = readers.map(ws => once(ws,'message'));
    state.news = [{id:stored.id, revision:stored.revision}];
    sockets.broadcast('update',state);
    changes++;
    for (const [raw] of await Promise.all(pending)) {
      assert.ok(raw.length <= 65536);
      const msg = JSON.parse(raw);
      assert.equal(msg.type,'state:revision:v2');
      assert.equal(msg.data.revision,changes);
    }
    delivery();
    fromCommit();
  }
  assert.deepEqual([...new Set(ages)],[2000]);
  const maintenance = metrics.start('situations');
  const situations = new SituationStore(db,{now});
  for (let i=0;i<50 && situations.processPage({limit:8}).hasMore;i++) assert.ok(i<49);
  maintenance();
  const count = table => db.prepare('SELECT count(*) n FROM ' + table).get().n;
  assert.equal(count('articles'),12);
  assert.equal(count('article_revisions'),13);
  assert.equal(count('article_aliases'),12);
  assert.equal(count('article_sources'),12);
  // Ten identical reports share one candidate. The denial and the account
  // of delays lack a documentary link, so neither is automatically merged.
  assert.equal(count('news_comparison_publication_versions'),13);
  assert.equal(count('news_comparison_groups'),4);
  assert.equal(count('situation_entities'),3);
  assert.equal(count('situation_outbox'),13);
  const related=situations.list().items.find(row=>row.title===timeline[12].title);
  assert.equal(related.editorialChange,'correction');
  const revisions=situations.revisions({id:related.id});
  assert.equal(revisions.assessment.sample.publications,10);
  assert.equal(revisions.assessment.sample.independentOrigins,null);
  assert.equal(revisions.items.filter(row=>row.editorialChange==='first').length,1);
  assert.equal(revisions.items.filter(row=>row.title===bulletin).length,10);
  assert.equal(count('geopolitical_alerts'),0);
  assert.equal(sockets.getHealth().pendingMessages,0);
  const versions = db.prepare('SELECT payload_json FROM article_revisions WHERE article_id=? ORDER BY revision').all('article-270d8a25e2d6c5d8354def961744e4cd');
  assert.deepEqual(versions.map(row => JSON.parse(row.payload_json).title),[bulletin,timeline[12].title]);
  assert.deepEqual(journal.pending(),[]);
  assert.equal(db.prepare("SELECT count(*) n FROM situation_entities WHERE kind='incident'").get().n,0);
  assert.deepEqual(db.pragma('foreign_key_check'),[]);
  const checkpoint = metrics.start('passive');
  const [cut] = db.pragma('wal_checkpoint(PASSIVE)');
  checkpoint();
  assert.equal(cut.log,cut.checkpointed);
  if(disks)t.diagnostic(JSON.stringify({control:admissionGate.status(),volumes:disks.snapshot()}));
  t.diagnostic(JSON.stringify({version:'red-sea-v1',tx,wal:metrics.wal(),cut,groups:count('news_comparison_groups'),
    situations:count('situation_entities'),outbox:count('situation_outbox'),pending:sockets.getHealth().pendingMessages,
    jobs:metrics.report()}));
});
