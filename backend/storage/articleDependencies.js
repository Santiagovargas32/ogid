// Read-only inventory of direct keys and indirect references. The tables
// containing historical evidence remain mandatory even without a consumer.
// This is an input to recovery checks, never authorization to move a row.
export const articleKeys=Object.freeze({
  articles:'article_id',
  article_revisions:'article_id,revision',
  article_permitted_excerpts:'article_id,revision',
  article_aliases:'article_id,alias',
  article_sources:'article_id,source_id',
  article_observations:'article_id,article_revision',
  article_countries:'article_id,country',
  article_topics:'article_id,topic',
  article_instruments:'article_id,instrument_id',
  evidence:'article_id,evidence_id',
  agent_evidence:'article_id,article_revision',
  news_editorial_facets:'article_id',
  news_search_projection:'article_id,revision',
  news_comparison_publication_versions:'article_id,article_revision',
  news_comparison_publications:'article_id,article_revision',
  news_comparison_assignments:'article_id,change_sequence',
  news_comparison_members:'article_id,article_revision',
  news_comparison_claims:'article_id,article_revision,claim_id'
});

export const indirectReferences=Object.freeze([
  'articles_fts','sources','news_comparison_changes','news_comparison_groups',
  'news_comparison_group_versions','news_comparison_claim_links','news_comparison_reviews',
  'situation_members','situation_evidence','situation_revisions','situation_invalidations',
  'situation_incident_ref_versions','situation_outbox','situation_legacy_links',
  'geopolitical_alert_revisions','source_evaluation_dossiers','analysis_inputs','derived_observations'
]);

export function checkArticleDependencies(db) {
  const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all();
  const columns=db.prepare('SELECT name FROM pragma_table_info(?)');
  const missing=indirectReferences.filter(name=>!tables.includes(name));
  for (const [table,keys] of Object.entries(articleKeys)) {
    const names=columns.pluck().all(table);
    for (const key of keys.split(',')) if (!names.includes(key)) missing.push(table+'.'+key);
  }
  const unknown=tables.filter(name=>!Object.hasOwn(articleKeys,name) && columns.pluck().all(name).includes('article_id'));
  return {missing,unknown};
}
