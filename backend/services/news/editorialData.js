// Compatibility at the read boundary. Decode and verify the original bytes
// before projecting old records. No backfill or write is needed on startup.
export function isGeneratedDraft(value) {
  return ['ai','agent'].includes(value.provider) || value.provenance?.generatedByAgent===true;
}

export function editorialEvidence({ai,aiEnrichment,agentAssessment,previousAgentAssessment,agentPublication,...evidence}) {
  return evidence;
}

export function editorialArticle(value) {
  const {instrumentIds,sectors,symbols,financial,financialImportance,instrumentMatches,marketSignals,...article}=editorialEvidence(value);
  if (article.analysisFeatures) {
    const {methodVersion,sentiment,conflict}=article.analysisFeatures;
    article.analysisFeatures={methodVersion,sentiment,conflict};
  }
  return article;
}

export function editorialContext({impacts,quality,...context}) {
  if (!quality) return context;
  const {market,quotes,ai,...editorial}=quality;
  return {...context,quality:editorial};
}

export function editorialEvent({instrumentIds,assetClasses,sectors,...event}) {
  if (event.domains) event.domains=event.domains.filter(domain=>domain!=='financial');
  if (event.kind==='market_moving_news' && event.source?.sourceId==='awareness-usgs-significant') event.kind='natural_hazard';
  return editorialEvidence(event);
}
