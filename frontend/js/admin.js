import {mountAdminWorld} from './world.js';
import { api, demo } from "./api.js";
import { resourceCards, generationCards } from "./resourceView.js";
import { RealtimeSocket } from "./websocket.js";

const elements = {};
function byId(id) {
  return document.getElementById(id);
}

function cacheElements() {
  elements.adminLastRefresh = byId("admin-last-refresh");
  elements.serverSummaryUpdated = byId("server-summary-updated");
  elements.serverSummaryBody = byId("server-summary-body");
  elements.mediaStreamSummaryBody = byId("media-stream-summary-body");
  elements.refreshMediaStreamsBtn = byId("refresh-media-streams-btn");
  elements.pipelineGeneratedAt = byId("pipeline-generated-at");
  elements.pipelineStatusBody = byId("pipeline-status-body");
  elements.pipelineDiagnosticsBody = byId("pipeline-diagnostics-body");
  elements.rssFeedStatusBody = byId("rss-feed-status-body");
  elements.recentCycleErrorsBody = byId("recent-cycle-errors-body");
  elements.apiLimitsUpdated = byId("api-limits-updated");
  elements.apiLimitsBody = byId("api-limits-body");
  elements.intelNewsCount = byId("intel-news-count");
  elements.intelNewsBody = byId("intel-news-body");
  elements.aggregateNewsCount = byId("aggregate-news-count");
  elements.aggregateNewsBody = byId("aggregate-news-body");
  elements.intelNewsRawCount = byId("intel-news-raw-count");
  elements.intelNewsRawBody = byId("intel-news-raw-body");
  elements.intelNewsRawPrev = byId("intel-news-raw-prev");
  elements.intelNewsRawNext = byId("intel-news-raw-next");
  elements.intelNewsRawPage = byId("intel-news-raw-page");
  elements.aggregateNewsRawCount = byId("aggregate-news-raw-count");
  elements.aggregateNewsRawBody = byId("aggregate-news-raw-body");
  elements.aggregateNewsRawPrev = byId("aggregate-news-raw-prev");
  elements.aggregateNewsRawNext = byId("aggregate-news-raw-next");
  elements.aggregateNewsRawPage = byId("aggregate-news-raw-page");
  elements.mediaStreamsUpdated = byId("media-streams-updated");
  elements.mediaStreamsBody = byId("media-streams-body");
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDate(value) {
  if (!value) {
    return "--";
  }
  return new Date(value).toLocaleString();
}

function formatShortTime(value) {
  if (!value) {
    return "--";
  }
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDurationMs(value) {
  const number = Number(value || 0);
  if (!Number.isFinite(number) || number <= 0) {
    return "--";
  }
  const seconds = Math.round(number / 1_000);
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes <= 0) {
    return `${remainder}s`;
  }
  return `${minutes}m ${String(remainder).padStart(2, "0")}s`;
}

function compactText(value = "", maxLength = 96) {
  const normalized = String(value || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "--";
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function summarizeSocketConnection(connection = {}) {
  if (!connection || typeof connection !== "object") {
    return "--";
  }

  const parts = [];
  if (connection.clientIp) {
    parts.push(String(connection.clientIp));
  }
  if (connection.userAgent) {
    parts.push(compactText(connection.userAgent, 72));
  }
  if (connection.origin) {
    parts.push(compactText(connection.origin, 48));
  }

  const summary = parts.join(" | ") || "--";
  const closeParts = [];
  if (connection.closeCode !== null && connection.closeCode !== undefined) {
    closeParts.push(`code ${connection.closeCode}`);
  }
  if (connection.closeReason) {
    closeParts.push(compactText(connection.closeReason, 48));
  }

  return closeParts.length ? `${summary} | ${closeParts.join(" | ")}` : summary;
}

function renderEmptyRow(colspan, message) {
  return `<tr><td colspan="${colspan}" class="text-light-emphasis">${escapeHtml(message)}</td></tr>`;
}

function renderSummaryCard(items = []) {
  return items
    .map(
      (item) => `
        <article class="diagnostic-item">
          <div class="diagnostic-item-header">
            <strong>${escapeHtml(item.label)}</strong>
            <span class="diagnostic-item-meta">${escapeHtml(item.value)}</span>
          </div>
          ${item.meta ? `<div class="diagnostic-item-meta">${escapeHtml(item.meta)}</div>` : ""}
        </article>
      `
    )
    .join("");
}

function percentiles(sample){
  return sample?.n ? formatDurationMs(sample.p50)+' / '+formatDurationMs(sample.p95)+' · n='+sample.n : 'Sin muestra';
}
function latencyCards(stats){
  if(!stats)return [];
  return Object.entries({regular:'Ordinaria',initial:'Inicial',recovery:'Recuperación'}).map(([key,label])=>{
    const row=stats[key];
    return {label:label+' · sesión · '+row.n+' entradas',value:'<15 min '+row.under15+' · >24 h '+row.overDay+' · sin hora fiable '+row.invalid,
      meta:'p50 / p95 · Publicación → recepción '+percentiles(row.publication)+' · Hasta commit '+percentiles(row.commit)+
        ' · Hasta aviso '+percentiles(row.notice)+' · Hasta confirmación del panel '+percentiles(row.panel)+
        ' · Commit → panel '+percentiles(row.total)};
  });
}
function renderServerSummary(health = {}, pipeline = {}) {
  const news = pipeline?.news || {};
  const websocket = health?.websocket || {};
  const websocketClientCount = Number(websocket.clientCount ?? health.websocketClients ?? 0);
  const lastConnectionSummary = summarizeSocketConnection(websocket.lastConnection || {});
  const lastDisconnectionSummary = summarizeSocketConnection(websocket.lastDisconnection || {});
  elements.serverSummaryBody.innerHTML = renderSummaryCard([
    {
      label: "Health",
      value: health.status || "unknown",
      meta: `Uptime ${Math.max(0, Number(health.uptimeSeconds || 0))}s`
    },
    {
      label: "WebSocket",
      value: `${websocketClientCount}`,
      meta:
        `path ${String(websocket.path || "--")} | heartbeat ${formatDurationMs(websocket.heartbeatMs)} | ` +
        `last connect ${lastConnectionSummary} | last disconnect ${lastDisconnectionSummary}`
    },
    {
      label: "Source mode",
      value: demo ? "Demostración local" : String(health.sourceMode || "--"),
      meta: `News provider ${String(news.provider || "--")}`
    },
    {
      label: "News cycle latency",
      value: formatDurationMs(news.lastDurationMs),
      meta: `Status ${String(news.lastStatus || "idle")}`
    },

    ...latencyCards(health.rssLatency),
    ...(health.situations?.streams||[]).map(stream=>({
      label:'Situaciones · '+stream.stream,
      value:stream.errorCode || (stream.hasMore?'Pendiente':'Al día'),
      meta:'Cursor '+stream.lastSequence+'/'+stream.headSequence+' · '+stream.processedEntries+
        ' procesadas · '+stream.excludedEntries+' excluidas'+(stream.oldestPendingAt?' · Pendiente desde '+formatDate(stream.oldestPendingAt):'')+
        (stream.blockedSequence?' · Bloqueo '+stream.blockedSequence:'')
    })),
    ...[...resourceCards(health.storage),...generationCards(health.storage)].map(({title, lines}) => ({
      label: title, value: lines[0], meta: lines.slice(1).join(" · ")
    }))
  ]);
  elements.serverSummaryUpdated.textContent = `Updated: ${formatDate(health.timestamp)}`;
}
function renderPipelineStatus(payload = {}) {
  const news = payload.news || {};
  elements.pipelineGeneratedAt.textContent = `Generated: ${formatDate(payload.generatedAt)}`;
  const rows = [
    {
      pipeline: "news",
      band: news.quotaBand || "--",
      nextRun: news.nextRecommendedRunAt ? `${formatShortTime(news.nextRecommendedRunAt)} (${formatDurationMs(news.nextDelayMs)})` : "--",
      lastRun: formatShortTime(news.lastCompletedAt),
      duration: formatDurationMs(news.lastDurationMs),
      status: news.lastStatus || "idle",
      mode: news.pageSize ? `page:${news.pageSize}` : "--",
      provider: news.provider || "--",
      lastError: (news.attempts || []).filter((item) => item.status === "error").map((item) => item.provider).join(", ") || "--"
    }
  ];

  elements.pipelineStatusBody.innerHTML = rows
    .map(
      (row) => `
        <tr>
          <td>${escapeHtml(row.pipeline)}</td>
          <td>${escapeHtml(row.band)}</td>
          <td>${escapeHtml(row.nextRun)}</td>
          <td>${escapeHtml(row.lastRun)}</td>
          <td>${escapeHtml(row.duration)}</td>
          <td>${escapeHtml(row.status)}</td>
          <td>${escapeHtml(row.mode)}</td>
          <td>${escapeHtml(row.provider)}</td>
          <td>${escapeHtml(row.lastError)}</td>
        </tr>
      `
    )
    .join("");

}

function renderNewsRows(items = [], { linkTitles = false } = {}) {
  return items
    .map((item) => {
      const title = escapeHtml(item.title || "--");
      const titleMarkup =
        linkTitles && /^https?:\/\//i.test(item.url)
          ? `<a class="admin-table-title-link" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${title}</a>`
          : title;
      return `
        <tr>
          <td>${escapeHtml(formatDate(item.publishedAt))}</td>
          <td>${escapeHtml(item.sourceName || "Unknown")}</td>
          <td>${titleMarkup}</td>
          <td>${escapeHtml(item.provider || "--")}</td>
        </tr>
      `;
    })
    .join("");
}

function renderNewsTable(items = [], tbody, countLabel, options = {}) {
  const {
    countText = `${items.length} items`,
    emptyMessage = "No news data available.",
    limit = 50,
    linkTitles = false
  } = options;
  countLabel.textContent = countText;
  if (!items.length) {
    tbody.innerHTML = renderEmptyRow(4, emptyMessage);
    return;
  }

  tbody.innerHTML = renderNewsRows(items.slice(0, limit), { linkTitles });
}

const RAW_PAGE_SIZE = 100;
const rawPaginationState = {
  intel: 1,
  rssAggregate: 1
};
function formatRemainingValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : "--";
}

function formatLimitValue(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? String(number) : "--";
}

function resolveHardLimit(snapshot = {}, period = "day") {
  if (period === "minute") {
    return snapshot.hardMinuteLimit ?? snapshot.configuredMinuteLimit ?? null;
  }
  return snapshot.hardDailyLimit ?? snapshot.configuredDailyLimit ?? snapshot.configuredLimit ?? null;
}

function resolveBudgetLimit(snapshot = {}, period = "day") {
  return period === "minute" ? snapshot.budgetMinuteLimit ?? null : snapshot.budgetDailyLimit ?? null;
}

function renderApiLimits(payload = {}) {
  const providers = payload.providers || [];
  elements.apiLimitsUpdated.textContent = `Updated: ${formatDate(payload.generatedAt)}`;
  if (!providers.length) {
    elements.apiLimitsBody.innerHTML = renderEmptyRow(14, "No API limits data available.");
    return;
  }
  elements.apiLimitsBody.innerHTML = providers
    .map((provider) => {
      const statusClass = provider.exhausted ? "text-danger" : "text-light-emphasis";
      return `
        <tr>
          <td>${escapeHtml(provider.provider)}</td>
          <td>${escapeHtml(provider.quotaBand || "--")}</td>
          <td>${escapeHtml(String(provider.unitsMinute ?? provider.callsMinute ?? "--"))}</td>
          <td>${escapeHtml(formatLimitValue(resolveHardLimit(provider, "minute")))}</td>
          <td>${escapeHtml(formatLimitValue(resolveBudgetLimit(provider, "minute")))}</td>
          <td>${escapeHtml(formatRemainingValue(provider.effectiveRemainingMinute))}</td>
          <td>${escapeHtml(String(provider.units24h ?? provider.calls24h ?? "--"))}</td>
          <td>${escapeHtml(formatLimitValue(resolveHardLimit(provider, "day")))}</td>
          <td>${escapeHtml(formatLimitValue(resolveBudgetLimit(provider, "day")))}</td>
          <td>${escapeHtml(formatRemainingValue(provider.effectiveRemainingDay))}</td>
          <td>${escapeHtml(formatShortTime(provider.nextMinuteResetAt))}</td>
          <td>${escapeHtml(formatShortTime(provider.nextDailyResetAt))}</td>
          <td>${escapeHtml(provider.operationalStatus || "--")}</td>
          <td class="${statusClass}">${escapeHtml(provider.lastStatus || "idle")}</td>
        </tr>
      `;
    })
    .join("");
}

function renderRawPagination(pagination = {}, pageLabel, prevButton, nextButton) {
  const page = Number(pagination.page || 1);
  const totalPages = Number(pagination.totalPages || 1);
  pageLabel.textContent = `Page ${page} of ${totalPages}`;
  prevButton.disabled = page <= 1;
  nextButton.disabled = page >= totalPages;
}

function applyRawNewsPayload(datasetKey, payload = {}) {
  const config =
    datasetKey === "intel"
      ? {
          countLabel: elements.intelNewsRawCount,
          tbody: elements.intelNewsRawBody,
          pageLabel: elements.intelNewsRawPage,
          prevButton: elements.intelNewsRawPrev,
          nextButton: elements.intelNewsRawNext,
          emptyMessage: "No raw intel news available."
        }
      : {
          countLabel: elements.aggregateNewsRawCount,
          tbody: elements.aggregateNewsRawBody,
          pageLabel: elements.aggregateNewsRawPage,
          prevButton: elements.aggregateNewsRawPrev,
          nextButton: elements.aggregateNewsRawNext,
          emptyMessage: "No raw RSS aggregate news available."
        };
  const summary = payload.summary || {};
  const pagination = payload.pagination || {};
  rawPaginationState[datasetKey] = Number(pagination.page || rawPaginationState[datasetKey] || 1);

  const countText =
    datasetKey === "intel"
      ? `raw: ${Number(summary.rawTotal || 0)} | selected: ${Number(summary.selectedTotal || 0)} | query length: ${Number(summary.queryLengthTotal || 0)}`
      : `raw: ${Number(summary.rawTotal || 0)}`;

  renderNewsTable(payload.items || [], config.tbody, config.countLabel, {
    countText,
    emptyMessage: config.emptyMessage,
    limit: payload.items?.length || RAW_PAGE_SIZE,
    linkTitles: true
  });
  renderRawPagination(pagination, config.pageLabel, config.prevButton, config.nextButton);
}

let generation=0;
function invalidateNews() {
  observatory.clear?.();
  generation++;
  for (const body of [elements.intelNewsBody,elements.aggregateNewsBody,elements.intelNewsRawBody,elements.aggregateNewsRawBody]) body.replaceChildren();
}
async function refreshRawNewsDataset(datasetKey) {
  const request=generation;
  const dataset = datasetKey === "intel" ? "intel" : "rss-aggregate";
  const payload = await api.getAdminNewsRaw({
    dataset,
    page: rawPaginationState[datasetKey],
    pageSize: RAW_PAGE_SIZE
  });
  if (request===generation) applyRawNewsPayload(datasetKey, payload);
  return payload;
}

async function handleRawPaginationClick(datasetKey, direction) {
  const currentPage = rawPaginationState[datasetKey] || 1;
  rawPaginationState[datasetKey] = Math.max(1, currentPage + direction);
  try {
    await refreshRawNewsDataset(datasetKey);
  } catch (error) {
    rawPaginationState[datasetKey] = currentPage;
    console.error("raw news pagination failed", error);
  }
}


let health, rssPage=0;
function display(sample) {
  health = sample;
  const feeds=sample.storage?.rssFeeds ?? sample.storage?.worker?.rss?.catalogStatus;
  if(!demo && feeds?.length){
    const active=feeds.filter(row=>row.enabled!==false), pages=Math.ceil(active.length/24);
    rssPage=Math.min(rssPage,Math.max(0,pages-1));
    const cards=active.slice(rssPage*24,rssPage*24+24)
      .map(row=>({label:row.label,value:row.status,meta:row.lastSuccessfulCheckAt
        ?'Última lectura '+formatDate(row.lastSuccessfulCheckAt)+' · '+row.count+' noticias'+
          (sample.rssLatency?.sources?.[row.sourceId]?' · Ordinaria p50 / p95 · '+['publication','commit','notice','panel'].map((k,i)=>
            ['Recepción','Commit','Aviso','Panel'][i]+' '+percentiles(sample.rssLatency.sources[row.sourceId].regular[k])).join(' · '):''):'Sin lecturas correctas'}));
    for(const row of sample.awareness??[]){
      const quality=row.attempts?Math.floor(row.successRate*100)+'%':'—';
      cards.push({label:'Awareness · '+row.name,value:row.status+' · '+row.reason,
        meta:row.successes+'/'+row.attempts+' · '+quality+(row.eligibleAt?' · 7 d '+formatDate(row.eligibleAt):'')});
    }
    if(cards.length) {
      const area=elements.rssFeedStatusBody;
      area.innerHTML=renderSummaryCard(cards);
      if(pages>1){
        const nav=document.createElement('div');
        nav.className='d-flex align-items-center gap-2 mb-2';
        nav.textContent=active.length+' canales · '+(rssPage+1)+' / '+pages;
        for(const [delta,text] of [[-1,'Anterior'],[1,'Siguiente']]){
          const button=document.createElement('button');
          button.type='button';
          button.className='btn btn-sm btn-outline-secondary';
          button.textContent=text;
          button.disabled=rssPage+delta<0||rssPage+delta>=pages;
          button.onclick=()=>{rssPage+=delta;display(health);};
          nav.append(button);
        }
        area.prepend(nav);
      }
    }
  }
  renderServerSummary(sample, sample.pipeline);
  elements.adminLastRefresh.textContent = "Updated: " + formatDate(sample.timestamp);
}

async function refreshAll() {
  try {
    const [sample,situations]=await Promise.all([api.getHealth(),demo?null:api.getSituationStatus().catch(()=>null)]);
    sample.situations=situations;
    display(sample);
    renderPipelineStatus({...sample.pipeline, generatedAt:sample.timestamp});
  } catch {
    elements.adminLastRefresh.textContent = "Health unavailable";
    elements.serverSummaryBody.textContent = "No data available.";
  }
}

async function refreshNews() {
  const request=++generation;
  const result = await api.getNews();
  if (request!==generation) return;
  const rows = (Array.isArray(result) ? result : result.news).map(row=>({...row,sourceName:row.sourceName||row.source}));
  if (demo) {
    for (const key of ["intel","rssAggregate"]) applyRawNewsPayload(key,{
      items:rows,summary:{rawTotal:rows.length,selectedTotal:rows.length},
      pagination:{page:1,totalPages:1}
    });
    elements.rssFeedStatusBody.textContent="Demostración local · RSS sin conexión";
  } else {
    await Promise.all(["intel","rssAggregate"].map(refreshRawNewsDataset));
  }
  if (request!==generation) return;
  renderNewsTable(rows, elements.intelNewsBody, elements.intelNewsCount, {linkTitles:true});
  renderNewsTable(rows.filter(row=>row.provider==="rss"), elements.aggregateNewsBody, elements.aggregateNewsCount, {linkTitles:true});
}

cacheElements();
const observatory=mountAdminWorld(demo);
for (const el of [elements.mediaStreamSummaryBody, elements.pipelineDiagnosticsBody,
  elements.rssFeedStatusBody, elements.recentCycleErrorsBody]) el.textContent = "No data available.";
for (const el of [elements.intelNewsRawBody,elements.aggregateNewsRawBody,elements.apiLimitsBody,elements.mediaStreamsBody]) {
  el.innerHTML = renderEmptyRow(el.closest("table").querySelectorAll("th").length, "No data available.");
}
for (const el of document.querySelectorAll("[id*='raw-prev'],[id*='raw-next']")) el.disabled=true;
if (!demo) {
  api.getLimits().then(renderApiLimits).catch(()=>{elements.apiLimitsUpdated.textContent="Unavailable";});
  for (const [key,prev,next] of [
    ["intel", elements.intelNewsRawPrev,elements.intelNewsRawNext],
    ["rssAggregate",elements.aggregateNewsRawPrev,elements.aggregateNewsRawNext]
  ]) {
    prev.addEventListener("click",()=>handleRawPaginationClick(key,-1));
    next.addEventListener("click",()=>handleRawPaginationClick(key,1));
  }
}
let connected=false;
const socket = new RealtimeSocket({
  onStatusChange: status=>{
    if (status==="reconnecting") elements.adminLastRefresh.textContent="WS: reconnecting · Last update " + formatDate(health?.timestamp);
  },
  onMessage: ({type,data})=>{
    if (type==="storage:sample:v1" && health) {
      display({...health, timestamp:data.volumes.SSD.sampledAt, storage:{...health.storage,...data}});
    }
    if (type==="ws:ready:v2") {
      if(connected) { if(!demo)invalidateNews(); void refreshAll(); refreshNews().catch(()=>{elements.intelNewsCount.textContent="News unavailable";}); }
      connected=true;
    }
    if (type==="resync:required:v2") {
      if(data?.reason==='news-restricted')invalidateNews();
      void refreshAll();
      refreshNews().catch(()=>{elements.intelNewsCount.textContent='News unavailable';});
    }
    if (type==="state:revision:v2" && !demo){void refreshAll();observatory.refresh?.();}
    if (type==="state:revision:v2") refreshNews().catch(()=>{ elements.intelNewsCount.textContent="News unavailable"; });
  }
});
void refreshAll();
refreshNews().catch(()=>{ elements.intelNewsCount.textContent="News unavailable"; });
socket.connect();
window.addEventListener("pagehide",()=>{ if(!demo)invalidateNews(); socket.close(); });
window.addEventListener("pageshow",event=>{ if (event.persisted) socket.connect(); });
