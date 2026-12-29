import {editorialText,projectPublication} from '../news/publicationRights.js';
import {restoreArticleObservation} from '../../storage/articleObservations.js';
import {previewKey} from '../news/rssDeduplicator.js';
import {publicationDate} from '../news/articleIdentity.js';
import {classifyNews,NEWS_CLASSIFICATION_VERSION,radarMentions,normalizeNewsText} from '../news/newsClassification.js';
import {archiveTopic} from './topics.js';
import {safeUrl,cleanText} from '../../utils/researchProjection.js';
import {countryNumbers} from '../../utils/radarCountries.js';
import {createHash} from 'node:crypto';

export const HOUR=3600000,DAY=24*HOUR,version='activity-v1';
export const stamp=time=>new Date(time).toISOString();
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const groups={
  security:['conflict','security','cyber'],humanitarian:['humanitarian'],diplomacy:['diplomacy','sanctions'],
  banking:['banking','debt'],trade:['trade','energy','shipping','infrastructure'],
  economy:['macro','economics','employment','inflation','monetary_policy'],
  agenda:['regulation','regulatory'],politics:['government','civil_unrest','elections']
};
export function categoryOf(tags,topic,modality,title=''){
  if(modality==='prospective')return 'agenda';
  const text=normalizeNewsText(title);
  if(/\b(banking|bankruptcy|bank deposits|bank run|sovereign debt|debt|deuda|dette|divida|schulden|bancari[oa]s?|impago|default|quiebra)\b/.test(text))return 'banking';
  if(/\b(oil prices|crude prices|petroleo|aranceles|tariffs?|exports?|exportaciones|importaciones|gasoducto|comercio exterior)\b/.test(text))return 'trade';
  for(const [key,values] of Object.entries(groups))if(tags.some(tag=>values.includes(tag)))return key;
  return topic==='geo'?'diplomacy':topic;
}

// Apply the same current rights, observation overlay and source-date test
// as the live cut, before counting. Never use receivedAt as publication.
export function publications(db,from,to){
  const recent=new Map(),seen=new Set(),rows=[];
  const query=db.prepare('SELECT t.payload_json,t.article_id,t.revision,o.clocks_json,o.base_sha256,o.record_sha256,o.last_seen_at,o.article_revision FROM articles t LEFT JOIN article_observations o ON o.article_id=t.article_id WHERE t.published_at>=? AND t.published_at<? ORDER BY t.published_at DESC,t.article_id DESC');
  for(const row of query.iterate(stamp(from),stamp(to))){
    const s=projectPublication(restoreArticleObservation(row.payload_json,row.clocks_json?row:null));
    if(!s.title||!s.url||s.synthetic||s.dataMode!=='observed'||s.publicationStatus==='withdrawn')continue;
    const url=safeUrl(s.url);
    if(!url)continue;
    const key=previewKey(s,recent);
    if(!key||seen.has(key))continue;
    const quality=s.provenance?.publishedAtQuality||publicationDate(s.publishedAt,to).publishedAtQuality;
    if(quality!=='source'||!(Date.parse(s.publishedAt)>=from&&Date.parse(s.publishedAt)<to))continue;
    const {scope,text}=editorialText(s);
    const legacy=s.classification?.methodVersion&&s.classification.methodVersion!==NEWS_CLASSIFICATION_VERSION;
    const a=classifyNews({text,language:s.language||(legacy?null:s.classification?.language),textScope:scope});
    seen.add(key);
    const countries=[...new Set(radarMentions(s.title,[...(s.countryMentions||[]),...(a.countryMentions||[])]))]
      .filter(c=>Object.hasOwn(countryNumbers,c));
    const tags=[...new Set([...(s.topicTags||[]),...a.topicTags])],topic=archiveTopic(s.title,tags,countries);
    const modality=a.classification.modality;
    const level=legacy||a.classification.status==='unsupported-language'?a.level:s.threatLevel||a.level;
    const priority=s.provider==='rss'&&modality==='reported'&&['critical','elevated'].includes(level);
    rows.push({id:s.id,revision:s.revision,contentRevision:s.contentRevision,headline:cleanText(s.title,600),url,
      source:cleanText(s.sourceName||s.publisher||s.sourceId,120),publisherId:s.publisherId||null,
      provider:s.provider,publishedAt:s.publishedAt,updatedAt:s.updatedAt,observedAt:s.archiveChangedAt,receivedAt:s.receivedAt,countries,topicTags:tags,topic,
      language:a.classification?.language||null,category:categoryOf(tags,topic,modality,s.title),level,modality,priority,
      reason:a.classification?.priorityReason||null,evidence:'attributed'});
  }
  return rows;
}

export function counts(rows){
  const result={};
  for(const item of rows){
    for(const key of ['ALL',...item.countries]){
      const group=result[key]??={total:0,priority:0,categories:{}};
      group.total++;
      group.priority+=Number(item.priority);
      group.categories[item.category]=(group.categories[item.category]||0)+1;
    }
  }
  return result;
}

const stop=new Set(('para como sobre tras desde hasta entre esta este estos estas dice puede contra bajo ante todos donde cuando porque nuevo nueva mundo pais gobierno ultima hora noticias anos dias despues antes while with into more will says after from have been than that this they their what when about over against could would first year news live world latest amid which most years people dans pour avec plus apres avant selon fait sont leur entre cette dans tous governo pela pelo sobre como mais pais anos auch nach eine sich wird durch nicht uber oder sono della degli oggi alla delle dopo').split(' '));
function terms(rows){
  const map=new Map();
  for(const a of rows){
    if(!a.language||a.language==='und'||!a.publisherId)continue;
    const words=new Set(normalizeNewsText(a.headline).match(/\p{L}{4,35}/gu)||[]);
    for(const term of words){
      if(stop.has(term))continue;
      const key=a.language+':'+term;
      if(!map.has(key))map.set(key,{term,language:a.language,total:0,publishers:new Set(),ids:[]});
      const group=map.get(key);
      group.total++;group.publishers.add(a.publisherId);
      if(group.ids.length<3)group.ids.push(a.id);
    }
  }
  return map;
}
export function trends(current,previous,comparable){
  const before=terms(previous),items=[];
  for(const [key,g] of terms(current)){
    if(g.publishers.size<2||g.total<3)continue;
    const prior=comparable?before.get(key)?.total||0:null;
    items.push({...g,publishers:g.publishers.size,previous:prior,change:comparable?g.total-prior:null});
  }
  return items.sort((a,b)=>(b.change??0)-(a.change??0)||b.total-a.total||a.term.localeCompare(b.term));
}
