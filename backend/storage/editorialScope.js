// Static SQL lists. Existing ledgers for discontinued pipelines are historical
// records, even if an old process left a row in the running state.
export const pipelineIds=['storage','news','rss','awareness'];
export const pipelines="('"+pipelineIds.join("','")+"')";
export const stages="(stage_id IN "+pipelines+" OR stage_id GLOB 'news.*' OR stage_id GLOB 'rss.*' OR stage_id GLOB 'awareness.*' OR stage_id GLOB 'storage.*')";
export const providers=new Set(['newsapi','gnews','mediastack','gdelt','rss']);
export function restoreEditorialQuotas(tracker,snapshot) {
  for (const [provider,saved] of Object.entries(snapshot?.providers??{})) {
    if (!providers.has(provider)) continue;
    tracker.ensureProvider(provider);
    Object.assign(tracker.providers[provider],saved);
  }
}
