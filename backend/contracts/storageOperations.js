import {boundedNewsSearch} from './newsSearchRead.js';
import {boundedDomainPage} from './storageReadPages.js';

// Worker routing, timeout semantics and admission use the same descriptor.
const queries = {
  situations:['list','detail','revisions','changes','status'],
  awareness:['getSnapshot'],
  news:['search','getItem','getHistory','coverage','getFeed','getLiveFeed','sourceAssessments','sourceAssessment','sourceCoverage','sourceDossiers','sourceDossier','sourceDossierDrafts','sourceDossierDraft','comparisons','comparison','comparisonClaim','comparisonChanges']
};
export function storageOperationContract(operation,input={}) {
  const domain=operation==='domain.call';
  const continuation=operation.startsWith('continuation.');
  const loading=operation==='runtime.load';
  const read=['demo.news','storage.verify','storage.status','continuation.get','continuation.pending','continuation.scope'].includes(operation)
    || loading || (domain && !!queries[input.service]?.includes?.(input.method));
  const acquisition=['news.collect','news.supplemental','rss.fetch'].includes(operation)
    || (domain && input.service==='rss' && input.method==='refresh');
  const maintenance=['storage.reclaimRadar','storage.checkpoint','storage.verify','storage.import'].includes(operation)
    || (domain && input.service==='news' && input.method==='enrichEditorialPage');
  const commit=continuation || ['analysis.persist','runtime.save','pipeline.record'].includes(operation);
  const workClass=maintenance?'maintenance':acquisition?'acquisition':read?'read':commit?'commit':'calculation';
  let role='writer';
  if(read && operation!=='storage.status' && (!loading || ['awareness','maintenance-inputs'].includes(input.kind))) role='queries';
  if(domain && input.service==='news' && input.method==='getProjection') role='analysis';

  let resourceClass='heavy';
  if(maintenance) resourceClass='maintenance';
  else if(acquisition || ['continuation.admit','continuation.pollReserve'].includes(operation)) resourceClass='acquisition';
  else if(workClass==='commit') resourceClass='commit';
  else if(['demo.news','storage.status','continuation.get','continuation.scope'].includes(operation)
    || (domain && input.service==='situations' && input.method==='status')) resourceClass='bounded-read';
  else if(operation==='continuation.pending'
    || (loading && !['maintenance-inputs','provider-quota','awareness','rss-canonical','rss'].includes(input.kind))
    || (domain && (boundedNewsSearch(input)||boundedDomainPage(input)))) resourceClass='payload';
  return {role,pureRead:read,workClass,resourceClass,effects:read?'read-only':acquisition?'acquisition-and-commit':'may-commit',acquisition};
}
