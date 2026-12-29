import {permitsExcerpt,minimumPolicy,editorialText} from './news/publicationRights.js';
import {resolveEditorialIdentity} from './news/publisherIdentity.js';
import { articleIdentity, publicationDate } from "./news/articleIdentity.js";
import { classifyRssArticle } from "./news/rssClassifier.js";
import { analyzeSentiment } from "../utils/sentimentRules.js";
import { extractConflictSignal } from "../utils/conflictTags.js";
import { sanitizeArticleContent } from "./news/newsContentSanitizer.js";
import { DATA_MODES, normalizeDataMode } from "../utils/dataMode.js";
const editorialKeys=['transportProvider','discoverySourceId','publisherId','publisher','publisherResolution','originChainId','sourcePriority'];

function toIsoDate(value, fallback) {
  const date = value ? new Date(value) : new Date(fallback);
  if (Number.isNaN(date.getTime())) {
    return new Date(fallback).toISOString();
  }
  return date.toISOString();
}

function normalizeMetadataList(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return [...new Set(value.map((entry) => String(entry || "").trim()).filter(Boolean))];
}

function normalizeSourceMetadata(rawArticle = {}) {
  const sourceRole = rawArticle?.sourceRole || rawArticle?.source?.role || rawArticle?.role || null;
  const role = rawArticle?.role || rawArticle?.source?.role || rawArticle?.sourceRole || null;

  return {
    sourceId: rawArticle?.sourceId || rawArticle?.source?.sourceId || rawArticle?.provenance?.sourceId || null,
    role,
    sourceRole,
    publisher: rawArticle?.publisher || rawArticle?.source?.publisher || null,
    topics: normalizeMetadataList(rawArticle?.topics || rawArticle?.source?.topics),
    provenance: rawArticle?.provenance ? structuredClone(rawArticle.provenance) : null
  };
}

function normalizeArticle(rawArticle, index, provider) {
  const sanitized = sanitizeArticleContent(rawArticle);
  const title = sanitized.title;
  const description = sanitized.description;
  const content = sanitized.content;

  if (!title && !description && !content) {
    return null;
  }

  const date = rawArticle.provenance?.sourceDate
    ? {publishedAt:rawArticle.publishedAt,publishedAtQuality:rawArticle.provenance.publishedAtQuality}
    : publicationDate(rawArticle?.publishedAt);
  const identity=articleIdentity(rawArticle);
  const publishedAt = date.publishedAt;
  const receivedAt = toIsoDate(rawArticle?.receivedAt || rawArticle?.fetchedAt, Date.now());
  const scoped={...rawArticle,title,description,excerpt:description ? sanitized.excerpt : rawArticle.excerpt || ''};
  const {text:textBlob}=editorialText(scoped);
  const classified = classifyRssArticle(scoped);
  const countryMentions=classified.countryMentions;
  const sentiment = analyzeSentiment(textBlob);
  const conflict = extractConflictSignal(textBlob);

  return {
    id: rawArticle.id || identity,
    identity: rawArticle.publicationKey || !rawArticle.url && (rawArticle.identity || rawArticle.id) || identity,
    aliases: [...new Set([...(rawArticle.aliases || []), identity])],
    publishedAtQuality: rawArticle?.provenance?.publishedAtQuality || date.publishedAtQuality,
    provider: rawArticle?.provider || provider,
    sourceName: rawArticle?.source?.name || rawArticle?.sourceName || "Unknown Source",
    ...normalizeSourceMetadata(rawArticle),
    // classifyRssArticle already resolved exactly these identity inputs;
    // title/description/content do not affect editorial identity.
    ...Object.fromEntries(editorialKeys.map(key=>[key,classified[key]])),
    // Preserve the legacy publisher label as an attributed candidate. Only
    // publisherId + resolution establish a resolved editorial identity.
    publisher: classified.publisher || rawArticle.publisher || rawArticle.source?.publisher || null,
    title,
    description,
    content,
    excerpt: sanitized.excerpt,
    fullText: sanitized.fullText,
    url: rawArticle?.url || null,
    ...(rawArticle.artwork?{artwork:rawArticle.artwork}:{}),
    imageUrl: sanitized.leadImageUrl,
    leadImageUrl: sanitized.leadImageUrl,
    publishedAt,
    receivedAt,
    firstSeenAt: rawArticle.firstSeenAt || receivedAt,
    updatedAt: rawArticle.updatedAt || null,
    threatLevel: classified.classification.status==='unsupported-language' ? 'unknown' : rawArticle.classification?.methodVersion && rawArticle.classification.methodVersion!==classified.classification.methodVersion ? classified.threatLevel : rawArticle.threatLevel || classified.threatLevel,
    classification: classified.classification,
    severityOrigin: rawArticle.severityOrigin || "rss-classifier-rules",
    topicTags: [...new Set([...(rawArticle.topicTags || []),...classified.topicTags])],
    countryMentions,
    synthetic: Boolean(rawArticle?.synthetic),
    dataMode: normalizeDataMode(
      rawArticle?.dataMode,
      String(rawArticle?.provider || provider) === "fallback" ? DATA_MODES.SYNTHETIC : DATA_MODES.OBSERVED
    ),
    usagePolicy: permitsExcerpt(rawArticle) ? rawArticle.usagePolicy || rawArticle.provenance.contentPolicy : minimumPolicy,
    sentiment,
    conflict
  };
}

function normalizeAdminArticle(rawArticle, index, provider) {
  const sanitized = sanitizeArticleContent(rawArticle);
  const title =
    sanitized.title ||
    sanitized.excerpt ||
    sanitized.description ||
    rawArticle?.title ||
    rawArticle?.description ||
    "Untitled";

  return {
    id: rawArticle.id || articleIdentity(rawArticle),
    provider: rawArticle?.provider || provider,
    sourceName: rawArticle?.source?.name || rawArticle?.sourceName || "Unknown Source",
    ...normalizeSourceMetadata(rawArticle),
    title: String(title).trim() || "Untitled",
    url: rawArticle?.url || `https://local.osint/admin-raw/${index}`,
    publishedAt: publicationDate(rawArticle?.publishedAt).publishedAt
  };
}

export function normalizeArticles(rawArticles = [], provider = "newsapi") {
  return rawArticles
    .map((article, index) => normalizeArticle(article, index, provider))
    .filter(Boolean)
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}

export function normalizeAdminArticles(rawArticles = [], provider = "newsapi") {
  return rawArticles
    .map((article, index) => normalizeAdminArticle(article, index, provider))
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
}
