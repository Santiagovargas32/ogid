import {artwork} from '../services/news/articleArtwork.js';
import {readBoundedBody} from '../services/shared/boundedResponse.js';

let fetching=0;
const cache=new Map();
export async function photo(req,res){
  if(!/^article-[a-f0-9]{32}$/.test(req.params.id)||fetching>=2)return res.sendStatus(404);
  fetching++;
  try{
    const lookup=async()=>artwork((await req.app.locals.newsArchive.getItem(req.params.id)).article);
    const grant=await lookup();
    if(!grant)return res.sendStatus(404);
    let entry=cache.get(grant.url);
    if(!entry||entry.until<Date.now()){
      const signal=AbortSignal.timeout(3500);
      const response=await fetch(grant.url,{redirect:'error',signal,credentials:'omit'});
      const mime=response.headers.get('content-type')?.split(';')[0];
      if(!response.ok||!['image/png','image/jpeg'].includes(mime)){
        await response.body?.cancel();
        return res.sendStatus(404);
      }
      const bytes=await readBoundedBody(response,{signal,maxBytes:512000});
      const magic=mime==='image/png'?'89504e470d0a1a0a':'ffd8ff';
      if(!bytes.toString('hex',0,magic.length/2).startsWith(magic))return res.sendStatus(404);
      entry={mime,bytes,until:Date.now()+600000};
      if(cache.size>=24)cache.delete(cache.keys().next().value);
      cache.set(grant.url,entry);
      if(JSON.stringify(await lookup())!==JSON.stringify(grant))return res.sendStatus(404);
    }
    res.type(entry.mime).send(entry.bytes);
  }catch{res.sendStatus(404);}
  finally{fetching--;}
}
