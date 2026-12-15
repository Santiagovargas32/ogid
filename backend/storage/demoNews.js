import {SqlNewsArchive} from './sqlNewsArchive.js';
import {timeline} from '../services/news/redSeaFixture.js';
import {mapTimeline} from '../services/news/mapFixture.js';
import {articleIdentity} from '../services/news/articleIdentity.js';

const sets = new Map([['red-sea-v1', timeline], ['mapa', mapTimeline]]);
export function demoNews(db, operation, {scenario='red-sea-v1', includeMap=false}={}) {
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
            publishedAt:row === timeline.at(-1) ? timeline[0].time : row.time,
            receivedAt:new Date(clock).toISOString(), usagePolicy:'headline-only-link-out',
            source:row.host, sourceId:'feed-'+row.host, synthetic:true}]);
        }
      }).immediate();
    } finally { archive.close(); }
  }

  // Closed manifest, at most twelve indexed aliases in one SQLite snapshot.
  const manifest = new Map(fixture.map(row=>[articleIdentity(row),row]));
  const aliases = [...manifest.keys()];
  const rows = db.prepare(`SELECT a.article_id AS id, a.revision, a.payload_json, i.alias
    FROM article_aliases i JOIN articles a USING(article_id)
    WHERE i.alias IN (${aliases.map(()=>'?').join(',')})
    ORDER BY a.received_at DESC,a.article_id LIMIT 12`).all(...aliases);
  return rows.flatMap(({id,revision,payload_json,alias})=>{
    const row = manifest.get(alias);
    const article = JSON.parse(payload_json);
    if (article.publicationStatus === 'withdrawn' || article.url !== row.url) return [];
    return [{id, title:article.title, source:new URL(row.url).hostname, revision,
      publishedAt:article.publishedAt, synthetic:true, provider:'rss', url:row.url,
      countryMentions:row.countryMentions || [], place:row.place ?? null}];
  });
}
