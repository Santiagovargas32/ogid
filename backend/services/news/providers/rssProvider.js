import {parseDocument,DomUtils} from 'htmlparser2';
import { Semaphore } from "../../shared/cancellableSemaphore.js";
import { publicationDate, sourceDate, guidDigest } from "../articleIdentity.js";
import { parseRateLimitHeaders } from "../../admin/apiQuotaTrackerService.js";
import { providerRuntime } from "../../providers/providerRuntime.js";
import { sanitizeArticleContent } from "../newsContentSanitizer.js";
import {resolveEditorialIdentity} from '../publisherIdentity.js';

const INVALID_FEED_CACHE_MS = 6 * 60 * 60 * 1_000;
const invalidFeedCache = new Map();

// Only direct children carry item metadata. Quoted markup in a description
// cannot supply a publication clock, an identity or the destination link.
const localName=node=>node.name.split(':').at(-1).toLowerCase();
function elements(node,name) {
  const match=name.toLowerCase();
  return (node?.children || []).filter(child=>child.name &&
    (name.includes(':') ? child.name.toLowerCase()===match : localName(child)===match));
}
function extractTag(node,name) {
  const field=elements(node,name)[0];
  return field ? DomUtils.textContent(field).trim() : '';
}
function storyLink(item) {
  const links=elements(item,'link');
  const normal=links.find(x=>!x.attribs.rel && !x.attribs.href && DomUtils.textContent(x).trim());
  if(normal)return DomUtils.textContent(normal).trim();
  const link=links.find(x=>x.attribs.rel==='alternate' && x.attribs.href) ||
    links.find(x=>!x.attribs.rel && x.attribs.href);
  return link?.attribs.href?.trim() || '';
}

export function parseFeedArticles(xml = "", feedLabel = "RSS Feed", sourceDefinition = {}, maxItems = 200, now = Date.now()) {
  const root=parseDocument(String(xml),{xmlMode:true,decodeEntities:true}).children.find(node=>node.type==='tag');
  if(!root || !['rss','rdf','feed','channel'].includes(localName(root)))return [];
  const channel=elements(root,'channel')[0] || root;
  const channelLanguage=extractTag(channel,'language') || channel.attribs?.['xml:lang'] || root.attribs?.['xml:lang'];
  const sourceName=extractTag(channel,'title') || feedLabel;
  const sourceType=sourceDefinition.type || 'rss';
  const items=localName(root)==='feed' ? elements(root,'entry') :
    elements(localName(root)==='rdf' ? root : channel,'item');
  return items.slice(0, maxItems).map(item => {
    const title = extractTag(item, "title");
    const description =
      extractTag(item, "description") ||
      extractTag(item, "summary") ||
      extractTag(item, "content:encoded");
    const content = extractTag(item, "content:encoded") || description;
    const media=elements(item,'media:content').find(n=>!n.attribs.medium||n.attribs.medium==='image')
      ||elements(item,'media:thumbnail')[0]||elements(item,'enclosure')[0];
    const imageUrl=media?.attribs.url||null;
    const license=media&&(elements(media,'media:license')[0]?.attribs.href||extractTag(media,'media:license'));
    const credit=media&&extractTag(media,'media:credit');
    const artwork=imageUrl&&license&&credit?{url:imageUrl,license,credit}:null;
    const sanitized = sanitizeArticleContent({
      title,
      description,
      content,
      urlToImage: imageUrl
    });
    const rawLink = storyLink(item);
    // EIA publishes origin-relative press room links. Never infer a host
    // from an item or treat protocol-relative links as the feed's publisher.
    const link = sourceDefinition.sourceId === "rss-eia-press-releases" && /^\/pressroom\/releases\/[\w.-]+$/.test(rawLink)
      ? "https://www.eia.gov" + rawLink : rawLink;
    const dateTags = ["pubDate", "dc:date", "published", "cb:publicationDate", "cb:occurrenceDate", "updated"];
    const publishedAtBasis = dateTags.find(tag => extractTag(item, tag)) || null;
    const rawPublishedAt = publishedAtBasis ? extractTag(item, publishedAtBasis) : "";
    const publishedAt = publicationDate(publishedAtBasis === "updated" ? null : rawPublishedAt, now);
    const date=sourceDate(rawPublishedAt);
    const update=sourceDate(extractTag(item,'updated'));
    const categories=elements(item,'category').slice(0,32).map(node=>
      (node.attribs.term || DomUtils.textContent(node)).trim().slice(0,100)).filter(Boolean);
    const guidHash=guidDigest(extractTag(item,'guid') || extractTag(item,'id'));
    const sourceUrl=elements(item,'source')[0]?.attribs.url;
    const publisherCandidate = {name: extractTag(item,'source') || sourceDefinition.publisher || null,
      url: sourceUrl || null};
    const identity = resolveEditorialIdentity({provider:'rss',url:link,sourceId:sourceDefinition.sourceId,
      publisherCandidate,sourceName:sourceName,source:{type:sourceType}});

    return {
      provider: "rss",
      source: {
        name: sourceName,
        sourceId: sourceDefinition.sourceId || null,
        type: sourceType,
        role: sourceDefinition.role || null,
        publisher: sourceDefinition.publisher || null,
        topics: Array.isArray(sourceDefinition.topics) ? sourceDefinition.topics : [],
      },
      sourceRole: sourceDefinition.role || null,
      role: sourceDefinition.role || null,
      sourceTopics: Array.isArray(sourceDefinition.topics) ? sourceDefinition.topics : [],
      itemCategories:[...new Set(categories)],
      topics:[],
      ...identity,
      publisherCandidate,
      // Catalog languages describe expected coverage, not the item's language.
      language: extractTag(item,'dc:language') || extractTag(item,'language') || item.attribs['xml:lang'] || channelLanguage || null,
      title: sanitized.title,
      description: sanitized.description,
      content: sanitized.content,
      excerpt: sanitized.excerpt,
      fullText: sanitized.fullText,
      url: link,
      ...(artwork?{artwork}:{}),
      urlToImage: sanitized.leadImageUrl,
      leadImageUrl: sanitized.leadImageUrl,
      publishedAt: publishedAt.publishedAt,
      updatedAt: publicationDate(update?.raw, now).publishedAt,
      usagePolicy: "headline-only-link-out",
      dataMode: "observed",
      provenance: {
        sourceId: sourceDefinition.sourceId || null,
        sourceType,
        queryProvider: sourceDefinition.queryProvider || null,
        methodVersion: sourceDefinition.provenance?.methodVersion || "rss-parser-v1",
        publishedAtQuality: publishedAt.publishedAtQuality,
        publishedAtBasis,
        ...(date ? {sourceDate:date} : {}),
        ...(update ? {sourceUpdatedDate:update} : {}),
        ...(guidHash ? {guidHash} : {})
      }
    };
  });
}

