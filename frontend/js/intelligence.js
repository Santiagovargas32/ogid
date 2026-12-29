import {countryNumbers} from './radarCountries.js';

const by=id=>document.getElementById(id);
const names=new Intl.DisplayNames('es',{type:'region'});
const countries=Object.keys(countryNumbers).sort((a,b)=>names.of(a).localeCompare(names.of(b),'es'));
const categories={security:'Conflicto y seguridad',diplomacy:'Geopolítica y diplomacia',banking:'Banca y deuda',
  economy:'Economía y política monetaria',trade:'Energía, comercio e infraestructura',
  politics:'Política y sociedad',humanitarian:'Crisis humanitaria',agenda:'Regulación y agenda',other:'Otros'};
const episodes={'september-11':'11-S',argentina:'Argentina · 2001–02',uruguay:'Uruguay · 2002',financial:'Crisis de 2008',sovereign:'Deuda europea'};
const kinds={headline:'GDELT · País más mencionado',candidate:'GDELT · Lugar de la acción candidata',
  press:'Prensa histórica · Publicación',official:'Documentos oficiales · Publicación'};
const bands={low:'Bajo',moderate:'Moderado',elevated:'Elevado',critical:'Crítico'};
const num=n=>n==null?'—':n.toLocaleString('es-ES',{maximumFractionDigits:2});
const signed=n=>n>0?'+'+num(n):num(n);
const el=(tag,text,cls)=>{
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
const note=text=>el('div',text,'intel-meta');
function button(text,fn,cls='intel-link'){
  const node=el('button',text,cls);
  node.type='button';node.onclick=fn;
  return node;
}
async function request(path,params,controller){
  const response=await fetch('/api/world/'+path+'?'+new URLSearchParams(params),{signal:controller.signal});
  if(!response.ok)throw Error(String(response.status));
  const result=await response.json();
  if(!result.ok||!result.data?.items)throw Error();
  return result.data;
}
function metric(label,value,extra){
  const box=el('div');
  box.append(el('span',label),el('strong',num(value)),note(extra));
  return box;
}
function chart(rows,daily=false){
  const box=el('div',null,'intel-plot');
  const max=Math.max(1,...rows.map(row=>Math.max(row.total,row.previous||0)));
  const bars=el('div',null,'intel-bars'),caption=note('');
  const key=row=>daily?row.at.slice(0,10):row.at.slice(5,16).replace('T',' ');
  for(const row of rows){
    const text=key(row)+' UTC · '+(row.missing?'Sin observación':num(row.total)+' publicaciones · '+num(row.priority)+' prioritarias'+(row.previous==null?'':' · Antes '+num(row.previous))+(row.complete?'':' · Parcial'));
    const bar=button('',()=>{caption.textContent=text;},row.missing?'gap':row.complete?'measured':'partial');
    bar.setAttribute('aria-label',text);bar.title=text;bar.onfocus=bar.onmouseenter=bar.onclick;
    for(const field of ['total','priority']){
      const fill=el('span');
      fill.style.height=(100*row[field]/max)+'%';
      bar.append(fill);
    }
    if(row.previous!=null){
      const prior=el('i');prior.style.bottom=(100*row.previous/max)+'%';bar.append(prior);
    }
    bars.append(bar);
  }
  const axis=el('div',null,'intel-axis');
  axis.append(el('span',key(rows[0])),el('span',key(rows.at(-1))+' UTC'));
  box.append(bars,axis,caption);
  caption.textContent='Máximo '+num(max)+' · Rayado sin observación · Barras tenues con cobertura parcial';
  return box;
}
function distribution(data){
  const list=el('div',null,'intel-topics');
  for(const [category,n] of Object.entries(data.categories).sort((a,b)=>b[1]-a[1])){
    const bar=el('progress');bar.max=data.summary.total;bar.value=n;
    bar.setAttribute('aria-label',categories[category]);
    list.append(el('span',categories[category]),bar,el('b',num(n)));
  }
  return list;
}
function plots(target,data){
  target.replaceChildren(el('h3','Evolución reciente'),note('Publicaciones por '+(data.coverage.hours>24?'día':'hora')+' · Prioritarias en ámbar'+(data.coverage.comparable?' · Marca blanca del periodo anterior':'')),
    chart(data.series,data.coverage.hours>24),el('h3','Distribución temática'),distribution(data));
}
function score(value,band){
  return el('span',num(value)+(band?' · '+bands[band]:''),'intel-score '+(band||'pending'));
}
function table(data,offset,choose){
  const table=el('table',null,'world-table'),header=table.createTHead().insertRow(),body=table.createTBody();
  for(const label of ['País','Noticias','Δ','Editores','Alertas','Geopol.','Econ.','Conjunto','Cobertura'])header.append(el('th',label));
  data.items.forEach((row,i)=>{
    const tr=body.insertRow(),cell=tr.insertCell();
    const open=button(names.of(row.country),()=>choose(row.country,true));
    open.dataset.country=row.country;
    cell.append(el('span',String(offset+i+1).padStart(2,'0'),'intel-place'),open);
    for(const val of [num(row.total),signed(row.delta),num(row.publishers),num(row.priority)])tr.insertCell().textContent=val;
    for(const k of ['geopolitical','economic','combined'])tr.insertCell().append(score(row[k],row.bands[k]));
    tr.insertCell().textContent=row.comparable<14?row.comparable+'/14 días':row.reason?'Falta evidencia':'Suficiente';
  });
  return table;
}
function silent(data,choose){
  const target=by('intel-signals'),stats=el('section'),words=el('section'),r=data.coverage.reference;
  stats.append(el('h3','Anomalías de actividad'),note('Silenciosas · Última hora UTC cerrada frente a '+r.days+' días anteriores.'));
  if(!r.ready)stats.append(el('p','Referencia insuficiente · '+r.samples+' de 24 horas previas necesarias. Se requiere un 80 % de canales de la misma selección.'));
  else if(!data.anomalies.length)stats.append(el('p','Sin repuntes por encima del umbral.'));
  for(const a of data.anomalies){
    const row=button(names.of(a.country)+' · '+(categories[a.category]||'Total')+' · '+a.value,()=>choose(a.country,true));
    row.append(note('Media '+num(a.mean)+' · Mediana '+num(a.median)+' · Desviación '+num(a.deviation)+' · '+(a.z===null?'Aumento ≥ 2':'Z '+num(a.z))));
    stats.append(row);
  }
  stats.append(note('Umbral Z ≥ 1,2. Si la desviación es cero se exigen dos publicaciones más que la media.'));
  words.append(el('h3',data.coverage.comparable?'Términos en evolución':'Términos frecuentes'),note('Mínimo de tres publicaciones y dos editores identificados. Cada idioma se calcula por separado.'));
  const tags=el('div',null,'intel-terms');
  for(const term of data.terms){
    const tag=el('span');
    const text=el('bdi',term.term);
    tag.append(text,el('small',term.language.toUpperCase()+' · '+term.total+(term.change===null?'':' · Δ '+signed(term.change))));
    tag.title=term.publishers+' editores';tags.append(tag);
  }
  if(!tags.children.length)tags.append(note('Sin coincidencias suficientes.'));
  words.append(tags);target.replaceChildren(stats,words);
}
function overview(data,offset,choose){
  const {summary:s,coverage:c}=data;
  by('intel-state').textContent='Hasta '+new Date(c.to).toLocaleString('es-ES')+' · Índices al '+c.verifiedThrough+' UTC';
  by('intel-summary').replaceChildren(
    metric('Noticias únicas',s.total,num(s.publishers)+' editores identificados'),
    metric('Países mencionados',s.countries,'Una noticia puede citar varios'),
    metric('Prioridad RSS',s.priority,'Alta o crítica'),
    metric('Anomalías',s.anomalies,c.reference.ready?'Última hora cerrada':'Falta referencia horaria'),
    metric('Índices conjuntos',s.scored,c.observedDays+(c.observedDays===1?' día':' días')+' con seguimiento'));
  const brief=by('intel-brief');
  brief.replaceChildren(el('strong','En foco'));
  for(const item of data.brief){
    const name=item.country?names.of(item.country):'';
    const text={lead:name+' lidera con '+item.value+' noticias de '+item.publishers+' editores identificados',
      rise:name+' suma '+item.value+' noticias más',priority:item.value+' alertas prioritarias',
      signal:'Repunte en '+name,verified:item.value+' incidentes respaldados'}[item.kind];
    brief.append(button(text,()=>item.country?choose(item.country,true):by('panel-awareness').scrollIntoView()));
  }
  if(!data.brief.length)brief.append(note('Sin publicaciones con país identificado en el periodo.'));
  by('intel-table').replaceChildren(table(data,offset,choose),
    note((c.comparable?'Δ frente al periodo anterior.':'Δ sin referencia comparable.')+' Selecciona un país para ver su evolución y consultar el archivo.'));
  by('intel-page').textContent=(offset+1)+'–'+(offset+data.items.length)+' de '+data.total;
  by('intel-prev').disabled=!offset;by('intel-next').disabled=!data.nextCursor;
  plots(by('intel-charts'),data);silent(data,choose);
}

function countryNow(data,open){
  const row=data.items[0],grid=el('div',null,'intel-grid'),left=el('section'),right=el('section');
  left.append(el('h3','Actividad e índices verificados'));
  const metrics=el('div',null,'intel-numbers');
  for(const [key,name] of [['total','Noticias'],['priority','Prioritarias'],['geopolitical','Geopolítica'],['economic','Economía'],['combined','Conjunto']]){
    metrics.append(metric(name,row[key],bands[row.bands[key]]||(row[key]===null?'Sin evidencia':key==='total'?row.publishers+' editores':'RSS')));
  }
  left.append(metrics,note(row.date+' UTC · '+row.events+' incidentes respaldados · '+row.comparable+'/28 días comparables · '+num(row.coverage*100)+' % de canales completos'));
  if(row.reason)left.append(el('p',row.comparable<14?'Cobertura insuficiente. Se necesitan 14 días comparables.':'Evidencia insuficiente para calcular ambos índices.'));
  if(data.verified.some(v=>v.events)){
    left.append(el('h3','Incidentes respaldados · 28 días UTC'));
    for(const v of data.verified.filter(v=>v.events))left.append(note(v.date+' · '+v.events+' incidentes · Geopolítica '+num(v.geopolitical)+' · Economía '+num(v.economic)));
  }
  for(const v of data.incidents)left.append(note(v.id+' · '+v.factor+' · Gravedad '+v.gravity+'/5 · '+v.evidence.length+' referencias'));
  left.append(el('h3','Publicaciones recientes'));
  for(const a of data.support)left.append(open(a));
  if(!data.support.length)left.append(note('Sin publicaciones en este intervalo.'));
  plots(right,data);grid.append(left,right);
  const local=el('details',null,'intel-notes');
  local.append(el('summary','Serie local · '+data.daily.length+' días almacenados'));
  for(const day of data.daily)local.append(note(day.date+' · '+day.total+' noticias · '+day.priority+' prioritarias · '+day.covered+'/24 horas con cobertura suficiente'));
  if(!data.daily.length)local.append(note('Aún no hay días cerrados disponibles en el HDD para esta serie.'));
  by('country-now').replaceChildren(grid,local);
}
function historical(data,open){
  const target=by('country-history'),c=data.coverage,period=by('country-period');
  period.replaceChildren(new Option('Último año',''));
  for(const year of c.availableYears)period.add(new Option(year,year));
  for(const [key,label] of Object.entries(episodes))period.add(new Option(label,key));
  period.value=data.episode||data.year||'';
  target.replaceChildren(el('h3','Contexto histórico · '+(episodes[data.episode]||data.year||'Archivo')));
  if(!c.historyEnabled){target.append(note('HDD no disponible. La actividad reciente sigue accesible.'));return;}
  target.append(note(c.databases+' bases · Muestra discontinua. Porcentaje sobre cada tipo de registro y media por día observado. GDELT usa fechas de detección. Los eventos candidatos no puntúan.'));
  if(c.skipped||c.failedMonths.length)target.append(note('Lectura parcial · '+c.skipped+' entradas omitidas · '+c.failedMonths.length+' meses no disponibles.'));
  const grid=el('div',null,'intel-grid');
  for(const [kind,label] of Object.entries(kinds)){
    const rows=data.items.filter(i=>i.groups[kind]);
    if(!rows.length)continue;
    const block=el('section'),list=el('div',null,'intel-history');
    block.append(el('h3',label));
    const max=Math.max(...rows.map(i=>i.groups[kind].share),.001);
    for(const row of rows){
      const g=row.groups[kind],bar=el('progress');
      bar.max=max;bar.value=g.share;bar.setAttribute('aria-label',row.month);
      list.append(el('span',row.month),bar,el('span',num(g.share*100)+' % · '+g.matched+'/'+g.total+' · '+num(g.perDay)+'/día · '+g.days+' d'));
    }
    block.append(list);
    const example=data.examples.find(a=>a.kind===kind);
    if(example)block.append(open(example));
    else block.append(note('Sin coincidencias en los días observados.'));
    grid.append(block);
  }
  if(!grid.children.length)target.append(note('Sin muestra para el intervalo seleccionado.'));
  target.append(grid);
}

export function mountIntelligence({demo,awareness,detail}){
  if(demo){
    for(const id of ['intelligence','analysis-shortcut','rss-filters'])by(id).hidden=true;
    return {};
  }
  for(const code of countries)by('rss-country').add(new Option(names.of(code),code));
  for(const [code,label] of Object.entries(categories))by('rss-category').add(new Option(label,code));
  let selected,pending,historic,current,timer,more;
  let page=1,dirty=false;
  const period=by('country-period');
  const scope=()=>({hours:by('intel-window').value,baseline:by('intel-baseline').value});
  function story(a){
    const title=a.headline||'Evento candidato · CAMEO '+a.eventCode;
    const label=a.kind?kinds[a.kind]:categories[a.category];
    const tags=[a.date||new Date(a.publishedAt).toLocaleString('es-ES'),a.source,a.language?.toUpperCase()];
    const row=button(title,()=>detail({...a,title},tags,[label,a.kind?
      (['candidate','headline'].includes(a.kind)?'Fecha de detección. El registro no verifica el suceso.':'Fecha de publicación. Contexto editorial.'):
      'Versión '+a.revision+' · '+(a.evidence==='reviewed'?'Evidencia revisada':'Atribuida a la fuente')]),'intel-story');
    row.dir='auto';row.append(note(tags.filter(Boolean).join(' · ')));
    return row;
  }
  async function history(){
    historic?.abort();
    if(!selected)return;
    const controller=historic=new AbortController(),target=by('country-history');
    const filter=period.value,params={country:selected};
    if(filter)params[Object.hasOwn(episodes,filter)?'episode':'year']=filter;
    const link=by('country-archive');
    if(link){
      const archive={country:selected};
      if(params.year){archive.from=filter+'-01-01';archive.to=filter+'-12-31';}
      if(params.episode)archive.episode=filter;
      link.href='/admin#world-radar?'+new URLSearchParams(archive);
    }
    target.replaceChildren(note('Consultando las muestras del HDD…'));
    try{
      const data=await request('comparison',params,controller);
      if(!controller.signal.aborted)historical(data,story);
    }catch{if(!controller.signal.aborted)target.replaceChildren(note('Archivo no disponible. Puedes reintentar cambiando el periodo.'));}
  }
  async function country(){
    current?.abort();
    if(!selected)return;
    const controller=current=new AbortController();
    try{
      const data=await request('summary',{...scope(),country:selected,days:by('country-days').value},controller);
      if(!controller.signal.aborted)countryNow(data,story);
    }catch{if(!controller.signal.aborted)by('country-now').replaceChildren(note('Actividad no disponible. Pulsa Actualizar.'));}
  }
  function choose(code,scroll=false){
    if(selected===code&&!scroll)return;
    selected=code;
    const panel=by('intel-country');
    panel.hidden=!code;
    current?.abort();historic?.abort();
    by('country-history').replaceChildren();by('country-now').replaceChildren();
    if(!code)return;
    by('country-title').textContent=names.of(code)+' · Análisis por país';
    by('country-now').append(note('Cargando actividad…'));
    period.value='';
    const render=country();
    void history();
    if(scroll)void render.then(()=>{if(selected===code)panel.scrollIntoView({block:'start'});});
  }
  async function inbox(data,controller){
    if(scope().hours==='24'&&!data.alertsPartial){awareness.setClassified(data.alerts);return;}
    const rows=[];
    let cursor;
    do{
      const page=await request('alerts',{limit:60,...(cursor?{cursor}:{})},controller);
      rows.push(...page.items);cursor=page.nextCursor;
    }while(cursor&&rows.length<480&&!controller.signal.aborted);
    if(!controller.signal.aborted)awareness.setClassified(cursor?null:rows);
  }
  async function load(nextPage=page,updateCountry=true){
    clearTimeout(timer);
    pending?.abort();
    dirty=false;
    const controller=pending=new AbortController();
    by('intel-prev').disabled=by('intel-next').disabled=true;
    by('intel-state').textContent='Actualizando el panorama…';
    try{
      const data=await request('summary',{...scope(),limit:10,sort:by('intel-sort').value,page:nextPage},controller);
      if(controller.signal.aborted)return;
      more=data.nextCursor;
      page=nextPage;
      overview(data,(page-1)*10,choose);
      if(updateCountry)void country();
      await inbox(data,controller).catch(()=>{if(!controller.signal.aborted)awareness.setClassified(null);});
    }catch{
      if(controller.signal.aborted)return;
      by('intel-state').textContent='Datos sin actualizar. Pulsa Actualizar para reintentar.';
      awareness.setClassified(null);
      by('intel-prev').disabled=page===1;by('intel-next').disabled=!more;
    }finally{
      if(pending===controller){
        pending=null;
        if(dirty)refresh();
      }
    }
  }
  by('country-close').onclick=()=>choose(null);
  by('country-days').onchange=country;period.onchange=history;
  by('intel-prev').onclick=()=>{if(page>1)void load(page-1,false);};
  by('intel-next').onclick=()=>{if(more)void load(page+1,false);};
  for(const id of ['intel-window','intel-baseline','intel-sort'])by(id).onchange=()=>load(1);
  by('intel-update').onclick=()=>{void load();void history();};
  function refresh(){
    clearTimeout(timer);
    if(pending){dirty=true;return;}
    if(!document.hidden)timer=setTimeout(()=>void load(),400);
  }
  document.addEventListener('visibilitychange',refresh);
  return {refresh,select:choose,clear(){
    clearTimeout(timer);pending?.abort();current?.abort();historic?.abort();
    pending=null;dirty=false;
    choose(null);more=null;page=1;
    for(const id of ['summary','brief','table','page','charts','signals'])by('intel-'+id).replaceChildren();
    by('intel-state').textContent='Esperando datos actualizados…';
    by('intel-prev').disabled=by('intel-next').disabled=true;
  }};
}
