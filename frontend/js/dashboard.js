import {mountIntelligence} from './intelligence.js';
import {illustration,photo} from './world.js';
import { api, demo } from "./api.js";
import { RealtimeSocket } from "./websocket.js";
import { matchesProfile, situationCards, mountAwarenessCenter } from "./awareness.js";
import { HotspotMap } from "./map.js";

const elements = {};
let newsDrawerInstance;
let currentNewsById = new Map();
let selectedCountries = new Set(["ALL"]);
let currentWatchlist = [];
const deriveArticleLevel = article => article.threatLevel
  ? article.threatLevel[0].toUpperCase()+article.threatLevel.slice(1) : "Unrated";
const language=a=>(a.language||a.classification?.language||'s/i').toUpperCase();
const priority=level=>({Critical:'Crítica',Elevated:'Alta',Monitoring:'Seguimiento',Low:'Baja',Unknown:'Sin clasificar',Unrated:'Sin clasificar'})[level]||level;
function showImage(article){
  const box=elements.newsDrawerImage;
  box.replaceChildren();box.classList.toggle('d-none',!article.url);
  if(!article.url)return;
  const image=document.createElement('img');image.src=photo(article);image.alt='';
  image.onerror=()=>{image.onerror=null;image.src=illustration(article);};
  box.append(image);
  if(article.artwork){
    const credit=document.createElement('small');
    credit.textContent=article.artwork.credit+' · '+article.artwork.license;
    box.append(credit);
  }
}
function byId(id) {
  return document.getElementById(id);
}

function cacheElements() {
  elements.sourceModeBadge = byId("source-mode-badge");
  elements.wsStatusBadge = byId("ws-status-badge");
  elements.lastUpdateText = byId("last-update-text");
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
  return value || "Sin extracto disponible.";
}

