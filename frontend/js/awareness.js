import {matchesProfile} from './editorialProfiles.js';
export {matchesProfile};

// The inbox tracks publications and their material revisions, independently
// of the map filter. Reading an alert is private to this browser.
const READ_KEY = "ogid.awareness.radar.read.v1";
const DAY = 86400000;
const byId = id => document.getElementById("awareness-" + id);
const stamp = date => new Date(date).toLocaleString("es-ES", {dateStyle:"short", timeStyle:"short"});
function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

export function rssAlerts(articles, now = Date.now()) {
  return articles.filter(row=>{
    const published = Date.parse(row.publishedAt);
    return row.provider === "rss" && !row.synthetic && row.dataMode === "observed" &&
      (!row.classification?.modality || row.classification.modality === "reported") &&
      row.publicationStatus !== "withdrawn" && row.publishedAtQuality === "source" &&
      published <= now && now - published <= DAY && ["critical","elevated"].includes(row.threatLevel);
  }).map(row=>({
    articleId:row.id,countries:row.countryMentions,level:row.threatLevel,evidence:row.evidence||'attributed',category:row.category,
    language:row.language,topicTags:row.topicTags,key: "rss/" + row.id + "/" + row.contentRevision, title:row.title, url:row.url,
    source:row.sourceName, publishedAt:row.publishedAt, notify:row.notice === "priority",
    label:row.threatLevel === "critical" ? "Crítica" : "Alta"
  }));
}

export function visibleRss(rss,cases,profile) {
  const linked=new Set(cases.filter(row=>row.recent && matchesProfile(row,profile) &&
    row.sourceChange?.stream==='news').map(row=>row.sourceChange.sourceId));
  return rss.filter(item=>!linked.has(item.articleId) && matchesProfile(item,profile));
}

export function situationCards(items,now=Date.now()) {
  return items.filter(row=>row.kind==='situation' && row.editorial && row.title &&
    row.publicationStatus!=='withdrawn' && row.verification!=='needs-review').map(row=>{
    const claim=row.editorial, age=now-Date.parse(row.publishedAt);
    const transition=row.notice?.transition||row.editorialChange;
    const material=['first','correction','resolved','update','agenda'].includes(transition);
    const available=Date.parse(row.notice?.availableAt||row.availableAt);
    const expiry=Date.parse(row.notice?.expiresAt||'');
    const recent=age>=0 && available<=now && (Number.isFinite(expiry)?now<expiry:age<=DAY) && !row.historical && material;
    return {
      id:row.id,sourceChange:row.sourceChange,key:'case/'+(row.notice?.changeId||row.id+'/'+row.revision),
      title:row.title,source:row.officialSourceId||row.publisherId||'Origen sin resolver',
      url:row.sourceUrl,publishedAt:row.publishedAt,label:claim.stage,editorial:claim,
      memberCount:row.memberCount,change:transition,
      recent,severity:row.severity,notify:recent && row.editorialChange!=='none' && age<=1800000 && now-available<=1800000
    };
  });
}

export function interrupts(item){
  return item.notify&&(!item.key.startsWith('case/')||item.change==='correction'||['critical','elevated'].includes(item.severity));
}

function officialAlerts(data, now = Date.now()) {
  if (data.mode !== "visible") return [];
  return data.recent.filter(row=>row.kind === "official_security_release" &&
    row.source?.official && Date.parse(row.publishedAt) <= now && now - Date.parse(row.publishedAt) <= 7*DAY
  ).map(row=>({
    key:"official/" + row.eventId + "/" + row.revision, title:row.title, url:row.canonicalUrl,
    source:row.source.name, publishedAt:row.publishedAt, label:"Comunicado oficial",
    notify:!row.provenance?.stale && now - Date.parse(row.publishedAt) <= 1800000
  }));
}

function readKeys() {
  try {
    const saved = JSON.parse(localStorage.getItem(READ_KEY));
    if (Array.isArray(saved)) return new Set(saved.slice(-500));
  } catch { /* local storage can be disabled */ }
  return new Set();
}

