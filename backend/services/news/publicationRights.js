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

export function projectPublication(article, current = article) {
  if (!current || withdrawn(current) || withdrawn(article)) {
    const {id, revision, contentRevision} = current || article;
    return {id, revision, contentRevision, publicationStatus:'withdrawn'};
  }
  if (permitsExcerpt(article) && permitsExcerpt(current)) return article;
  const {description,content,fullText,permittedExcerptHash,...metadata} = article;
  return {...metadata,usagePolicy:minimumPolicy,excerpt:null};
}

export const tightened = (before,after) => !!before && !withdrawn(before) &&
  (withdrawn(after) || (permitsExcerpt(before) && !permitsExcerpt(after)));