function buildNewsParagraphs(article = {}) {
  if (!demo && article.usagePolicy==='headline-only-link-out') return ['Solo titular. Lee el artículo en la fuente original.'];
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
  showImage(article);
  const metaItems = [language(article),article.notice==='priority' && "Prioridad RSS · reglas de titular", article.synthetic && "SIMULACIÓN", article.sourceName || "Fuente sin identificar", 'Publicación · '+formatDate(article.publishedAt),article.updatedAt&&'Actualización · '+formatDate(article.updatedAt),article.receivedAt&&'Recepción · '+formatDate(article.receivedAt),priority(level), mentions, String(article.provider || "").toUpperCase()].filter(Boolean);

  elements.newsDrawerTitle.textContent = String(article.title || "Sin titular").trim() || "Sin titular";
  elements.newsDrawerMeta.innerHTML = metaItems
    .map((item) => `<span class="news-meta-pill">${escapeHtml(item)}</span>`)
    .join("");
  elements.newsDrawerBody.innerHTML = buildNewsParagraphs(article)
    .map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`)
    .join("");

  historyRequest?.abort();
  if(article.caseId && !demo)void timeline(article.caseId);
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
  return new Date(value).toLocaleString('es-ES',{dateStyle:'short',timeStyle:'short'});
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
  if (mode === "mentions") return "text-bg-secondary";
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
  const spanish={mentions:'Menciones',stored:'Guardado',live:'En directo',simulated:'Simulado',unavailable:'Sin datos','no mentions':'Sin menciones','base unavailable':'Sin mapa',delayed:'Demorado',mixed:'Mixto',stale:'Antiguo'};
  element.textContent=(spanish[mode]||mode)+suffix;
  element.title = quality.reason || "";
}
function renderCountryFilters() {

  const selectedList = activeCountryList().filter((iso2) => currentWatchlist.includes(iso2));
  const allSelected = selectedIncludesAll();
  const summaryLabel = allSelected ? "Todos los países" : `Países · ${selectedList.length}/${currentWatchlist.length}`;
  const selectedChipHtml = allSelected
    ? '<button class="filter-chip active" data-country="ALL" type="button">Todos</button>'
    : selectedList
        .map(
          (iso2) =>
            `<button class="filter-chip active" data-country="${escapeHtml(iso2)}" type="button">${escapeHtml(iso2)}</button>`
        )
        .join("");

  elements.countryFilterBar.innerHTML = `
    <select class="filter-chip" aria-label="Perfil del feed" id="news-profile">
                  <option value="all">Todos</option><option value="geo">Geopolítica</option>
                  <option value="agenda">Agenda</option><option value="macro">Economía</option>
                  <option value="regulation">Regulación</option><option value="crypto">Cripto · BTCUSDT</option>
                </select>
    <details class="country-picker">
      <summary class="country-picker-summary">${escapeHtml(summaryLabel)}</summary>
      <div class="country-picker-menu">
        <label class="country-picker-option">
          <input type="checkbox" data-country-toggle="ALL" ${allSelected ? "checked" : ""} />
          <span>Todos los países</span>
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
      ${selectedChipHtml || '<span class="small text-light-emphasis">Sin países seleccionados</span>'}
    </div>
  `;
  byId("news-profile").value=profile;
  byId("news-profile").onchange=event=>{
    if(profile==='all'){
      originalScroll=elements.newsFeed.scrollTop;
      originalPlace=focusId;
    }
    profile=event.target.value;
    void refreshProfile();
    focusId=profile==='all'?originalPlace:null;
    pageLimit=profile==='all'?Math.max(pageLimit,articles.length):40;
    renderCut();
    elements.newsFeed.scrollTop=profile==='all'?originalScroll:0;
  };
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
function renderNews(news = []) {
  const ordered = [...news].sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
  elements.newsCount.textContent = `${ordered.length} noticias`;
  currentNewsById = new Map(ordered.map((article) => [String(article.id), article]));

  if (!ordered.length) {
    elements.newsFeed.innerHTML = '<div class="p-3 small text-light-emphasis">Sin noticias para esta selección.</div>';
    return;
  }

  elements.newsFeed.innerHTML = ordered
    .slice(0, pageLimit)
    .map((article) => {
      const level = deriveArticleLevel(article);
      const mentions = placeLabel(article);
      const title = String(article.title || "").trim() || "Sin titular";
      const description = article.usagePolicy==='headline-only-link-out' ? '' : resolveNewsExcerpt(article);
      const thumbnail = '<span class="news-art"><img class="news-thumb" src="'+photo(article)+'" data-fallback="'+illustration(article)+'" alt="" loading="lazy">'+(article.artwork?'<small>'+escapeHtml(article.artwork.credit+' · '+article.artwork.license)+'</small>':'')+'</span>';
      const flag = article.synthetic ? '<span class="news-flag">SIMULACIÓN</span>'
        : article.notice==='priority' ? '<span class="news-flag" title="Prioridad alta o crítica por las reglas del titular">ALERTA RSS</span>'
        : article.notice==='new' ? '<span class="news-meta-pill">NUEVA</span>' : "";
      const provider = String(article.provider || "").toUpperCase() || "RSS";

      return `
      <article class="news-item ${newsLevelClass(level)}">
        ${thumbnail}
        <div class="news-content">
          <h3 dir="auto">${escapeHtml(title)}</h3>
          ${description ? '<p class="news-item-excerpt">'+escapeHtml(description)+'</p>' : ''}
          <div class="news-item-footer">
            <div class="news-item-meta">
              <span class="news-meta-pill">${escapeHtml(article.sourceName)}</span>
              <span class="news-meta-pill">${formatDate(article.publishedAt)}</span>
              <span class="news-meta-pill">${escapeHtml(priority(level))}</span>
              <span class="news-meta-pill">${escapeHtml(mentions)}</span>
              <span class="news-meta-pill">${escapeHtml(provider)} · ${escapeHtml(language(article))}</span>
              ${article.editorial?.topics?.length ? '<span class="news-meta-pill">'+escapeHtml([article.editorial.topics[0],article.editorial.stage,article.memberCount+' docs'].join(' · '))+'</span>':''}
              ${flag}
            </div>
            <div class="news-card-actions">
              <button class="btn btn-sm btn-outline-info news-card-cta" type="button" data-action="open-news" data-news-id="${escapeHtml(
        article.id
      )}">Ver detalle</button>
              <a class="btn btn-sm btn-outline-light" href="${escapeHtml(article.url || "#")}" target="_blank" rel="noopener noreferrer">Fuente</a>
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
  elements.wsStatusBadge.textContent = 'WS · '+({connected:'Conectado',reconnecting:'Reconectando',connecting:'Conectando',error:'Error',disconnected:'Sin conexión'}[status]||status);
}

function placeLabel(article) {
  if (article.place?.precision === "exercise-point") return article.place.name;
  if (article.place?.precision === "ambiguous") return "Ubicación ambigua";
  return article.synthetic ? "Sin ubicación" : article.countryMentions?.join(", ") || "Global";
}

