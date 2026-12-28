import {readMeta,writeMeta} from './sqlRepositories.js';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';

// One writer-only page during quiescent maintenance. RSS cache bodies are
// expendable only when no feed, public preview or recovery cursor owns them.
// News, revisions, alias mappings and evidence never expire here.
export function reclaimRadarPage(runtime,receipt){
  const {db,rssArticles}=runtime;
  if(!db.inTransaction && !db.readonly && db.pragma('auto_vacuum',{simple:true})===2){
    if(receipt)writeMeta(db,'radar.restore',receipt);
    const previous=readMeta(db,'radar.restore',null);
    if(!previous?.restored?.id)return {skipped:true};
    const cache=rssArticles.prune();
    const before=db.pragma('page_count',{simple:true});
    const free=db.pragma('freelist_count',{simple:true});
    if(free>0){
      const step=Math.min(free,RUNTIME_POLICY.storage.readPageRows);
      db.transaction(()=>db.pragma('incremental_vacuum('+step+')')).immediate();
    }
    const pages=before-db.pragma('page_count',{simple:true});
    return {cache,pages,logicalBytes:pages*db.pragma('page_size',{simple:true}),
      reusablePages:db.pragma('freelist_count',{simple:true}),at:Date.now()};
  }
  return {skipped:true};
}
