// An enclosure alone grants no permission. Require item-specific licence
// AND credit, a reviewed RSS channel and its exact image host.
const sources=new Map([
 ['rss-un-news-global','global.unitednations.entermediadb.net'],
 ...['oriente','africa','asia','europa','america'].map(region=>['rss-onu-'+region,'global.unitednations.entermediadb.net']),
 ['rss-brasil-politica','agenciabrasil.ebc.com.br'],['rss-brasil-economia','agenciabrasil.ebc.com.br'],
 ['rss-guardian-world','i.guim.co.uk'],['rss-france24-world','s.france24.com']
]);
export function artwork(row){
 const grant=row?.artwork;
 if(!row||row.publicationStatus==='withdrawn'||row.provider!=='rss'||row.synthetic||!grant||
    !/^https:\/\/creativecommons\.org\/(?:licenses\/by\/4\.0|publicdomain\/zero\/1\.0)\/$/.test(grant.license)||
    typeof grant.credit!=='string'||!grant.credit.trim()||grant.credit.length>160||/[<>\x00-\x1f]/.test(grant.credit))return null;
 try{
   const url=new URL(row.leadImageUrl);
   if(url.href!==grant.url||url.protocol!=='https:'||url.host!==sources.get(row.sourceId)||
     url.username||url.password||url.search||url.hash||!/\.(jpe?g|png)$/i.test(url.pathname))return null;
   return {url:url.href,license:grant.license,credit:grant.credit};
 }catch{return null;}
}
