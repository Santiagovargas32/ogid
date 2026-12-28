import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAppServer} from '../../editorialServer.js';

export async function editorialFixture(t,options={}) {
  const dir=mkdtempSync(join(tmpdir(),'ogid-http-'));
  const runtime=createAppServer({
    port:0,disableBackgroundRefresh:true,news:{providers:[],rssFeeds:[]},
    storage:{enabled:true,businessEnabled:true,databasePath:join(dir,'fixture.sqlite')},...options
  });
  t.after(async()=>{
    await runtime.stop();
    rmSync(dir,{recursive:true,force:true});
  });
  await runtime.start();
  const base='http://127.0.0.1:'+runtime.server.address().port;
  return {runtime,base,get:(path,init)=>fetch(base+path,init)};
}
export const publication=(id=1)=>({
  id:'fixture-'+id,url:'https://example.org/article-'+id,provider:'rss',
  title:'Ukraine sanctions and trade report '+id,publishedAt:new Date().toISOString(),
  source:'Fixture',sourceId:'feed-fixture',usagePolicy:'headline-only-link-out'
});
