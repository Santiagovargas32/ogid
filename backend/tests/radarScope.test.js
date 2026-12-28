import test from 'node:test';
import assert from 'node:assert/strict';
import {parseFeedArticles} from '../services/news/providers/rssProvider.js';
import {normalizeArticles} from '../services/normalizeService.js';
import {classifyRssArticle} from '../services/news/rssClassifier.js';
import {projectPublication} from '../services/news/publicationRights.js';
import {permittedArticle} from '../utils/researchProjection.js';
import {NewsArchive} from '../services/research/newsArchive.js';
import {comparisonFacts} from '../services/news/comparisonFacts.js';

const row={id:'restricted',provider:'rss',title:'Bitcoin update',description:'Missile strike in Iran with civilian casualties',
  content:'Missile strike in Russia',language:'en',url:'https://example.org/a',publishedAt:'2026-03-01T10:00:00Z'};

test('restricted words cannot influence location, severity, conflict or summaries',()=>{
  for(const usagePolicy of [undefined,'headline-only-link-out',{mode:'unknown'}]){
    const input={...row,usagePolicy};
    const [normalized]=normalizeArticles([input]);
    assert.deepEqual(normalized.countryMentions,[]);
    assert.equal(normalized.conflict.totalWeight,0);
    assert.deepEqual(normalized.sentiment,normalizeArticles([{title:row.title}])[0].sentiment);
    assert.equal(classifyRssArticle(input).summary,'');
    assert.deepEqual(comparisonFacts(projectPublication(normalized)).entities,[]);
    assert.doesNotMatch(JSON.stringify(projectPublication(normalized)),/Russia|Iran/);
  }
  const [licensed]=normalizeArticles([{...row,usagePolicy:'standard-link-out'}]);
  assert.deepEqual(licensed.countryMentions,['IR']);
  assert.ok(licensed.conflict.totalWeight>0);
});

test('a later restriction invalidates derived metadata even on the next permissive retry',()=>{
  const archive=new NewsArchive();
  const allowed={...row,usagePolicy:'standard-link-out'};
  archive.ingest([allowed]);
  const original=archive.getItem(row.id).article;
  assert.ok(original.countryMentions.includes('IR'));
  for(const next of [{...row,usagePolicy:'headline-only-link-out'},allowed]){
    archive.ingest([next]);
    const current=archive.getItem(row.id).article;
    for(const result of [current,projectPublication(original,current)]){
      assert.deepEqual(result.countryMentions,[]);
      assert.equal(result.excerpt,null);
      assert.ok(!result.topicTags?.includes('conflict'));
      assert.equal(result.classification.textScope,'headline');
    }
  }
});

test('Atom keeps both independent clocks, the original offset, language and alternate link',()=>{
  const xml=`<feed><title>Office</title><entry xml:lang="es"><title><![CDATA[Informe & datos]]></title>
    <link rel="self" href="https://example.org/self"/><link rel='alternate' href='https://example.org/story'/>
    <published>2026-03-01T10:00:00Z</published><updated>2026-03-02T10:00:00+02:00</updated>
    <category term="Política"/><category term="Política"/></entry></feed>`;
  const [article]=parseFeedArticles(xml,'feed',{topics:['source-only']});
  assert.equal(article.url,'https://example.org/story');
  assert.equal(article.language,'es');
  assert.deepEqual(article.itemCategories,['Política']);
  assert.equal(article.publishedAt,'2026-03-01T10:00:00.000Z');
  assert.equal(article.updatedAt,'2026-03-02T08:00:00.000Z');
  assert.equal(permittedArticle(article).provenance.sourceUpdatedDate.zone,'+02:00');
  const [day]=parseFeedArticles('<rss><channel><item><title>News</title><pubDate>2026-03-25</pubDate></item></channel></rss>');
  assert.equal(day.publishedAt,null);
  assert.equal(day.provenance.sourceDate.precision,'day');
});