let pageLimit = 40;
let articles = [], focusId = null, selectedId = null, drawerId = null;
let sourceMode = "stored";
let connected = false, pending, lastCut, mapAvailable = true;
const anchors = new Map();
const articleButton = id => [...elements.newsFeed.querySelectorAll("[data-news-id]")].find(el=>el.dataset.newsId===id);
const hotspotMap = new HotspotMap("hotspot-map", selectPlace, ok => {
  mapAvailable = ok;
  showQuality();
}, {demo, selectCountry(iso) {
  const clear = selectedCountries.size === 1 && selectedCountries.has(iso);
  selectedCountries = new Set([clear ? "ALL" : iso]);
  focusId = null;
  renderCountryFilters();
  requestFilteredSnapshot();
}});

function showQuality() {
  const mode = demo ? "simulated" : sourceMode;
  setQualityBadge(byId("quality-news-badge"), "Data", {mode});
  const mapMode = demo ? mode : currentWatchlist.length ? "mentions" : "no mentions";
  setQualityBadge(byId("quality-hotspots-badge"), "Data", {mode:mapAvailable ? mapMode : "base unavailable"});
}

function selectPlace(id) {
  const next = id === focusId ? null : id;
  anchors.set(focusId, elements.newsFeed.scrollTop);
  focusId = next;
  renderCut();
  elements.newsFeed.scrollTop = anchors.get(next) ?? 0;
  if (!next) hotspotMap.markers?.get(id)?.getElement().focus({preventScroll:true});
}

let profile='all', cases=[], caseRequest, historyRequest;
let originalScroll=0,originalPlace=null,filteredCases=[],profileRequest;
async function refreshProfile(){
  profileRequest?.abort();
  filteredCases=[];
  if(demo||profile==='all')return;
  const controller=profileRequest=new AbortController();
  try{
    const data=await api.getSituations(controller.signal,profile);
    if(controller.signal.aborted)return;
    filteredCases=situationCards(data.items||[]);
    renderCut();
    if(data.hasMore)elements.newsCount.textContent+=' · muestra parcial';
  }catch{
    if(!controller.signal.aborted)elements.newsCount.textContent+=' · expedientes no disponibles';
  }
}
function combinedFeed(){
  const sample=profile==='all'?cases:[...new Map([...cases,...filteredCases].map(item=>[item.id,item])).values()];
  const linked=new Map(sample.filter(row=>row.sourceChange?.stream==='news').map(row=>[row.sourceChange.sourceId,row]));
  const ids=new Set(articles.map(row=>row.id));
  const result=articles.map(row=>{
    const ref=linked.get(row.id);
    return ref?{...row,editorial:ref.editorial,caseId:ref.id,memberCount:ref.memberCount}:row;
  });
  for(const entry of sample){
    if(entry.sourceChange?.stream==='news' && ids.has(entry.sourceChange.sourceId))continue;
    if(profile==='all' && entry.sourceChange?.stream==='news')continue;
    result.push({...entry,caseId:entry.id,sourceName:entry.source,provider:entry.sourceChange?.stream,
      countryMentions:[],usagePolicy:'headline-only-link-out',topicTags:entry.editorial.topics});
  }
  return result.filter(row=>matchesProfile(row,profile));
}

async function refreshCases(){
  if(demo)return;
  void refreshProfile();
  caseRequest?.abort();
  const controller=caseRequest=new AbortController();
  try{
    const data=await api.getSituations(controller.signal);
    if(controller.signal.aborted)return;
    cases=situationCards(data.items||[]);
    awareness.setCases(cases,data.hasMore?'Muestra parcial':'');
  }catch{
    if(controller.signal.aborted)return;
    cases=[];
    awareness.setCases([],'Expedientes no disponibles');
  }
  renderCut();
}