const reasons = {
  observing:"En observación", blocked:"Bloqueado", "coverage-gap":"Faltan consultas",
  quality:"Calidad insuficiente", "invalid-release":"Validación pendiente", reviewed:"Admitido"
};
function reviewLine(item) {
  const results = item.attempts ? item.successes + "/" + item.attempts + " consultas correctas" : "Sin consultas";
  const until = item.reason === "observing" && item.eligibleAt ? " · Evaluación desde " + stamp(item.eligibleAt) : "";
  return node("div","awareness-event-source",
    [item.name, reasons[item.reason] || "Pendiente", results].join(" · ") + until);
}

export function mountAwarenessCenter({api,demo}) {
  const read = demo ? new Set() : readKeys();
  const region = byId("toast-region");
  const markAll = byId("mark-all-read");
  const seen = new Set();
  let rss = [], official = [], review = [], pending, cases=[], casesLoaded=false, coverage='', filter='all';
  let complete=false,fallback=[];
  const controls=['country','category','level','evidence'].map(k=>document.getElementById('rss-'+k));
  for(const control of controls)control.onchange=()=>render();
  document.getElementById('rss-reset').onclick=()=>{for(const control of controls)control.value='';render();};
  const selector=byId('profile');
  if(selector)selector.onchange=()=>{filter=selector.value;render();};
  let mode = demo ? "demo" : "loading", newsLoaded = false, officialLoaded = false;

  function mark(items) {
    for (const item of items) read.add(item.key);
    while (read.size > 500) read.delete(read.values().next().value);
    try { if (!demo) localStorage.setItem(READ_KEY, JSON.stringify([...read])); } catch {}
    for (const toast of [...region.children]) if (read.has(toast.dataset.alert)) toast.remove();
    render();
  }

  function toast(item) {
    const alert = node("div","awareness-toast awareness-toast-high");
    alert.dataset.alert = item.key;
    const copy = node("div","awareness-toast-copy");
    copy.append(node("span","awareness-toast-kicker",item.label + " · " + item.source),node("strong","",item.title));
    const close = node("button","", "×");
    close.type = "button";
    close.setAttribute("aria-label","Cerrar aviso");
    close.onclick = () => alert.remove();
    alert.append(copy,close);
    region.prepend(alert);
    while (region.children.length > 3) region.lastChild.remove();
    setTimeout(()=>alert.remove(),12000);
  }

  function announce(items, loaded) {
    for (const item of [...items].reverse()) {
      const source=item.articleId||(item.sourceChange?.stream==='news'&&item.sourceChange.sourceId);
      const identity=source&&(!item.change||item.change==='first')?'publication/'+source:item.key;
      if (loaded && interrupts(item) && !seen.has(identity) && !seen.has(item.key) && !read.has(item.key)) toast(item);
      seen.add(identity);
      seen.add(item.key);
    }
    while (seen.size > 1000) seen.delete(seen.values().next().value);
  }

  function card(item) {
    const isRead = read.has(item.key);
    const el = node("article","awareness-event-card" + (isRead ? " is-read" : ""));
    const heading = node("div","awareness-event-heading");
    heading.append(node("h4","",item.title),node("span","awareness-badge " +
      (item.key.startsWith("rss/") ? "awareness-importance-high" : "awareness-badge-official"),item.label));
    const actions = node("div","awareness-event-actions");
    if (/^https?:\/\//i.test(item.url)) {
      const link = node("a","awareness-source-link","Ver fuente");
      link.href = item.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      actions.append(link);
    }
    if (isRead) actions.append(node("span","awareness-read-state","Leído"));
    else {
      const button = node("button","btn btn-sm btn-outline-light","Marcar leído");
      button.type = "button";
      button.onclick = () => mark([item]);
      actions.append(button);
    }
    el.append(heading,node("div","awareness-event-source",[item.source,item.language?.toUpperCase(),stamp(item.publishedAt),item.evidence?(item.evidence==='reviewed'?'Revisada':'Atribuida'):null].filter(Boolean).join(" · ")),actions);
    return el;
  }

  function render() {
    const news=visibleRss(rss,cases,'all');
    const officialItems=[...cases.filter(row=>row.recent),...official];
    const unread = [...news,...officialItems].filter(item=>!read.has(item.key)).length;
    byId("unread-badge").textContent = String(unread);
    byId("unread-badge").classList.toggle("d-none",!unread);
    byId("inbox-badge").textContent = unread + " sin leer";
    markAll.disabled = !unread;
    byId("meta").textContent = demo ? "Demostración local · Avisos desactivados" :
      "Todos los países · La prioridad indica relevancia del titular. El suceso puede estar sin confirmar.";
    if(coverage)byId('meta').textContent+=' '+coverage+'.';
    const filtered=officialItems.filter(item=>matchesProfile(item,filter));
    const [country,category,level,evidence]=controls.map(el=>el.value);
    const matches=item=>(!country||item.countries?.includes(country))&&(!category||category===item.category)&&
      (!level||level===item.level)&&(!evidence||evidence===item.evidence);
    const matching=visibleRss(rss,cases,filter).filter(matches);
    if(!complete&&newsLoaded)byId('meta').textContent+=' RSS limitado al feed visible.';
    else if(complete)byId('meta').textContent+=' RSS · '+matching.length+' visibles de '+rss.length+' prioritarias en la base.';
    const empty = text => node("div","awareness-empty-state",text);
    const rssState = demo ? "Sin alertas reales en la demo." : !newsLoaded ? "Esperando noticias…" :
      rss.some(item=>matches(item)&&matchesProfile(item,filter)) ? "Los titulares prioritarios están en Comunicados y expedientes." :
      controls.some(el=>el.value)||filter!=='all' ? "Sin alertas RSS con estos filtros en las últimas 24 h." :
      "Sin titulares de prioridad alta o crítica en las últimas 24 h.";
    byId("rss-list").replaceChildren(...(matching.length ? matching.map(card) : [empty(rssState)]));
    const message = {
      loading:"Consultando canales…", error:"Canales no disponibles. Pulsa Update para reintentar.",
      shadow:"Publicación tras 7 días, un 95 % de consultas correctas y revisión de calidad.",
      visible:"Sin comunicados recientes de los canales admitidos."
    }[mode] || "Canales desactivados.";
    byId("official-list").replaceChildren(...review.map(reviewLine),...(filtered.length ? filtered.map(card) : [empty(filter==='all'?message:'Sin expedientes de este perfil en la muestra.')]));
  }

  byId("inbox-button").onclick = () => document.getElementById("panel-awareness").scrollIntoView({block:"start"});
  markAll.onclick = () => mark([...rss,...official,...cases.filter(row=>row.recent)]);
  render();
  return {
    setCases(rows,note) {
      coverage=note;
      cases=rows;
      announce(cases.filter(row=>row.recent),casesLoaded);
      casesLoaded=true;
      render();
    },
    setNews(articles) {
      if (demo) return;
      fallback=rssAlerts(articles);
      if(!complete)rss=fallback;
      announce(visibleRss(fallback,cases,'all'),newsLoaded);
      newsLoaded = true;
      render();
    },
    setClassified(rows){
      if(demo)return;
      complete=!!rows;
      rss=rows?rssAlerts(rows.map(a=>({...a,title:a.headline,sourceName:a.source,countryMentions:a.countries,
        threatLevel:a.level,classification:{modality:a.modality},publishedAtQuality:'source',dataMode:'observed'}))):fallback;
      newsLoaded = true;
      render();
    },
    async refresh() {
      if (demo) return;
      pending?.abort();
      const request = pending = new AbortController();
      try {
        const data = await api.getAwarenessSnapshot(request.signal);
        if (request.signal.aborted) return;
        mode = data.mode;
        review = data.review || [];
        official = officialAlerts(data);
        announce(official,officialLoaded);
        officialLoaded = true;
      } catch {
        if (request.signal.aborted) return;
        mode = "error";
        review = [];
        official = [];
      }
      render();
    },
    clear() {
      pending?.abort();
      region.replaceChildren();
      cases=[];casesLoaded=false;coverage="";
      rss = [];fallback=[];complete=false;
      official = [];
      review = [];
      mode = "loading";
      newsLoaded = officialLoaded = false;
      render();
    }
  };
}
