import {sourcePriority} from './publisherIdentity.js';
import {normalizeNewsText} from './newsClassification.js';
import { compareNews } from "../../utils/newsOrder.js";
import { articleIdentity } from "./articleIdentity.js";
function clamp(value, min = 0, max = 1) {
  return Math.max(min, Math.min(max, value));
}

function normalizeText(value = "") {
  return normalizeNewsText(value);
}

function buildBaseDedupKey(article) {
  return articleIdentity(article);
}

function buildHeadlineFingerprint(article) {
  const words = normalizeText(article.title || "")
    .split(" ")
    .filter(Boolean)
    .slice(0, 12);
  return words.join("|");
}

// Reuse only article-invariant work within one immutable captured corpus.
// Weak keys do not retain discarded rows; scored copies share their facts.
function selectionFacts(article,memo) {
  if(!memo)return null;
  let facts=memo.get(article);
  if(!facts){
    const provider=String(article.provider || 'unknown').toLowerCase();
    const sourceName=String(article.sourceName || 'Unknown Source').trim() || 'Unknown Source';
    facts={identity:buildBaseDedupKey(article),fingerprint:buildHeadlineFingerprint(article),
      diversitySource:normalizeText(article.sourceName || 'unknown'),
      provider,sourceName,statsKey:`${provider}|${normalizeText(sourceName) || 'unknown'}`,
      reliability:sourcePriority(article),mentions:[...new Set(article.countryMentions || [])]};
    memo.set(article,facts);
  }
  return facts;
}

function countryRelevanceScore(article, watchlistCountries = [], knownMentions, knownWatchlist) {
  if (!watchlistCountries.length) {
    return 0.5;
  }

  const mentions = knownMentions || [...new Set(article.countryMentions || [])];
  if (!mentions.length) {
    return 0;
  }

  const watchlist = knownWatchlist || new Set(watchlistCountries);
  const hits = mentions.filter((iso2) => watchlist.has(iso2)).length;
  return clamp(hits / watchlistCountries.length);
}

function conflictIntensityScore(article) {
  const totalWeight = Number(article?.conflict?.totalWeight || 0);
  return clamp(totalWeight / 8);
}

function recencyScore(article, nowMs, candidateWindowMs) {
  const publishedMs = new Date(article.publishedAt || 0).getTime();
  if (!Number.isFinite(publishedMs)) {
    return 0;
  }
  const ageMs = Math.max(0, nowMs - publishedMs);
  return clamp(1 - ageMs / candidateWindowMs);
}

function noveltyScore(article, seenFingerprints = new Set(), fingerprint = buildHeadlineFingerprint(article)) {
  if (!fingerprint) {
    return 0.2;
  }
  return seenFingerprints.has(fingerprint) ? 0.2 : 1;
}

function scoreArticle(article, context) {
  const facts=selectionFacts(article,context.memo);
  const country = countryRelevanceScore(article,context.watchlistCountries,facts?.mentions,context.watchlistSet);
  const conflict = conflictIntensityScore(article);
  const recency = recencyScore(article, context.nowMs, context.candidateWindowMs);
  const reliability = facts?facts.reliability:sourcePriority(article);
  const novelty = noveltyScore(article,context.seenFingerprints,facts?.fingerprint);

  const totalScore = Math.round(
    100 *
      (country * 0.35 +
        conflict * 0.25 +
        recency * 0.2 +
        reliability * 0.1 +
        novelty * 0.1)
  );

  const scored={
    ...article,
    analysisScore: totalScore
  };
  if(facts)context.memo.set(scored,facts);
  return scored;
}

function filterCandidateWindow(articles = [], nowMs, candidateWindowMs) {
  return articles.filter((article) => {
    const publishedMs = Date.parse(article.publishedAt || article.firstSeenAt || article.receivedAt || "");
    if (!Number.isFinite(publishedMs)) {
      return false;
    }
    return publishedMs <= nowMs + 300_000 && nowMs - publishedMs <= candidateWindowMs;
  });
}

function dedupeBase(articles = [],memo) {
  const seen = new Set();
  const unique = [];
  for (const article of articles) {
    const key = selectionFacts(article,memo)?.identity || buildBaseDedupKey(article);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(article);
  }
  return unique;
}

function buildRecentFingerprintSet(previousArticles = [], noveltyWindowMs, nowMs) {
  const set = new Set();
  for (const article of previousArticles) {
    const publishedMs = new Date(article.publishedAt || 0).getTime();
    if (!Number.isFinite(publishedMs) || nowMs - publishedMs > noveltyWindowMs) {
      continue;
    }
    const key = buildHeadlineFingerprint(article);
    if (key) {
      set.add(key);
    }
  }
  return set;
}

function selectWithDiversity(scored = [], { limit, maxPerSource, maxSimilarHeadline, countries = [], fillAvailable = false,memo }) {
  const sourceCount = new Map();
  const headlineCount = new Map();
  const selected = [];
  const selectedSet=new Set();

  const countryLeaders = countries.map(country => scored.find(article => article.countryMentions?.includes(country))).filter(Boolean);
  const ordered = [...new Set([...countryLeaders, ...scored])];
  const take = (article, sourceLimit) => {
    if (selectedSet.has(article)) return;
    const facts=selectionFacts(article,memo);
    const sourceKey = facts?facts.diversitySource:normalizeText(article.sourceName || "unknown");
    const sourceHits = sourceCount.get(sourceKey) || 0;
    if (sourceHits >= sourceLimit) return;

    const headlineKey = (facts?facts.fingerprint:buildHeadlineFingerprint(article)) || "untitled";
    const headlineHits = headlineCount.get(headlineKey) || 0;
    if (headlineHits >= maxSimilarHeadline) return;

    selected.push(article);
    selectedSet.add(article);
    sourceCount.set(sourceKey, sourceHits + 1);
    headlineCount.set(headlineKey, headlineHits + 1);

  };
  for (const article of ordered) { take(article, maxPerSource); if (selected.length >= limit) break; }
  // Source diversity is a preference; a small source set must not hide valid news.
  if (fillAvailable && selected.length < limit) for (const article of ordered) { take(article, limit); if (selected.length >= limit) break; }

  return selected;
}

