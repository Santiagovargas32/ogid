import {library,readMonth} from './library.js';
import {stamp,digest} from './activity.js';
import {safeUrl,cleanText} from '../../utils/researchProjection.js';

// A denominator belongs to exactly one evidence type and one sampled
// month. A country can have zero mentions on a sampled day.
export function compareCountry(db,q,root,now,cache){
  const coverage={partial:true,historyEnabled:!!root,months:[],missing:[],failedMonths:[]};
  const sources=library(root,'',stamp(now).slice(0,10),coverage,cache);
  const year=q.year||coverage.availableYears[0];
  const excluded=new Set();
  for(const row of db.prepare('SELECT canonical_url FROM articles WHERE canonical_url IS NOT NULL').iterate()){
    excluded.add(safeUrl(row.canonical_url));
  }
  const items=[],examples=new Map();
  for(const [month,segment] of [...sources].sort(([a],[b])=>b.localeCompare(a))){
    if(!q.episode&&!month.startsWith(year+'-'))continue;
    const series=new Map(),seen=new Set(),sample=new Map();
    try{
      for(const file of segment.files)readMonth(file,month,archive=>{
        const where=q.episode?' AND (batch LIKE ? OR batch LIKE ?)':'';
        const params=q.episode?['official/'+q.episode+'/%','press/'+q.episode+'/%']:[];
        const query=archive.prepare('SELECT id,country,date,title,source,url,eventCode,batch FROM records WHERE date>=? AND date<=?'+where+' ORDER BY date DESC,id');
        for(const row of query.iterate(month+'-01',month+'-31',...params)){
          if(seen.has(row.id))continue;
          const url=safeUrl(row.url);
          if(!url||excluded.has(url))continue;
          seen.add(row.id);
          const origin=row.batch.split('/')[0];
          const kind=['press','official'].includes(origin)?origin:row.eventCode?'candidate':'headline';
          if(!series.has(kind))series.set(kind,{total:0,matched:0,days:new Set()});
          const bucket=series.get(kind);
          bucket.days.add(row.date);bucket.total++;
          if(row.country!==q.country)continue;
          bucket.matched++;
          if(!sample.has(kind))sample.set(kind,{id:row.id,date:row.date,kind,url,headline:cleanText(row.title,500),
            eventCode:cleanText(row.eventCode,20),source:cleanText(row.source,150)});
        }
      });
    }catch{coverage.failedMonths.push(month);continue;}
    const groups={};
    for(const [kind,b] of series){
      groups[kind]={total:b.total,matched:b.matched,days:b.days.size,perDay:b.matched/b.days.size,share:b.matched/b.total};
      if(sample.has(kind)&&!examples.has(kind))examples.set(kind,sample.get(kind));
    }
    if(series.size)items.push({month,groups});
  }
  coverage.months=coverage.months.filter(m=>items.some(i=>i.month===m.month));
  coverage.missing=q.episode?[]:year?Array.from({length:12},(_,i)=>year+'-'+String(i+1).padStart(2,'0'))
    .filter(m=>!items.some(i=>i.month===m)):[];
  const revision=digest([q,items,coverage.months,coverage.failedMonths]);
  return {country:q.country,year:q.episode?null:year,episode:q.episode,version:'country-sample-v1',
    items:items.reverse(),examples:[...examples.values()],revision,coverage,
    basis:{candidate:'action-geo',headline:'most-mentioned',official:'editorial-context',press:'editorial-context'}};
}
