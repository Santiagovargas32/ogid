import {permitsExcerpt,withdrawn} from '../services/news/publicationRights.js';

import {readMeta} from './sqlRepositories.js';

export const ADMISSION_KEY='radar.situations.admission.v1';
export function admitted(db,eventId,revision,sourceId) {
  const review=readMeta(db,ADMISSION_KEY,null);
  if(!review)return null; // Non-radar installations retain their existing policy.
  return review.entries.some(([channel,id,version])=>id===eventId && version===revision && channel===sourceId);
}

// Point queries against the live parent. A historical cut freezes evidence,
// never the right to publish it. Do not send private text through a cursor.
export function currentPublication(db,id) {
  const row=db.prepare('SELECT payload_json FROM articles WHERE article_id=?').get(id);
  return row ? JSON.parse(row.payload_json) : null;
}

export function inaccessible(db,id,scope='headline') {
  const current=currentPublication(db,id);
  return !current || withdrawn(current) || (scope!=='headline' && !permitsExcerpt(current));
}

// The comparison contract carries claims. Editorial lifecycle fields are
// available via situations, not repeated in each byte-limited comparison.
export function visibleMember(db,{editorial,...member}) {
  if (inaccessible(db,member.articleId)) {
    return {articleId:member.articleId,articleRevision:member.articleRevision,publicationStatus:'withdrawn',claimIds:[],claims:[]};
  }
  if (member.textScope==='headline' || !inaccessible(db,member.articleId,member.textScope)) return member;
  const claims=member.claims.filter(c=>c.textScope==='headline');
  return {...member,claims,claimIds:claims.map(c=>c.claimId),textScope:'headline'};
}

export function visibleSituation(db,value) {
  const {stream,sourceId}=value.sourceChange||value;
  const hidden=stream==='awareness'
    ? admitted(db,sourceId,value.sourceRevision,value.officialSourceId)===false
    : stream==='news' && sourceId && inaccessible(db,sourceId);
  if(!hidden){
    if(value.notice?.evidence?.stream==='news' && inaccessible(db,value.notice.evidence.sourceId)){
      const {notice,...rest}=value;
      return {...rest,editorialChange:'none'};
    }
    return value;
  }
  const {id,kind,revision,sequence,sourceRevision}=value;
  return {id,kind,revision,sequence,stream,sourceId,sourceRevision,publicationStatus:'withdrawn',verification:'needs-review'};
}
