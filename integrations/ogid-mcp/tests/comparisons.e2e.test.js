import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

test('C comparison/claim/change contracts preserve frozen pagination through a real stdio MCP transport',async()=>{
  createRequire(import.meta.url)('../../../backend/tests/testSetup.cjs');
  const {createAppServer}=await import('../../../backend/editorialServer.js'),dir=mkdtempSync(join(tmpdir(),'ogid-c-stdio-'));
  const runtime=createAppServer({port:0,host:'127.0.0.1',disableBackgroundRefresh:true,storage:{enabled:true,businessEnabled:true,databasePath:join(dir,'fixture.sqlite')},news:{providers:[],rssFeeds:[]},market:{enabled:false,initialTickers:[],tickers:[],historyDir:dir}});
  const client=new Client({name:'ogid-c-fixture',version:'1'});
  try{
    await runtime.start();await runtime.app.locals.business.news.ingest(['one','two','three'].map(id=>({title:`Missile strike in Kyiv ${id}`,url:`https://reuters.com/${id}`,provider:'rss',publishedAt:new Date().toISOString()})));
    await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../src/index.js',import.meta.url))],env:{PATH:process.env.PATH,OGID_BASE_URL:`http://127.0.0.1:${runtime.server.address().port}`,OGID_MAX_OUTPUT_BYTES:'8192'},stderr:'pipe'}));
    const call=async(operationId,parameters={},pathParameters)=>{const r=await client.callTool({name:'ogid_query',arguments:{operationId,parameters,...(pathParameters?{pathParameters}:{})}});assert.equal(r.structuredContent.ok,true,JSON.stringify(r.structuredContent));assert.ok(Buffer.byteLength(JSON.stringify(r))<=8192);return r.structuredContent.data;};
    const groups=await call('news.comparisons'),id=groups.items[0].groupId;
    let page=await call('news.comparison',{limit:1},{id}),items=[...page.items];const upper=page.asOfSequence;
    while(page.hasMore){page=await call('news.comparison',{cursor:page.nextCursor,limit:1},{id});assert.equal(page.asOfSequence,upper);items.push(...page.items);}
    assert.equal(new Set(items.map(x=>x.articleId)).size,3);assert.ok(items.every(x=>x.claims[0].evidence.articleRevision===1));
    assert.ok(items.every(item=>!Object.hasOwn(item,'editorial')));
    const claim=await call('news.claim',{}, {id:items[0].claims[0].claimId});assert.equal(claim.current,true);
    const changes=await call('news.comparison.changes');assert.equal(changes.items.length,3);assert.equal(changes.items[0].groupId,id);

    const news=runtime.app.locals.business.news;
    const origin='http://127.0.0.1:'+runtime.server.address().port;
    const source={id:'fixture-restricted',aliases:['fixture-alias'],title:'Missile strike in Kyiv privateAlpha',
      provider:'rss',url:'https://reuters.com/privateAlpha',publishedAt:new Date().toISOString(),
      usagePolicy:'standard-link-out',description:'privateExcerpt near Kyiv',countryMentions:['UA']};
    const query=(name,args)=>client.callTool({name,arguments:args});
    const http=async path=>{
      const response=await fetch(origin+'/api/'+path);
      assert.equal(response.status,200,path);
      return response.json();
    };
    await news.ingest([source]);
    const initial=await query('ogid_get_news_item',{id:'fixture-alias'});
    assert.match(JSON.stringify(initial),/privateExcerpt/);
    const archiveId=initial.structuredContent.data.article.id;
    const {socketServer}=runtime.app.locals;
    const socket=new WebSocket(origin.replace('http','ws')+'/ws');
    try {
      const events=[];
      socket.onmessage=event=>events.push(JSON.parse(event.data));
      const waitFor=async type=>{
        for(let i=0;i<200;i++){
          const notice=events.find(event=>event.type===type);
          if(notice)return notice;
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.fail('Missing '+type);
      };
      const ready=await waitFor('ws:ready:v2');
      await news.ingest([{...source,title:source.title+' corrected',revisionReason:'correction'}]);
      await waitFor('state:revision:v2');
      assert.match(JSON.stringify(await http('intel/news?includeOlder=1')),/privateAlpha corrected/);
      const sync=socketServer.sync,version=sync.manifest().resources.news;
      const before=sync.page({resource:'news',revision:version,profile:'dashboard-v1'});
      assert.match(JSON.stringify(before),/privateAlpha/);
      await news.ingest([{...source,publicationStatus:'withdrawn'}]);
      const notice=await waitFor('resync:required:v2');
      assert.notEqual(notice.data.epoch,ready.data.epoch);
      assert.equal(notice.data.reason,'news-restricted');
      assert.equal(sync.page({resource:'news',revision:version}).status,409);
      assert.equal(sync.downloads.size,0);
      assert.equal(sync.pageLeases.size,0);
      await news.ingest([source]);
      const clean=result=>assert.doesNotMatch(JSON.stringify(result),/privateAlpha|privateExcerpt/);
      clean(events);
      clean([...sync.representations()]);
      for(const path of ['news/search','news/items/fixture-alias','news/items/'+archiveId,
        'intel/news','intel/news?includeOlder=1','intel/snapshot','news/aggregate',
        'news/comparisons','news/comparisons/'+id,'situations','situation-changes'])clean(await http(path));
      for(const name of [archiveId,'fixture-alias',source.id]){
        const reply=await query('ogid_get_news_item',{id:name});
        assert.equal(reply.structuredContent.data.article.publicationStatus,'withdrawn');
        clean(reply);
      }
      const result=await query('ogid_search_news',{q:'privateAlpha'});
      assert.equal(result.structuredContent.data.total,0);
      clean(result);
      clean(await call('news.comparison',{limit:5},{id}));
    }finally{socket.close();}
  }finally{await client.close();await runtime.stop();rmSync(dir,{recursive:true,force:true});}
});