async function timeline(id){
  const request=historyRequest=new AbortController();
  const panel=document.createElement('section');
  panel.className='small';
  panel.textContent='Consultando versiones…';
  elements.newsDrawerBody.append(panel);
  try{
    const data=await api.getRevisions(id,request.signal);
    if(request.signal.aborted)return;
    panel.replaceChildren();
    const add=(parent,tag,text)=>{
      const element=document.createElement(tag);
      element.textContent=text;
      parent.append(element);
      return element;
    };
    add(panel,'h6','Cronología atribuida');
    const sample=data.items.filter(row=>row.title&&row.publicationStatus!=='withdrawn');
    const coverage=data.assessment?.sample;
    if(coverage){
      add(panel,'p',coverage.visible+' versiones · '+coverage.publications+' documentos · '+
        coverage.identifiedPublishers+' editores identificados · '+coverage.documentedOrigins+
        ' orígenes documentados. Independencia sin acreditar.'+(coverage.partial?' Muestra parcial.':''));
      if(coverage.denials.length)add(panel,'p','Hay versiones que desmienten la afirmación. Su aparición no resuelve el contraste.');
      if(coverage.resolutions.length)add(panel,'p','El expediente incluye una reapertura o reanudación atribuida.');
    }
    if(data.assessment?.trend.direction==='insufficient')
      add(panel,'p','Tendencia sin determinar. Faltan ventanas de cobertura comparable.');
    for(const row of sample){
      const section=document.createElement('details');
      section.open=true;
      panel.append(section);
      const claim=row.editorial;
      add(section,'summary','V'+row.revision+' · '+(claim?.stage||row.modality)+' · '+formatDate(row.changedAt));
      add(section,'p',row.title);
      add(section,'p','Publicación '+formatDate(row.publishedAt)+' · Recepción '+formatDate(row.receivedAt));
      if(claim){
        add(section,'p',[claim.rule,claim.methodVersion,claim.geo,claim.jurisdiction,claim.body,
          claim.btcScope!=='none'?'BTCUSDT · '+claim.btcScope:null].filter(Boolean).join(' · '));
        if(claim.scheduledAt)add(section,'p','Convocatoria '+formatDate(claim.scheduledAt));
        if(claim.value)add(section,'p',[claim.series,claim.period,claim.value,claim.unit].join(' · '));
        if(claim.deltaBp!=null)add(section,'p',claim.deltaBp+' pb'+(claim.rangePct?' · '+claim.rangePct.join('–')+' %':''));
      }
      if(/^https?:\/\//i.test(row.sourceUrl)){
        const link=add(section,'a','Documento original');
        link.href=row.sourceUrl;
        link.target='_blank';
        link.rel='noopener noreferrer';
      }
    }
  }catch{
    if(!request.signal.aborted)panel.textContent='Cronología no disponible.';
  }
}

function renderCut() {
  const {newsFeed, countryFilterBar} = elements;
  const anchor = [...newsFeed.querySelectorAll(".news-item")].find(el =>
    el.getBoundingClientRect().bottom > newsFeed.getBoundingClientRect().top);
  const anchorId = anchor?.querySelector("[data-news-id]")?.dataset.newsId;
  const top = anchor?.getBoundingClientRect().top;
  const previous = document.activeElement?.dataset.newsId;
  const countries = new Set(activeCountryList());
  const source=combinedFeed();
  const scoped = source.filter(row=>intersectsCountries(row.countryMentions, countries)||countries.has(row.editorial?.jurisdiction));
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
  hotspotMap.setMentions(source, countries);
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
  const selection=activeCountryList();
  world.select?.(selection.length===1?selection[0]:null);
  anchors.clear();
  pageLimit = 40;
  elements.newsFeed.scrollTop = 0;
  renderCut();
}

function clearDrawer() {
  elements.newsDrawerTitle.textContent = "";
  elements.newsDrawerImage.replaceChildren();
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

async function refresh(newsRevision) {
  pending?.abort();
  const controller = pending = new AbortController();
  if (!lastCut) elements.refreshNewsStatus.textContent = "Cargando…";
  try {
    const result = await api.getNews(controller.signal);
    if (controller.signal.aborted) return;
    const rows = Array.isArray(result) ? result : result.news;
    if (!Array.isArray(rows) || rows.length>100) throw Error("Invalid cut");
    sourceMode=result.meta?.newsRead?.freshness?.sourceMode || 'stored';
    articles = rows.filter(row=>row.publicationStatus!=='withdrawn').map(row=>({
      ...row, sourceName: String(row.sourceName || row.source || "Fuente sin identificar").replaceAll("&#8211;", "–"),
      url: /^https?:\/\//i.test(row.url) ? row.url : null
    }));
    currentWatchlist = [...new Set(articles.flatMap(row=>row.countryMentions || []))].sort();
    if (!selectedIncludesAll()) {
      selectedCountries = new Set(activeCountryList().filter(iso=>currentWatchlist.includes(iso)));
      if (!selectedCountries.size) selectedCountries.add("ALL");
    }
    awareness.setNews(articles);
    world.refresh?.();
    renderCountryFilters();
    renderCut();
    if(Number.isSafeInteger(newsRevision)&&!document.hidden){
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(controller.signal.aborted||document.hidden||socket.socket?.readyState!==WebSocket.OPEN)return;
        const ids=Array.from(elements.newsFeed.querySelectorAll('[data-news-id]'),el=>el.dataset.newsId).slice(0,100);
        socket.socket.send(JSON.stringify({type:'news:rendered:v1',revision:newsRevision,ids}));
      }));
    }
    showQuality();
    lastCut = new Date();
    elements.lastUpdateText.textContent =  "Actualizado · " + formatDate(lastCut);
    const alerts=articles.filter(row=>row.notice==='priority').length;
    const fresh=articles.filter(row=>row.notice==='new').length;
    elements.refreshNewsStatus.textContent = alerts || fresh ? 'RSS · '+alerts+' alertas · '+fresh+' nuevas' : 'Al día';
    elements.sourceModeBadge.textContent = demo ? "Simulación" : "Fuente · "+({live:'En directo',stored:'Archivo',stale:'Demorada'}[sourceMode]||sourceMode);
  } catch {
    if (controller.signal.aborted) return;
    world.refresh?.();
    elements.refreshNewsStatus.textContent = "Error de actualización";
    setQualityBadge(byId("quality-news-badge"),"Data",{mode:"unavailable"});
    if (!lastCut) elements.newsFeed.innerHTML = renderEmptyStateCard("Noticias no disponibles. Pulsa Actualizar para reintentar.");
  }
}

