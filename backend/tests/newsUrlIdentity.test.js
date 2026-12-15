import test from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {articleIdentity,canonicalizeArticleUrl} from '../services/news/articleIdentity.js';
import {canonicalizeArticleUrl as legacy} from '../services/ai/canonicalArticleService.js';
import {deduplicateRssArticles} from '../services/news/rssDeduplicator.js';

test('a cold import of news identity never loads AI or market modules',async()=>{
  const entry=new URL('../services/news/articleIdentity.js',import.meta.url);
  const inspect=`
    import {parentPort} from 'node:worker_threads';
    import {registerHooks} from 'node:module';
    const paths=[];
    registerHooks({load(url,context,next){paths.push(url);return next(url,context);}});
    await import(${JSON.stringify(entry.href)});
    parentPort.postMessage(paths);
  `;
  const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(inspect)),{execArgv:[]});
  const [paths]=await once(worker,'message');
  await worker.terminate();
  assert.ok(paths.includes(entry.href));
  assert.deepEqual(paths.filter(path=>/\/services\/(ai|market)\//.test(path)),[]);
});

test('URL aliases retain the news ID and functional query parameters',()=>{
  const url='https://Example.org/RedSea//?b=1&utm_source=test&a=2&gclid=y#x';
  const canonical='https://example.org/RedSea?a=2&b=1';
  const id='news-84ceef9b646a45db96ef91ba7756067a';
  assert.equal(legacy,canonicalizeArticleUrl);
  assert.equal(canonicalizeArticleUrl(url),canonical);
  assert.equal(articleIdentity({url}),id);
  assert.notEqual(articleIdentity({url:url.replace('b=1','b=3')}),id);
  const {items}=deduplicateRssArticles([{id:'first',url,title:'Port'},{id:'other',url:canonical,title:'Correction'}]);
  assert.equal(items.length,1);
  assert.equal(items[0].id,id);
  assert.equal(items[0].title,'Correction');
  assert.ok(['first','other'].every(alias=>items[0].aliases.includes(alias)));
});

test('Unicode, whitespace and unsupported schemes retain the editorial fallback',()=>{
  assert.equal(canonicalizeArticleUrl('  https://EXAMPLE.org/Mar Rojo/Ñ/?UTM_campaign=x  '),'https://example.org/Mar%20Rojo/%C3%91');
  const raw={publisher:'Diario Alfa',title:'Mar Rojo',publishedAt:'2026-10-12T10:00:00Z'};
  for(const url of [undefined,'','file:///story','javascript:void(0)','not a URL']){
    assert.equal(canonicalizeArticleUrl(url),'');
    assert.equal(articleIdentity({...raw,url,title:'  Ｍar   ROJO '}),articleIdentity(raw));
  }
  assert.notEqual(articleIdentity({...raw,publisher:'Diario Beta'}),articleIdentity(raw));
});
