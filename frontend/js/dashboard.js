import { api, demo } from "./api.js";
import { RealtimeSocket } from "./websocket.js";
import { renderWorldBrief } from "./intelligence/worldBrief.js";
import { renderThreatClassifier } from "./intelligence/threatClassifier.js";
import { renderRiskEngine } from "./intelligence/riskEngine.js";
import { renderTrendDetector } from "./intelligence/trendDetector.js";
import { renderEscalationHotspots } from "./intelligence/escalationHotspots.js";
import { renderSignalAnomalies } from "./intelligence/signalAnomalies.js";
import { HotspotMap, getLevelColor } from "./map.js";

const elements = {};
let newsDrawerInstance;
let currentNewsById = new Map();
let selectedCountries = new Set(["ALL"]);
let currentWatchlist = [];
const deriveArticleLevel = article => article.threatLevel
  ? article.threatLevel[0].toUpperCase()+article.threatLevel.slice(1) : "Unrated";
const NEWS_PLACEHOLDER_SRC = "/assets/news-placeholder.svg";
function byId(id) {
  return document.getElementById(id);
}

function cacheElements() {
  elements.sourceModeBadge = byId("source-mode-badge");
  elements.wsStatusBadge = byId("ws-status-badge");
  elements.lastUpdateText = byId("last-update-text");
  elements.riskChart = byId("risk-chart");
  elements.distCritical = byId("dist-critical");
  elements.distElevated = byId("dist-elevated");
  elements.distMonitoring = byId("dist-monitoring");
  elements.distStable = byId("dist-stable");
  elements.newsCount = byId("news-count");
  elements.newsFeed = byId("news-feed");
  elements.countryFilterBar = byId("country-filter-bar");
  elements.refreshNewsBtn = byId("refresh-news-btn");
  elements.refreshNewsStatus = byId("refresh-news-status");
  elements.newsDrawer = byId("news-detail-drawer");
  elements.newsDrawerTitle = byId("news-detail-title");
  elements.newsDrawerMeta = byId("news-drawer-meta");
  elements.newsDrawerImage = byId("news-drawer-image");
  elements.newsDrawerBody = byId("news-drawer-body");
  elements.newsDrawerLink = byId("news-drawer-link");
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderEmptyStateCard(message, actionLabel = "") {
  const button = actionLabel
    ? `<div class="mt-2"><button class="btn btn-sm btn-outline-info" type="button" data-action="show-all-countries">${escapeHtml(
      actionLabel
    )}</button></div>`
    : "";
  return `<div class="empty-state-card small text-light-emphasis">${escapeHtml(message)}${button}</div>`;
}

function initNewsDrawer() {
  if (!elements.newsDrawer || !window.bootstrap?.Offcanvas) {
    return;
  }

  newsDrawerInstance = window.bootstrap.Offcanvas.getOrCreateInstance(elements.newsDrawer);
}

function resolveNewsText(article = {}) {
  return String(article.fullText || article.content || article.excerpt || article.description || "").trim();
}

function resolveNewsExcerpt(article = {}) {
  const value = String(article.excerpt || article.description || article.fullText || article.content || "").trim();
  return value || "No summary available.";
}

function buildNewsParagraphs(article = {}) {
  if (!demo && article.usagePolicy==='headline-only-link-out') return ['Headline only. Read the article at the source.'];
  const fullText = resolveNewsText(article);
  const paragraphs = fullText
    .split(/\n{2,}|\r\n\r\n/)
    .map((paragraph) => String(paragraph || "").trim())
    .filter(Boolean);

  if (paragraphs.length) {
    return paragraphs.slice(0, 10);
  }

  const excerpt = resolveNewsExcerpt(article);
  return excerpt ? [excerpt] : [];
}

function openNewsDrawer(articleId = "") {
  const article = currentNewsById.get(articleId);
  if (!article || !elements.newsDrawerTitle || !elements.newsDrawerMeta || !elements.newsDrawerBody || !elements.newsDrawerLink) {
    return;
  }

  const level = deriveArticleLevel(article);
  const mentions = placeLabel(article);
  const metaItems = [article.notice==='priority' && "RSS priority · headline rules", article.synthetic && "SIMULATED", article.sourceName || "Unknown Source", formatDate(article.publishedAt), level, mentions, String(article.provider || "").toUpperCase()].filter(Boolean);

  elements.newsDrawerTitle.textContent = String(article.title || "Headline").trim() || "Headline";
  elements.newsDrawerMeta.innerHTML = metaItems
    .map((item) => `<span class="news-meta-pill">${escapeHtml(item)}</span>`)
    .join("");
  elements.newsDrawerBody.innerHTML = buildNewsParagraphs(article)
    .map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`)
    .join("");

  if (demo && article.versions?.length) {
    const body=elements.newsDrawerBody;
    const clock=stamp=>stamp?.slice(11,19)+' UTC';
    const add=(parent,tag,text)=>{
      const element=document.createElement(tag);
      element.textContent=text;
      parent.append(element);
      return element;
    };
    body.replaceChildren();
    add(body,'p','Editor del ejercicio · '+(article.publisherName||'desconocido')+
      ' · Descubrimiento RSS · '+article.discovery+' · Origen citado · '+(article.citedOrigin||'desconocido'));
    if(article.replica) add(body,'p','Réplica de la Agencia A declarada en el ejercicio. Sin corroboración independiente.');
    for (const version of article.versions) {
      const correction=version.reason==='correction';
      const details=document.createElement('details');
      details.open=true;
      body.append(details);
      add(details,'summary','V'+version.number+' · '+(correction?'Rectificación del ejercicio':'Publicación inicial')+
        (version.editorialAt?' · '+clock(version.editorialAt):''));
      add(details,'p',version.title);
      add(details,'p','Registro en archivo · '+clock(version.observedAt)).className='text-secondary small';
    }
    if (article.versions.length===2) add(body,'p','Cambio de titular · La agencia rectifica el cierre del puerto e indica que sigue abierto con retrasos.');
  }
  elements.newsDrawerLink.href = String(article.url || "#");
  elements.newsDrawerLink.classList.toggle("disabled", !article.url);
  elements.newsDrawerLink.setAttribute("aria-disabled", article.url ? "false" : "true");

  newsDrawerInstance?.show();
}
function formatDate(value) {
  if (!value) {
    return "--";
  }
  return new Date(value).toLocaleString();
}

function wsBadgeClass(status) {
  if (status === "connected") {
    return "text-bg-success";
  }
  if (status === "reconnecting" || status === "connecting") {
    return "text-bg-warning";
  }
  if (status === "error") {
    return "text-bg-danger";
  }
  return "text-bg-secondary";
}

function qualityBadgeClass(mode) {
  if (mode === "disabled") {
    return "badge-data-disabled";
  }
  if (mode === "live") {
    return "badge-data-live";
  }
  if (mode === "mixed") {
    return "badge-data-mixed";
  }
  return "badge-data-fallback";
}
function newsLevelClass(level) {
  if (level === "Critical") {
    return "news-level-critical";
  }
  if (level === "Elevated") {
    return "news-level-elevated";
  }
  if (level === "Monitoring") {
    return "news-level-monitoring";
  }
  return "news-level-stable";
}

function selectedIncludesAll() {
  return selectedCountries.has("ALL");
}

function activeCountryList() {
  if (selectedIncludesAll()) {
    return [];
  }
  return [...selectedCountries];
}

function intersectsCountries(mentions = [], countriesSet) {
  if (!countriesSet.size) {
    return true;
  }
  return mentions.some((iso2) => countriesSet.has(iso2));
}

function setQualityBadge(element, label, quality = {}) {
  if (!element) {
    return;
  }
  const mode = quality.mode || "fallback";
  element.className = `badge ${qualityBadgeClass(mode)}`;
  const suffix = mode === "fallback" && quality.synthetic ? " (SIM)" : "";
  element.textContent = `${label}: ${mode}${suffix}`;
  element.title = quality.reason || "";
}
function renderCountryFilters() {

  const selectedList = activeCountryList().filter((iso2) => currentWatchlist.includes(iso2));
  const allSelected = selectedIncludesAll();
  const summaryLabel = allSelected ? "Countries: ALL" : `Countries: ${selectedList.length}/${currentWatchlist.length}`;
  const selectedChipHtml = allSelected
    ? '<button class="filter-chip active" data-country="ALL" type="button">ALL</button>'
    : selectedList
        .map(
          (iso2) =>
            `<button class="filter-chip active" data-country="${escapeHtml(iso2)}" type="button">${escapeHtml(iso2)}</button>`
        )
        .join("");

  elements.countryFilterBar.innerHTML = `
    <details class="country-picker">
      <summary class="country-picker-summary">${escapeHtml(summaryLabel)}</summary>
      <div class="country-picker-menu">
        <label class="country-picker-option">
          <input type="checkbox" data-country-toggle="ALL" ${allSelected ? "checked" : ""} />
          <span>ALL countries</span>
        </label>
        ${currentWatchlist
          .map((iso2) => {
            const checked = !allSelected && selectedCountries.has(iso2) ? "checked" : "";
            return `
              <label class="country-picker-option">
                <input type="checkbox" data-country-toggle="${escapeHtml(iso2)}" ${checked} />
                <span>${escapeHtml(iso2)}</span>
              </label>
            `;
          })
          .join("")}
      </div>
    </details>
    <div class="country-selected-chips">
      ${selectedChipHtml || '<span class="small text-light-emphasis">No countries selected</span>'}
    </div>
  `;
}
function handleFilterClick(event) {
  const button = event.target.closest("[data-country]");
  if (!button) {
    return;
  }

  const country = button.dataset.country;
  if (country === "ALL") {
    selectedCountries = new Set(["ALL"]);
    renderCountryFilters();
    requestFilteredSnapshot();
    return;
  }

  if (selectedCountries.has("ALL")) {
    selectedCountries.delete("ALL");
  }

  if (selectedCountries.has(country)) {
    selectedCountries.delete(country);
  } else {
    selectedCountries.add(country);
  }

  if (!selectedCountries.size) {
    selectedCountries = new Set(["ALL"]);
  }

  renderCountryFilters();
  requestFilteredSnapshot();
}

function handleCountryPickerChange(event) {
  const input = event.target.closest("[data-country-toggle]");
  if (!input) {
    return;
  }

  const country = input.dataset.countryToggle;
  if (country === "ALL") {
    selectedCountries = new Set(["ALL"]);
    renderCountryFilters();
    requestFilteredSnapshot();
    return;
  }

  if (selectedCountries.has("ALL")) {
    selectedCountries = new Set();
  }

  if (input.checked) {
    selectedCountries.add(country);
  } else {
    selectedCountries.delete(country);
  }

  if (!selectedCountries.size) {
    selectedCountries = new Set(["ALL"]);
  }

  renderCountryFilters();
  requestFilteredSnapshot();
}
function renderNews(news = [], countries = {}) {
  const ordered = [...news].sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  elements.newsCount.textContent = `${ordered.length} items`;
  currentNewsById = new Map(ordered.map((article) => [String(article.id), article]));

  if (!ordered.length) {
    elements.newsFeed.innerHTML = '<div class="p-3 small text-light-emphasis">No intelligence items available.</div>';
    return;
  }

  elements.newsFeed.innerHTML = ordered
    .slice(0, pageLimit)
    .map((article) => {
      const level = deriveArticleLevel(article, countries);
      const mentions = placeLabel(article);
      const title = String(article.title || "").trim() || "Untitled headline";
      const description = article.usagePolicy==='headline-only-link-out' ? '' : resolveNewsExcerpt(article);
      const thumbnail = `<img class="news-thumb news-thumb-placeholder news-thumb-fallback" src="${NEWS_PLACEHOLDER_SRC}" alt="No image" loading="lazy" />`;
      const flag = article.synthetic ? '<span class="news-flag">SIMULATED</span>'
        : article.notice==='priority' ? '<span class="news-flag" title="Headline matched elevated or critical relevance rules">RSS ALERT</span>'
        : article.notice==='new' ? '<span class="news-meta-pill">NEW</span>' : "";
      const provider = String(article.provider || "").toUpperCase() || "RSS";

      return `
      <article class="news-item ${newsLevelClass(level)}">
        ${thumbnail}
        <div class="news-content">
          <h3>${escapeHtml(title)}</h3>
          ${description ? '<p class="news-item-excerpt">'+escapeHtml(description)+'</p>' : ''}
          <div class="news-item-footer">
            <div class="news-item-meta">
              <span class="news-meta-pill">${escapeHtml(article.sourceName)}</span>
              <span class="news-meta-pill">${formatDate(article.publishedAt)}</span>
              <span class="news-meta-pill">${escapeHtml(level)}</span>
              <span class="news-meta-pill">${escapeHtml(mentions)}</span>
              <span class="news-meta-pill">${escapeHtml(provider)}</span>
              ${flag}
            </div>
            <div class="news-card-actions">
              <button class="btn btn-sm btn-outline-info news-card-cta" type="button" data-action="open-news" data-news-id="${escapeHtml(
        article.id
      )}">Open brief</button>
              <a class="btn btn-sm btn-outline-light" href="${escapeHtml(article.url || "#")}" target="_blank" rel="noopener noreferrer">Source</a>
            </div>
          </div>
        </div>
      </article>
    `;
    })
    .join("");
}
function setWsStatus(status) {
  elements.wsStatusBadge.className = `badge ${wsBadgeClass(status)}`;
  elements.wsStatusBadge.textContent = `WS: ${status}`;
}

function placeLabel(article) {
  if (article.place?.precision === "exercise-point") return article.place.name;
  if (article.place?.precision === "ambiguous") return "Ubicación ambigua";
  return article.synthetic ? "Sin ubicación" : article.countryMentions?.join(", ") || "Global";
}

let metrics, riskChart, pageLimit = 40;
function distributionFromCountries(countries) {
  const totals = {
    Critical: 0,
    Elevated: 0,
    Monitoring: 0,
    Stable: 0
  };

  for (const country of Object.values(countries || {})) {
    totals[country.level] += 1;
  }
  return totals;
}

function renderDistribution(countries) {
  const totals = distributionFromCountries(countries);
  elements.distCritical.textContent = `Critical: ${totals.Critical}`;
  elements.distElevated.textContent = `Elevated: ${totals.Elevated}`;
  elements.distMonitoring.textContent = `Monitoring: ${totals.Monitoring}`;
  elements.distStable.textContent = `Stable: ${totals.Stable}`;
}

function chartAxesOptions() {
  return {
    x: {
      ticks: { color: "#e1eefc", maxTicksLimit: 8 },
      grid: { color: "rgba(151, 169, 190, 0.2)" },
      border: { color: "rgba(151, 169, 190, 0.26)" }
    },
    y: {
      beginAtZero: true,
      ticks: { color: "#e1eefc" },
      grid: { color: "rgba(151, 169, 190, 0.22)" },
      border: { color: "rgba(151, 169, 190, 0.26)" }
    }
  };
}

function initRiskChart() {
  riskChart = new Chart(elements.riskChart.getContext("2d"), {
    type: "bar",
    data: {
      labels: [],
      datasets: [
        {
          label: "Risk Score",
          data: [],
          backgroundColor: [],
          borderRadius: 6,
          borderSkipped: false
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { display: false } },
      scales: chartAxesOptions()
    }
  });
}
function renderRiskChart(countries) {
  const topCountries = Object.values(countries || {})
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);

  riskChart.data.labels = topCountries.map((country) => `${country.iso2} ${country.country}`);
  riskChart.data.datasets[0].data = topCountries.map((country) => country.score);
  riskChart.data.datasets[0].backgroundColor = topCountries.map((country) => getLevelColor(country.level));
  riskChart.update();
}

function renderEditorial(items) {
  const news={items}, hotspots={hotspots:[]}, anomalies=metrics?.anomalies||{items:[]};
  const empty=renderEmptyStateCard("No data available.");
  for (const el of document.querySelectorAll(".intel-card > div")) el.innerHTML=empty;
  if (items.length) {
    renderWorldBrief({data:{news,hotspots}});
    renderTrendDetector({data:{news,anomalies}});
    if(items.some(item=>item.threatLevel)) renderThreatClassifier({data:news});
  }
  if(metrics?.ranking?.length) renderRiskEngine({data:metrics});
  if(anomalies.items?.length) renderSignalAnomalies({data:anomalies});
  if(hotspots.hotspots.length) renderEscalationHotspots({data:hotspots});
  if (!demo && window.Chart && metrics?.countries) {
    if (!riskChart) initRiskChart();
    renderDistribution(metrics.countries);
    renderRiskChart(metrics.countries);
  }
}

let articles = [], focusId = null, selectedId = null, drawerId = null;
let sourceMode = "stored";
let connected = false, pending, lastCut, mapAvailable = true;
const anchors = new Map();
const articleButton = id => [...elements.newsFeed.querySelectorAll("[data-news-id]")].find(el=>el.dataset.newsId===id);
const hotspotMap = new HotspotMap("hotspot-map", selectPlace, ok => {
  mapAvailable = ok;
  showQuality();
});

function showQuality() {
  const mode = demo ? "simulated" : sourceMode;
  setQualityBadge(byId("quality-news-badge"), "Data", {mode});
  const places=demo || articles.some(row=>row.place?.id);
  setQualityBadge(byId("quality-hotspots-badge"), "Data", {mode:!mapAvailable ? "base unavailable" : places ? mode : "no verified locations"});
}

function selectPlace(id) {
  const next = id === focusId ? null : id;
  anchors.set(focusId, elements.newsFeed.scrollTop);
  focusId = next;
  renderCut();
  elements.newsFeed.scrollTop = anchors.get(next) ?? 0;
  if (!next) hotspotMap.markers?.get(id)?.getElement().focus({preventScroll:true});
}

function renderCut() {
  const {newsFeed, countryFilterBar} = elements;
  const anchor = [...newsFeed.querySelectorAll(".news-item")].find(el =>
    el.getBoundingClientRect().bottom > newsFeed.getBoundingClientRect().top);
  const anchorId = anchor?.querySelector("[data-news-id]")?.dataset.newsId;
  const top = anchor?.getBoundingClientRect().top;
  const previous = document.activeElement?.dataset.newsId;
  const countries = new Set(activeCountryList());
  const scoped = articles.filter(row=>intersectsCountries(row.countryMentions, countries));
  const place = scoped.find(row=>row.place?.id===focusId)?.place;
  if (!place) focusId = null;
  countryFilterBar.querySelector("[data-clear-place]")?.remove();
  if (place) {
    const clear = document.createElement("button");
    clear.className = "filter-chip active";
    clear.dataset.clearPlace = place.id;
    clear.textContent = place.name + " ×";
    clear.addEventListener("click",()=>selectPlace(place.id));
    countryFilterBar.append(clear);
  }
  const visible = place ? scoped.filter(row=>row.place?.id===focusId) : scoped;
  renderNews(visible);
  renderEditorial(visible);
  const restored = articleButton(anchorId)?.closest(".news-item");
  if (restored) newsFeed.scrollTop += restored.getBoundingClientRect().top - top;
  if (previous) articleButton(previous)?.focus({preventScroll:true});
  const selected = currentNewsById.get(selectedId);
  articleButton(selectedId)?.setAttribute("aria-current","true");
  if (drawerId) {
    if (currentNewsById.has(drawerId)) openNewsDrawer(drawerId);
    else clearDrawer();
  }
  hotspotMap.render(scoped, focusId || selected?.place?.id);
}

function requestFilteredSnapshot() {
  anchors.clear();
  renderCut();
}

function clearDrawer() {
  elements.newsDrawerTitle.textContent = "";
  elements.newsDrawerBody.replaceChildren();
  elements.newsDrawerMeta.replaceChildren();
  elements.newsDrawerLink.removeAttribute("href");
  newsDrawerInstance?.hide();
}

function readArticle(id) {
  const article = currentNewsById.get(id);
  if (!article) return;
  articleButton(selectedId)?.removeAttribute("aria-current");
  selectedId = drawerId = id;
  articleButton(id)?.setAttribute("aria-current", "true");
  hotspotMap.highlight(article.place);
  history.pushState({article:id}, "", "#news-" + encodeURIComponent(id));
  openNewsDrawer(id);
}

async function refresh() {
  pending?.abort();
  const controller = pending = new AbortController();
  if (!lastCut) elements.refreshNewsStatus.textContent = "Refresh: loading";
  try {
    const result = await api.getNews(controller.signal);
    if (controller.signal.aborted) return;
    const rows = Array.isArray(result) ? result : result.news;
    if (!Array.isArray(rows) || rows.length>100) throw Error("Invalid cut");
    metrics=result.metrics;
    sourceMode=result.meta?.newsRead?.freshness?.sourceMode || 'stored';
    articles = rows.filter(row=>row.publicationStatus!=='withdrawn').map(row=>({
      ...row, sourceName: String(row.sourceName || row.source || "Unknown Source").replaceAll("&#8211;", "–"),
      url: /^https?:\/\//i.test(row.url) ? row.url : null
    }));
    currentWatchlist = [...new Set(articles.flatMap(row=>row.countryMentions || []))].sort();
    renderCountryFilters();
    renderCut();
    showQuality();
    lastCut = new Date();
    elements.lastUpdateText.textContent = "Last update: " + formatDate(lastCut);
    const alerts=articles.filter(row=>row.notice==='priority').length;
    const fresh=articles.filter(row=>row.notice==='new').length;
    elements.refreshNewsStatus.textContent = alerts || fresh ? 'RSS · '+alerts+' alerts · '+fresh+' other new' : 'Refresh: idle';
    elements.sourceModeBadge.textContent = demo ? "Source: synthetic" : "Source: "+sourceMode;
  } catch {
    if (controller.signal.aborted) return;
    elements.refreshNewsStatus.textContent = "Refresh: error";
    setQualityBadge(byId("quality-news-badge"),"Data",{mode:"unavailable"});
    if (!lastCut) elements.newsFeed.innerHTML = renderEmptyStateCard("News unavailable. Use Update to retry.");
  }
}

cacheElements();
initNewsDrawer();
try {
  hotspotMap.init();
} catch {
  mapAvailable = false;
  byId("hotspot-map").innerHTML = renderEmptyStateCard("Map unavailable.");
}
for (const el of document.querySelectorAll(demo ? "#situational-workspace-panel, .chart-wrap" : "#situational-workspace-panel")) {
  el.innerHTML = renderEmptyStateCard("No data available.");
}
elements.countryFilterBar.addEventListener("click", handleFilterClick);
elements.countryFilterBar.addEventListener("change", handleCountryPickerChange);
elements.newsFeed.addEventListener("scroll",()=>{
  const el=elements.newsFeed;
  if (currentNewsById.size>pageLimit && el.scrollTop+el.clientHeight>=el.scrollHeight-60) {
    pageLimit=Math.min(100,pageLimit+40);
    renderCut();
  }
},{passive:true});
elements.newsFeed.addEventListener("keydown", event => {
  const button = event.target.closest("[data-news-id]");
  if (button && event.key === "Enter") {
    event.preventDefault();
    if (!event.repeat) readArticle(button.dataset.newsId);
  }
});
elements.newsFeed.addEventListener("click", event => {
  if (event.target.closest("a")) return;
  const target = event.target.closest(".news-item")?.querySelector("[data-news-id]");
  if (target) readArticle(target.dataset.newsId);
});
elements.refreshNewsBtn.addEventListener("click", refresh);
elements.newsDrawer.addEventListener("hidden.bs.offcanvas", () => {
  const id = drawerId;
  drawerId = null;
  if (history.state?.article===id) history.back();
  articleButton(id)?.focus({preventScroll:true});
});
window.addEventListener("popstate", () => {
  if (!history.state?.article) newsDrawerInstance?.hide();
  else if (currentNewsById.has(history.state.article)) openNewsDrawer(drawerId = history.state.article);
});
function invalidateNews() {
  pending?.abort();
  articles=[];
  elements.refreshNewsStatus.textContent='';
  metrics=null;
  lastCut=null;
  clearDrawer();
  renderCut();
}

const socket = new RealtimeSocket({
  onStatusChange: setWsStatus,
  onMessage: ({type,data})=>{
    if (data?.reason==='news-restricted') invalidateNews();
    if (type === "ws:ready:v2") {
      if (connected) { if (!demo) invalidateNews(); refresh(); }
      connected = true;
    } else if (["state:revision:v2","resync:required:v2"].includes(type)) refresh();
  }
});
void refresh();
socket.connect();
window.addEventListener("pagehide",()=>{ pending?.abort(); if(!demo)invalidateNews(); socket.close(); });
window.addEventListener("pageshow",event=>{ if (event.persisted) socket.connect(); });