function selectionCap(limit, fallback = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(String(limit ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function buildSourceSelectionStats({ rawArticles = [], filteredArticles = [], selectedArticles = [],memo } = {}) {
  const stats = new Map();

  const ensure = (article) => {
    const facts=selectionFacts(article,memo);
    const provider = facts?facts.provider:String(article?.provider || "unknown").toLowerCase();
    const sourceName = facts?facts.sourceName:String(article?.sourceName || "Unknown Source").trim() || "Unknown Source";
    const key = facts?facts.statsKey:`${provider}|${normalizeText(sourceName) || "unknown"}`;
    if (!stats.has(key)) {
      stats.set(key, {
        provider,
        sourceName,
        raw: 0,
        filtered: 0,
        selected: 0
      });
    }
    return stats.get(key);
  };

  rawArticles.forEach((article) => {
    ensure(article).raw += 1;
  });
  filteredArticles.forEach((article) => {
    ensure(article).filtered += 1;
  });
  selectedArticles.forEach((article) => {
    ensure(article).selected += 1;
  });

  return [...stats.values()].sort((left, right) => {
    if (right.selected !== left.selected) {
      return right.selected - left.selected;
    }
    if (right.filtered !== left.filtered) {
      return right.filtered - left.filtered;
    }
    return `${left.provider}|${left.sourceName}`.localeCompare(`${right.provider}|${right.sourceName}`);
  });
}

function latestSelectedArticleAgeMin(selectedArticles = [], nowMs = Date.now()) {
  if (!selectedArticles.length) {
    return null;
  }

  const latestPublishedMs = Math.max(
    ...selectedArticles.map((article) => new Date(article?.publishedAt || 0).getTime()).filter(Number.isFinite)
  );
  if (!Number.isFinite(latestPublishedMs)) {
    return null;
  }

  return Math.max(0, Math.round((nowMs - latestPublishedMs) / 60_000));
}

// Only change selection order. Keep the scoring corpus, per-source and
// similar-headline limits, and the separate priority/notice rules intact.
function preferArrivals(scored,now){
  const first=[],rest=[];
  for(const row of scored){
    const seen=Date.parse(row.archiveFirstSeenAt),published=Date.parse(row.publishedAt);
    const fresh=row.provider==='rss'&&row.dataMode==='observed'&&!row.synthetic&&
      row.publicationStatus!=='withdrawn'&&row.publishedAtQuality==='source'&&
      published<=seen&&seen<=now&&now-seen<900000&&now-published<=3600000;
    (fresh?first:rest).push(row);
  }
  return first.sort((a,b)=>compareNews(a,b,'recent')).concat(rest);
}

export function buildIntelNewsSelection({
  articles = [],
  previousArticles = [],
  watchlistCountries = [],
  now = new Date(),
  analyzeLimit = 80,
  displayLimit = analyzeLimit,
  ensureCountryCoverage = false,
  liveRadar = false,
  fillAvailable = false,
  candidateWindowHours = 36,
  noveltyWindowHours = 12,
  maxPerSource = 3,
  maxSimilarHeadline = 2,
  memo
} = {}) {
  const nowMs = new Date(now).getTime();
  const candidateWindowMs = Math.max(1, candidateWindowHours) * 60 * 60 * 1_000;
  const noveltyWindowMs = Math.max(1, noveltyWindowHours) * 60 * 60 * 1_000;
  const seenFingerprints = buildRecentFingerprintSet(previousArticles, noveltyWindowMs, nowMs);

  const candidates = dedupeBase(filterCandidateWindow(articles, nowMs, candidateWindowMs),memo);
  const scoringContext={watchlistCountries,watchlistSet:new Set(watchlistCountries),nowMs,candidateWindowMs,seenFingerprints,memo};
  const scored = candidates
    .map((article) =>
      scoreArticle(article, scoringContext)
    )
    .sort(compareNews);

  const signalCorpus = scored.slice(0, selectionCap(analyzeLimit));
  const displaySelection = selectWithDiversity(liveRadar?preferArrivals(scored,nowMs):scored, {
    limit: selectionCap(displayLimit),
    maxPerSource: Math.max(1, maxPerSource),
    maxSimilarHeadline: Math.max(1, maxSimilarHeadline),
    countries: ensureCountryCoverage ? watchlistCountries : [],
    fillAvailable,memo
  });

  return {
    signalCorpus,
    displaySelection,
    selectionMeta: {
      selectionBySourceName: buildSourceSelectionStats({
        rawArticles: articles,
        filteredArticles: signalCorpus,
        selectedArticles: displaySelection,memo
      }),
      latestSelectedArticleAgeMin: latestSelectedArticleAgeMin(displaySelection, nowMs),
      selectionConfig: {
        analyzeLimit: selectionCap(analyzeLimit),
        displayLimit: selectionCap(displayLimit),
        maxPerSource: Math.max(1, maxPerSource),
        maxSimilarHeadline: Math.max(1, maxSimilarHeadline),
        candidateWindowHours: Math.max(1, candidateWindowHours)
      }
    }
  };
}
