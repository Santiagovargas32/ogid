import {classifyNews,classificationProjection} from './newsClassification.js';

// Authorizations are intersected. Neither an unrecognized mode nor silence
// from a second channel grants the right to redistribute a description.
const allowed = new Set(['standard-link-out','headline-summary-link-out','headline-short-excerpt-attribution-link-only']);
export const minimumPolicy = 'headline-only-link-out';
export const withdrawn = article => article?.publicationStatus === 'withdrawn';

export function permitsExcerpt(article) {
  if (!article || withdrawn(article)) return false;
  const policy = article.usagePolicy;
  const modes = typeof policy === 'object' && policy
    ? [policy.contentPolicy, policy.mode] : [policy];
  modes.push(article.provenance?.contentPolicy);
  const known = modes.filter(value=>value!==undefined);
  return known.length>0 && known.every(value=>allowed.has(value));
}

// A description grant never licenses the rest of the provider body.
export function editorialText(article) {
  const title=article.title || '';
  const excerpt=permitsExcerpt(article) ? article.excerpt || article.description || '' : '';
  return {text:excerpt && excerpt!==title ? title+' '+excerpt : title,
    scope:excerpt && excerpt!==title ? 'excerpt' : 'headline', excerpt};
}

export function projectPublication(article, current = article) {
  if (!current || withdrawn(current) || withdrawn(article)) {
    const {id, revision, contentRevision} = current || article;
    return {id, revision, contentRevision, publicationStatus:'withdrawn'};
  }
  if (permitsExcerpt(article) && permitsExcerpt(current)) return article;
  const {description,content,fullText,summary,permittedExcerptHash,...metadata} = article;
  // Old captures used the whole provider body for geography and weights.
  // Never reuse those derivatives after a policy change or on a legacy read.
  if (article.analysisFeatures?.methodVersion==='news-features-v1' ||
      (article.classification?.textScope && article.classification.textScope!=='headline') ||
      permitsExcerpt(article)) {
    const safe=classifyNews({text:article.title,language:article.language || article.classification?.language});
    metadata.countryMentions=safe.countryMentions;
    metadata.topicTags=safe.topicTags;
    metadata.topics=safe.topicTags;
    metadata.threatLevel=safe.level;
    metadata.classification=classificationProjection(safe.classification);
    delete metadata.analysisFeatures;
    delete metadata.sentiment;
    delete metadata.conflict;
  }
  return {...metadata,usagePolicy:minimumPolicy,excerpt:null};
}

export const tightened = (before,after) => !!before && !withdrawn(before) &&
  (withdrawn(after) || (permitsExcerpt(before) && !permitsExcerpt(after)));
