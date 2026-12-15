// Static SQL lists. Existing ledgers for discontinued pipelines are historical
// records, even if an old process left a row in the running state.
export const pipelineIds=['storage','news','rss','awareness'];
export const pipelines="('"+pipelineIds.join("','")+"')";
export const stages="(stage_id IN "+pipelines+" OR stage_id GLOB 'news.*' OR stage_id GLOB 'rss.*' OR stage_id GLOB 'awareness.*' OR stage_id GLOB 'storage.*')";
export const providers=new Set(['newsapi','gnews','mediastack','gdelt','rss']);
// Snapshot names are local contracts, not arbitrary keys into a historical DB.
const snapshots=new Set(['pipeline-stage','news-collection','news-projection','provider-quota',
  'rss','rss-generated','rss-feeds','rss-canonical','rss-canonical-v2','rss-canonical-corpus:v3',
  'awareness','awareness-audit','awareness-poll']);
export function editorialSnapshot(kind) {
  return snapshots.has(kind) || (typeof kind==='string' &&
    /^(?:rss-article:v[45]|rss-canonical-feed(?:-articles)?):.+$/.test(kind));
}

export function restoreEditorialQuotas(tracker,snapshot) {
  for (const [provider,saved] of Object.entries(snapshot?.providers??{})) {
    if (!providers.has(provider)) continue;
    tracker.ensureProvider(provider);
    Object.assign(tracker.providers[provider],saved);
  }
}