export function hasFeedEntries(xml = "") {
  return /<((?:[A-Za-z_][\w.-]*:)?(?:item|entry))\b[\s\S]*?<\/\1\s*>/i.test(String(xml || ""));
}

export function hasFeedEnvelope(xml = "") {
  return /<(?:[A-Za-z_][\w.-]*:)?(?:rss|feed)\b/i.test(String(xml || ""));
}

function shouldSkipInvalidFeed(url) {
  const expiresAt = invalidFeedCache.get(url);
  if (!expiresAt) {
    return false;
  }

  if (expiresAt <= Date.now()) {
    invalidFeedCache.delete(url);
    return false;
  }

  return true;
}

function markInvalidFeed(url) {
  invalidFeedCache.set(url, Date.now() + INVALID_FEED_CACHE_MS);
}

async function fetchWithTimeout(url, options, timeoutMs, retries) {
  return providerRuntime.fetch("rss", url, { ...options, circuitKey:`rss:${new URL(url).host}`, timeoutMs, retries });
}

export async function fetchRss({
  feeds = [],
  timeoutMs = 9_000,
  retries,
  concurrency = 4,
  deadlineMs = 60000
}) {
  const activeFeeds = Array.isArray(feeds) ? feeds.filter(Boolean) : [];
  if (!activeFeeds.length) {
    throw new Error("rss-feeds-missing");
  }

  if (activeFeeds.length > 1) {
    const deadline = Date.now() + deadlineMs, results = new Array(activeFeeds.length);
    const global=new Semaphore(concurrency),hosts=new Map();
    await Promise.all(activeFeeds.map(async(feed,index)=>{
      let host;try{host=new URL(String(feed.url || feed)).host;}catch{host='invalid';}
      if(!hosts.has(host))hosts.set(host,new Semaphore(1));
      await hosts.get(host).use(()=>global.use(async()=>{
        const remaining=deadline-Date.now();
        results[index]=remaining<=0
          ? {articles:[],sourceMeta:{feedStatus:[{label:feed.label || 'RSS',url:String(feed.url || feed),status:'deadline',count:0}]}}
          : await fetchRss({feeds:[feed],timeoutMs:Math.min(timeoutMs,remaining),retries:retries ?? 0,concurrency:1,deadlineMs:remaining});
      }));
    }));
    const articles = results.flatMap(r => r.articles);
    return { provider: "rss", articles, sourceMeta: { provider: "rss", totalResults: articles.length,
      timestampFallbackCount: results.reduce((n,r)=>n+(r.sourceMeta.timestampFallbackCount || 0),0),
      rateLimit: results.map(r=>r.sourceMeta.rateLimit).filter(Boolean).at(-1) || null,
      feedStatus: results.flatMap(r=>r.sourceMeta.feedStatus || []), reason: articles.length ? null : "no-valid-rss-feed-results" } };
  }
  const articles = [];
  let lastRateLimit = null;
  const feedStatus = [];

  for (const feed of activeFeeds) {
    let url;
    let urlValue = "";
    let label = "";

    try {
      url = new URL(feed.url || feed);
      urlValue = url.toString();
      label = feed.label || url.hostname;
    } catch {
      feedStatus.push({
        label: feed?.label || "RSS feed",
        url: String(feed?.url || feed || ""),
        status: "error",
        count: 0,
        error: "rss-invalid-url"
      });
      continue;
    }

    if (feed?.disabled) {
      feedStatus.push({
        label,
        url: urlValue,
        status: "skipped",
        count: 0,
        error: feed.reason || "feed-disabled"
      });
      continue;
    }

    if (shouldSkipInvalidFeed(urlValue)) {
      feedStatus.push({
        label,
        url: urlValue,
        status: "invalid-feed",
        count: 0,
        error: "cached-invalid-feed"
      });
      continue;
    }

    try {
      const response = await fetchWithTimeout(
        url,
        {
          headers: {
            Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
            "User-Agent": "ogid/1.0"
          }, bufferResponse: true, maxResponseBytes: 2097152
        },
        timeoutMs,
        retries
      );
      const rateLimit = parseRateLimitHeaders(response.headers);
      lastRateLimit = rateLimit || lastRateLimit;
      const responseMeta = {
        httpStatus: response.status,
        contentType: response.headers.get("content-type") || null,
        responseUrl: response.url || urlValue,
        redirected: Boolean(response.redirected)
      };

      if(response.status===304){feedStatus.push({label,url:urlValue,status:'not-modified',count:0,error:null,...responseMeta});await response.body?.cancel();continue;}
      if (!response.ok) {
        feedStatus.push({
          label,
          url: urlValue,
          status: "error",
          count: 0,
          error: `rss-upstream-${response.status}`,
          ...responseMeta
        });
        await response.body?.cancel();
        continue;
      }

      const payload = await response.text();
      const payloadBytes = Buffer.byteLength(payload, "utf8");
      if (!hasFeedEntries(payload)) {
        if (!hasFeedEnvelope(payload)) {
          markInvalidFeed(urlValue);
          feedStatus.push({
            label,
            url: urlValue,
            status: "invalid-feed",
            count: 0,
            error: "missing-rss-or-atom-items",
            payloadBytes,
            ...responseMeta
          });
          continue;
        }

        feedStatus.push({
          label,
          url: urlValue,
          status: "empty",
          count: 0,
          error: null,
          reason: "feed-without-items",
          payloadBytes,
          ...responseMeta
        });
        continue;
      }

      const parsedArticles = parseFeedArticles(payload, label, feed, Number.MAX_SAFE_INTEGER);
      const timestampFallbackCount = parsedArticles.filter((article) =>
        !article.publishedAt
      ).length;
      articles.push(...parsedArticles);
      feedStatus.push({
        label,
        url: urlValue,
        status: parsedArticles.length ? "ok" : "empty",
        count: parsedArticles.length,
        timestampFallbackCount,
        error: null,
        payloadBytes,
        ...responseMeta
      });
    } catch (error) {
      const circuit=providerRuntime.getCircuitSnapshot(`rss:${new URL(urlValue).host}`);
      const cooldownUntil=circuit.state==='open'?new Date(circuit.openedAt+providerRuntime.recoveryMs).toISOString():null;
      feedStatus.push({
        label,
        url: urlValue,
        status: "error",
        count: 0,
        cooldownUntil,
        nextEligibleAt:cooldownUntil,
        error: error?.name === "AbortError" ? "rss-timeout" : error?.message || "rss-fetch-failed"
      });
    }
  }

  return {
    provider: "rss",
    articles,
    sourceMeta: {
      provider: "rss",
      totalResults: articles.length,
      timestampFallbackCount: articles.filter((article) =>
        !article.publishedAt
      ).length,
      rateLimit: lastRateLimit,
      feedStatus,
      reason: articles.length ? null : "no-valid-rss-feed-results"
    }
  };
}

export function resetRssFeedValidationCacheForTests() {
  invalidFeedCache.clear();
}
