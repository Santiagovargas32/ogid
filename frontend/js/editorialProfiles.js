// Shared by the stored page reader and the dashboard's bounded live cut.
export const profiles=['all','geo','agenda','macro','regulation','crypto'];

export function matchesProfile(item,profile) {
  const claim=item.editorial;
  const tags=claim?.topics||item.topicTags||[];
  switch(profile){
    case 'agenda': return claim?.action==='meeting'||Boolean(claim?.scheduledAt);
    case 'macro': return tags.includes('macro')||tags.includes('economics');
    case 'regulation': return tags.includes('regulation')||tags.includes('government');
    case 'crypto': return tags.includes('crypto') && (!claim || claim.btcScope!=='none');
    case 'geo': return tags.some(tag=>['conflict','security','sanctions','diplomacy','shipping','energy','trade','cyber','civil_unrest'].includes(tag));
    default: return true;
  }
}