cacheElements();
initNewsDrawer();
const awareness = mountAwarenessCenter({api,demo});
elements.newsFeed.addEventListener('error',event=>{
  const img=event.target;
  if(img.dataset?.fallback){img.src=img.dataset.fallback;delete img.dataset.fallback;}
},true);
const world=mountIntelligence({demo,awareness,detail(article,tags,notes,buttons=[]){
  historyRequest?.abort();
  drawerId=null;
  elements.newsDrawerTitle.textContent=article.title;
  elements.newsDrawerMeta.textContent=tags.filter(Boolean).join(' · ');
  showImage(article);
  const body=elements.newsDrawerBody;
  body.replaceChildren();
  for(const text of notes){
    const p=document.createElement('p');p.textContent=text;body.append(p);
  }
  for(const [text,fn] of buttons){
    const button=document.createElement('button');button.textContent=text;
    button.className='btn btn-sm btn-outline-info';
    button.onclick=()=>{newsDrawerInstance?.hide();fn();};
    body.append(button);
  }
  const link=elements.newsDrawerLink;
  link.classList.toggle('disabled',!article.url);
  link.setAttribute('aria-disabled',String(!article.url));
  if(article.url)link.href=article.url;else link.removeAttribute('href');
  newsDrawerInstance?.show();
}});
try {
  hotspotMap.init();
} catch {
  mapAvailable = false;
  byId("hotspot-map").innerHTML = renderEmptyStateCard("Mapa no disponible.");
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
elements.refreshNewsBtn.addEventListener("click", refreshAll);
elements.newsDrawer.addEventListener("hidden.bs.offcanvas", () => {
  const id = drawerId;
  historyRequest?.abort();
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
  caseRequest?.abort();
  historyRequest?.abort();
  profileRequest?.abort();
  filteredCases=[];
  cases=[];
  articles=[];
  elements.refreshNewsStatus.textContent='';
  currentWatchlist=[];
  renderCountryFilters();
  awareness.clear();
  world.clear?.();
  lastCut=null;
  clearDrawer();
  renderCut();
}

function refreshAll() {
  void refresh();
  void awareness.refresh();
  void refreshCases();
}
let versions = {};
const socket = new RealtimeSocket({
  onStatusChange: setWsStatus,
  onMessage: ({type,data})=>{
    if (data?.reason==='news-restricted') invalidateNews();
    if (type === "ws:ready:v2" || type === "resync:required:v2") {
      if (connected && !demo) invalidateNews();
      if (connected || type === "resync:required:v2") refreshAll();
      connected = true;
    } else if (type === "state:revision:v2" && !demo) {
      // State updates carry a cumulative manifest, even after coalescing.
      if (["news","meta"].some(key=>versions[key] !== data.resources?.[key])) void refresh(data.resources?.news);
      if (versions.awareness !== data.resources?.awareness) {
        void awareness.refresh();
        world.refresh?.();
        void refreshCases();
      }
    } else return;
    versions = data?.resources || {};
  }
});
refreshAll();
socket.connect();
window.addEventListener("pagehide",()=>{ pending?.abort(); if(!demo)invalidateNews(); socket.close(); });
window.addEventListener("pageshow",event=>{ if (event.persisted) socket.connect(); });
