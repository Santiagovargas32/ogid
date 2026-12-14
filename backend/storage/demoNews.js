import {SqlNewsArchive} from './sqlNewsArchive.js';
import {timeline} from '../services/news/redSeaFixture.js';
import {articleIdentity} from '../services/news/articleIdentity.js';

export function demoNews(db,operation){
  if(operation==='demo.seed'){
    if(db.prepare('SELECT 1 FROM articles LIMIT 1').get())throw Error('Demo requires an empty database');
    let clock=Date.parse(timeline[0].time);
    const archive=new SqlNewsArchive(db,{now:()=>clock});
    try{
      db.transaction(()=>{
        for(const [index,row] of timeline.entries()){
          clock=Date.parse(row.time)+2000;
          archive.ingest([{id:articleIdentity(row),url:row.url,title:row.title,provider:'rss',
            publishedAt:index===12?timeline[0].time:row.time,receivedAt:new Date(clock).toISOString(),
            source:row.host,sourceId:'feed-'+row.host,synthetic:true}]);
        }
      }).immediate();
    } finally {archive.close();}
  }
  const rows=db.prepare('SELECT article_id AS id,revision,payload_json FROM articles ORDER BY received_at DESC,article_id LIMIT 12').all();
  return rows.map(({id,revision,payload_json})=>{
    const {title,url,publishedAt}=JSON.parse(payload_json);
    return {id,title,source:new URL(url).hostname,revision,publishedAt,synthetic:true};
  });
}
