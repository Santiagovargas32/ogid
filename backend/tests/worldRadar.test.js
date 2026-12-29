import test from 'node:test';
import assert from 'node:assert/strict';
import {localRadar} from '../localRadar.js';
import {classifyNews,radarMentions} from '../services/news/newsClassification.js';
import {parseFeedArticles} from '../services/news/providers/rssProvider.js';
import {rotationProgress} from '../services/awareness/macroShadow.js';

test('world editions opt in separately, with bounded transport and publisher deduplication',()=>{
 const feeds=localRadar({OGID_RADAR_RSS:'1',OGID_RADAR_REGIONS:'all'}).news.rssFeeds;
 assert.equal(feeds.length,95);
 assert.equal(new Set(feeds.map(f=>f.sourceId)).size,95);
 assert.ok(feeds.every(f=>f.url.startsWith('https://')));
 assert.equal(rotationProgress(feeds,[],1),0);
 for(const id of ['pais-mexico','pais-colombia']){
   const feed=feeds.find(f=>f.sourceId==='rss-'+id);
   const item=parseFeedArticles('<rss><channel><language>es-ES</language><item><title>El banco central sube los tipos</title><link>https://elpais.com/economia/test</link></item></channel></rss>',feed.label,feed)[0];
   assert.equal(item.publisherId,'el-pais');
   assert.equal(classifyNews(item).classification.language,'es');
 }
});

test('international priorities keep qualifications separate and abstain on unknown titles',()=>{
 for(const [text,language,level,modality] of [
  ['El BCE sube los tipos de interés','es','elevated','reported'],
  ['Brasil sofre crise bancária','pt','critical','reported'],
  ['Country braces for a missile strike','en','elevated','prospective'],
  ['قد يحدث هجوم صاروخي','ar','elevated','prospective'],
  ['ウクライナで空爆','ja','elevated','reported'],
  ['QZX','xx','unknown','unknown']
 ]){
  const result=classifyNews({text,language});
  assert.equal(result.level,level,text);
  assert.equal(result.classification.modality,modality,text);
  assert.equal(result.classification.occurrence,'not-established');
 }
 assert.deepEqual(radarMentions('España y Colombia'),['ES','CO']);
 assert.ok(radarMentions('日本で空爆').includes('JP'));
});
