import {CycleContinuations} from './cycleContinuations.js';
import {projectPublication,withdrawn} from '../services/news/publicationRights.js';
import {SqlNewsArchive} from './sqlNewsArchive.js';
import {timeline} from '../services/news/redSeaFixture.js';
import {mapTimeline} from '../services/news/mapFixture.js';
import {articleIdentity} from '../services/news/articleIdentity.js';

const sets = new Map([['red-sea-v1', timeline], ['mapa', mapTimeline]]);
export function demoNews(db, operation, {scenario='red-sea-v1', includeMap=false, includeReceipt=false}={}) {
  const fixture = sets.get(scenario);
  if (!fixture) throw Error('Unknown fixture');
  if (operation === 'demo.seed') {
    if (db.prepare('SELECT 1 FROM articles LIMIT 1').get()) throw Error('Demo requires an empty database');
    let clock = Date.parse(timeline[0].time);
    const archive = new SqlNewsArchive(db, {now:()=>clock});
    try {
      db.transaction(()=>{
        for (const row of includeMap ? [...timeline,...mapTimeline] : timeline) {
          clock = Date.parse(row.time) + 2000;
          archive.ingest([{id:articleIdentity(row), url:row.url, title:row.title, provider:'rss',
            ...(row===timeline.at(-1)?{revisionReason:'correction'}:{}),
            publishedAt:row === timeline.at(-1) ? timeline[0].time : row.time,
            receivedAt:new Date(clock).toISOString(), usagePolicy:'headline-only-link-out',
            source:row.host, sourceId:'feed-'+row.host, synthetic:true}]);
        }
        if(includeReceipt){
          const jobs=new CycleContinuations(db,{now:()=>clock});
          const jobId='lab-news';
          jobs.admit({jobId,scope:'news',phase:'archive',input:{index:0}});
          jobs.advance({...jobs.claim({jobId,owner:'only'}),transitionId:'first',phase:'stored'});
        }
      }).immediate();
    } finally { archive.close(); }
  }

  // Closed manifest, at most twelve indexed aliases in one SQLite snapshot.
  const manifest = new Map(fixture.map(row=>[articleIdentity(row),row]));
  const aliases = [...manifest.keys()];
  return db.transaction(()=>{
    const rows = db.prepare(`SELECT a.article_id AS id, a.revision, a.payload_json, i.alias
      FROM article_aliases i JOIN articles a USING(article_id)
      WHERE i.alias IN (${aliases.map(()=>'?').join(',')})
      ORDER BY a.received_at DESC,a.article_id LIMIT 12`).all(...aliases);
    return rows.flatMap(({id,revision,payload_json,alias})=>{
      const row = manifest.get(alias);
      const article = projectPublication(JSON.parse(payload_json));
      if (withdrawn(article) || !article.synthetic || article.url !== row.url) return [];
      const agency=scenario==='red-sea-v1' && row.host==='a';
      const replica=row.origin==='a' && !agency;
      // The correction time comes from the exercise independently of the
      // SQLite observation clock. Never infer one from the other.
      const history=agency ? db.prepare('SELECT payload_json FROM article_revisions WHERE article_id=? ORDER BY revision LIMIT 2')
        .pluck().all(id).map(value=>JSON.parse(value)) : [article];
      const versions=history.flatMap(value=>{
        const permitted=projectPublication(value,article);
        if (withdrawn(permitted) || !permitted.synthetic || permitted.url!==row.url) return [];
        const correction=agency && permitted.revisionReason==='correction';
        return [{number:permitted.contentRevision, title:permitted.title,
          reason:correction?'correction':'initial', observedAt:permitted.archiveChangedAt,
          editorialAt:correction?timeline.at(-1).time:permitted.publishedAt}];
      });
      return [{id, title:article.title, source:new URL(row.url).hostname, revision, versions,
        discovery:article.sourceId, publisherName:agency?'Agencia A':null,
        replica, citedOrigin:replica?'Agencia A':null,
        publishedAt:article.publishedAt, synthetic:true, provider:'rss', url:row.url,
        countryMentions:row.countryMentions || [], place:row.place ?? null}];
    });
  }).deferred();
}
