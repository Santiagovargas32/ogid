import {countryNumbers} from './radarCountries.js';

const names=new Intl.DisplayNames('es',{type:'region'});
const languages=new Intl.DisplayNames('es',{type:'language'});
const format=n=>new Intl.NumberFormat('es-ES').format(n);
const byId=id=>document.getElementById(id);
const stamp=value=>value?new Date(value).toLocaleString('es-ES',{dateStyle:'medium',timeStyle:'short'}):'Sin fecha';
const episodes={'september-11':'11-S',argentina:'Crisis argentina',uruguay:'Crisis uruguaya',financial:'Crisis financiera',sovereign:'Deuda europea'};
const kinds={press:'Prensa histórica',official:'Documento oficial',candidate:'Evento candidato',headline:'Titular',article:'Noticia'};
const topics={geo:'Geopolítica',economy:'Economía',other:'Otros'};
const factors={conflict:'Conflicto',politics:'Política',unrest:'Disturbios',sanctions:'Sanciones',infrastructure:'Infraestructura',humanitarian:'Crisis humanitaria',debt:'Deuda',banks:'Banca',prices:'Precios',employment:'Empleo',trade:'Comercio',energy:'Energía'};
const levels={critical:'Crítica',elevated:'Alta',monitoring:'Seguimiento',low:'Baja',unknown:'Sin clasificar'};
const make=(tag,text,cls)=>{
  const el=document.createElement(tag);
  if(text!=null)el.textContent=text;
  if(cls)el.className=cls;
  return el;
};
export function illustration(a){
  const tags=a.topicTags||[];
  const topic=a.topic==='economy'||tags.some(t=>['macro','energy','trade','economics','banking'].includes(t))?'economy':
    tags.includes('government')?'politics':tags.includes('conflict')||a.kind==='candidate'?'conflict':'geo';
  return '/assets/world-'+topic+'.svg';
}
export function photo(a){
  return a.artwork&&/^article-[a-f0-9]{32}$/.test(a.id)?'/api/world/photo/'+a.id:illustration(a);
}
export function mountWorld({demo,detail}){
  const root=byId('world-radar');
  if(demo){root.hidden=true;return {};}
  const form=root.querySelector('form'),fields=form.elements;
  const status=byId('world-status'),results=byId('world-results'),months=root.querySelector('.world-months');
  const next=byId('world-next'),prev=byId('world-prev'),nav=next.parentNode;
  const controls=[...root.querySelectorAll('[data-view]')];
  let view='archive',pending,stack=[],cursor=null,more,visible=false,selection={};
  for(const code of Object.keys(countryNumbers).sort((a,b)=>names.of(a).localeCompare(names.of(b),'es'))){
    fields.country.add(new Option(names.of(code)+' · '+code,code));
  }
  for(const code of ['es','en','fr','pt','it','de','ar','zh','ja','tr','ru','uk'])fields.language.add(new Option(languages.of(code),code));
  const open=(row)=>{
    const candidate=row.kind==='candidate';
    const title=row.title||'Evento candidato · CAMEO '+row.eventCode;
    const notes=[
      row.countries.map(c=>names.of(c)).join(' · ')||(row.locationBasis==='regional'?'Zona del euro':'Sin país identificado'),
      row.episode?episodes[row.episode]+' · '+kinds[row.kind]+'. El contexto geográfico es editorial y no puntúa en los índices.':
      row.origin?'GDELT · '+(candidate?'Ubicación de la acción codificada. No se ha verificado el suceso.':'País más mencionado. No acredita el lugar del suceso.'):'RSS · '+(levels[row.level]||levels.unknown)+' · V'+row.revision,
      row.detectedAt?'Detección · '+(row.detectedAt.length===10?row.detectedAt:stamp(row.detectedAt)):null,
      'Publicación · '+(row.publishedDate||stamp(row.publishedAt)),
      row.updatedAt?'Actualización del editor · '+stamp(row.updatedAt):null,
      'Recepción en OGID · '+stamp(row.receivedAt),
      row.observedAt?'Versión observada · '+stamp(row.observedAt):null,
      row.excerpt||null
    ].filter(Boolean);
    detail({...row,title},[row.source,topics[row.topic],row.language?.toUpperCase()||'Idioma sin identificar'],notes);
  };
  function publication(row){
    const button=make('button',null,'world-story');
    button.type='button';
    const image=make('img');
    image.loading='lazy';image.alt='';image.src=photo(row);
    image.onerror=()=>{image.onerror=null;image.src=illustration(row);};
    const copy=make('span');
    const label=row.kind==='article'?'RSS':episodes[row.episode]||'GDELT';
    const source=[row.date,label,kinds[row.kind],topics[row.topic],row.countries.join(' · '),row.language?.toUpperCase(),row.source].filter(Boolean);
    copy.append(make('small',source.join('  ·  ')));
    const heading=make('strong',row.title||'CAMEO '+row.eventCode+' · '+names.of(row.countries[0])+' · '+row.source);
    heading.dir='auto';copy.append(heading);
    if(row.artwork)copy.append(make('small',row.artwork.credit+' · '+row.artwork.license));
    button.append(image,copy,make('span','›','world-arrow'));
    button.onclick=()=>open(row);
    return button;
  }
  function showCountry(row,data){
    const notes=[data.explanation,'Ventanas comparables · '+row.comparable+' de 28. Canales con lecturas en los cuatro tramos del día · '+Math.floor(row.coverage*100)+' %.'];
    for(const [key,value] of Object.entries(row.factors))notes.push(factors[key]+' · '+format(value.contribution)+' de '+value.weight+' puntos · '+value.events+' eventos');
    if(!row.events)notes.push('Sin incidentes revisados con respaldo suficiente para este día.');
    const buttons=[['Consultar noticias',()=>{fields.country.value=row.country;fields.region.value='';switchTo('archive');}],
      ['Ver 28 días',()=>{fields.country.value=row.country;switchTo('history');}]];
    detail({title:names.of(row.country)+' · '+row.date},['Geopolítica '+(row.geopolitical??'—'),'Economía '+(row.economic??'—'),'Conjunto '+(row.combined??'—')],notes,buttons);
  }
  function table(data){
    const history=view==='history';
    const table=make('table',null,'world-table');
    const header=table.createTHead().insertRow();
    for(const text of [history?'Día UTC':'País','Geopolítica','Economía','Conjunto',history?'Eventos':'Menciones 24 h','Cobertura'])header.append(make('th',text));
    const body=table.createTBody();
    for(const row of data.items){
      const tr=body.insertRow(),button=make('button',history?row.date:(row.rank?'#'+row.rank+'  ':'')+names.of(row.country));
      button.onclick=()=>showCountry(row,data);
      tr.insertCell().append(button);
      for(const field of ['geopolitical','economic','combined',history?'events':'mentions24h']){
        tr.insertCell().textContent=row[field]===null?'—':format(row[field]);
      }
      tr.insertCell().textContent=row.reason?'Insuficiente · '+row.comparable+'/14':'Suficiente';
    }
    return table;
  }
  function showMonths(info){
    months.replaceChildren();
    const previous=fields.year.value;
    fields.year.replaceChildren(new Option('Todos los años',''));
    for(const year of info.availableYears||[])fields.year.add(new Option(year,year));
    fields.year.value=previous;
    const order=info.months.slice().sort((a,b)=>b.month.slice(0,4).localeCompare(a.month.slice(0,4))||a.month.localeCompare(b.month));
    for(const row of order){
      const button=make('button');
      const month=new Date(row.month+'-01T12:00Z');
      button.append(make('small',month.toLocaleDateString('es-ES',{month:'short',year:'numeric',timeZone:'UTC'})),make('strong',format(row.records)));
      button.title=row.month+' · '+row.days+' días · '+row.headlines+' titulares · '+(row.records-row.headlines)+' candidatos';
      button.onclick=()=>{
        fields.year.value=row.month.slice(0,4);
        fields.from.value=row.month+'-01';
        fields.to.value=new Date(Date.UTC(month.getUTCFullYear(),month.getUTCMonth()+1,0)).toISOString().slice(0,10);
        refresh();
      };
      months.append(button);
    }
  }
  async function load(){
    pending?.abort();
    const controller=pending=new AbortController();
    const query=new URLSearchParams({...selection,limit:view==='history'?28:20});
    if(cursor)query.set('cursor',cursor);
    nav.hidden=true;status.textContent='Consultando el observatorio…';
    results.replaceChildren();months.replaceChildren();
    try{
      const response=await fetch('/api/world/'+view+'?'+query,{signal:controller.signal});
      if(response.status===410&&cursor){stack=[];cursor=null;return load();}
      if(!response.ok)throw Error();
      const {data}=await response.json();
      if(controller.signal.aborted)return;
      if(view==='archive'){
        const {coverage:c}=data;
        showMonths(c);
        const label=!c.historyEnabled?'HDD no disponible. Solo datos activos.':
          c.databases+' bases del HDD · '+format(c.records)+' registros · '+c.months.reduce((sum,m)=>sum+m.days,0)+' días con datos (UTC). Totales mensuales sin filtrar.'+
          (c.skipped?' '+c.skipped+' entradas no compatibles.':'')+(c.missing.length?' Cobertura discontinua.':'');
        status.textContent=(data.total==null?format(data.items.length)+' en la página':format(data.total)+' resultados')+' · '+label+' La fecha de GDELT es la de detección. Los candidatos no puntúan.'+(c.truncated?' Lectura parcial por límite de volumen.':'');
        results.append(...data.items.map(publication));
      }else{
        status.textContent=(view==='history'?names.of(selection.country)+' · ':'')+data.asOf+' · '+data.explanation+' El guion indica cobertura o evidencia insuficiente.';
        results.append(table(data));
      }
      if(!data.items.length)results.append(make('p','Sin resultados para estos filtros. Prueba otro intervalo o limpia la selección.'));
      more=data.nextCursor;
      byId('world-page').textContent='Página '+(stack.length+1);
      nav.hidden=!more&&!stack.length;
      next.disabled=!more;prev.disabled=!stack.length;
      results.scrollTop=0;
    }catch{
      if(!controller.signal.aborted)status.textContent='No se pudo completar la consulta. Revisa las fechas o vuelve a consultar.';
    }
  }
  function refresh(){
    visible=true;cursor=null;stack=[];
    selection={};
    for(const [k,v] of new FormData(form))if(k!=='year'&&v&&!fields[k].closest('label').hidden)selection[k]=v;
    if(view==='history'&&!selection.country)selection.country=fields.country.value='ES';
    return load();
  }
  function switchTo(value){
    view=value;
    controls.forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.view===view)));
    for(const node of form.querySelectorAll('[data-scope]'))node.hidden=node.dataset.scope==='region'?view==='history':view!=='archive';
    refresh();
  }
  form.onsubmit=e=>{e.preventDefault();refresh();};
  fields.year.onchange=()=>{
    const year=fields.year.value;
    fields.from.value=year?year+'-01-01':'';
    fields.to.value=year?year+'-12-31':'';
    if(fields.episode.value)fields.kind.value='';
    fields.episode.value='';
    refresh();
  };
  fields.from.onchange=fields.to.onchange=()=>{fields.year.value='';};
  fields.episode.onchange=()=>{
    if(fields.episode.value){
      for(const field of ['from','to','year','q','source','topic','country','region','language'])fields[field].value='';
      fields.kind.value='';
    }
    refresh();
  };
  fields.kind.onchange=()=>{if(!['','official','press'].includes(fields.kind.value))fields.episode.value='';};
  form.onreset=()=>queueMicrotask(()=>{fields.topic.value='';refresh();});
  next.onclick=()=>{stack.push(cursor);cursor=more;load();};
  prev.onclick=()=>{cursor=stack.pop();load();};
  controls.forEach(button=>button.onclick=()=>switchTo(button.dataset.view));
  function deepLink(){
    if(!location.hash.startsWith('#world-radar'))return;
    const search=new URLSearchParams(location.hash.split('?')[1]);
    for(const field of ['country','episode','from','to','topic','kind'])fields[field].value=search.get(field)||'';
    byId('observatory').open=true;
    switchTo('archive');
    root.scrollIntoView({block:'start'});
  }
  window.addEventListener('hashchange',deepLink);
  deepLink();
  const observer=new IntersectionObserver(entries=>{
    if(entries.some(entry=>entry.isIntersecting)&&!visible)refresh();
  });
  observer.observe(root);
  return {
    select(code){fields.country.value=code||'';fields.region.value='';if(visible)refresh();},
    clear(){pending?.abort();results.replaceChildren();months.replaceChildren();nav.hidden=true;
      status.textContent='Cobertura actualizada. Pulsa Consultar para recargar.';visible=false;}
  };
}

export function mountAdminWorld(demo){
  const review=byId('review-inbox'),dialog=byId('world-detail'),body=dialog.querySelector('div');
  if(demo){byId('observatory').hidden=review.hidden=true;return {};}
  const world=mountWorld({demo,detail(article,tags,notes,buttons=[]){
    body.replaceChildren(make('h2',article.title),make('strong',tags.join(' · ')),...notes.map(n=>make('p',n)));
    if(article.url){
      const link=make('a','Ver fuente','btn btn-sm btn-outline-info');
      link.href=article.url;link.target='_blank';link.rel='noopener noreferrer';
      body.append(link);
    }
    for(const [text,fn] of buttons){
      const button=make('button',text,'btn btn-sm btn-outline-info me-2');
      button.onclick=()=>{dialog.close();fn();};body.append(button);
    }
    dialog.showModal();
  }});
  const list=byId('queue-results'),status=byId('queue-status'),next=byId('queue-next');
  let pending,cursor;
  function candidate(row){
    const block=make('details'),label=make('summary',row.headline);
    const reasons=[row.correction?'Revisión pendiente':null,row.contradiction?'Posible contradicción':null,
      row.priority?'Prioritaria':null,row.authority?'Comprobar autoridad':null,
      row.independent?'Contrastar independencia':'Falta acreditar orígenes independientes'];
    label.append(make('small',reasons.filter(Boolean).join(' · ')+' · '+row.publishers+' editores · '+row.origins+' orígenes'));
    block.append(label,make('p',row.id+' · v'+row.revision+' · '+(row.group||row.context||'Sin agrupación')));
    for(const v of row.sources){
      const ref=make('p',[v.publisher||'Editor pendiente',stamp(v.publishedAt),v.sourceId+' · v'+v.sourceRevision,
        v.origin||'Origen pendiente',v.modality].join(' · '));
      if(v.url){
        const link=make('a',' Ver fuente');link.href=v.url;link.target='_blank';link.rel='noopener noreferrer';
        ref.append(link);
      }
      block.append(ref);
    }
    if(row.partial)block.append(make('p','Se muestran las diez referencias más recientes.'));
    return block;
  }
  async function load(after){
    pending?.abort();
    const request=pending=new AbortController();
    next.disabled=true;status.textContent='Consultando candidatos…';
    try{
      const response=await fetch('/api/admin/review-queue?limit=10'+(after?'&cursor='+after:''),{signal:request.signal});
      if(response.status===410&&after)return load();
      if(!response.ok)throw Error();
      const {data}=await response.json();
      if(request.signal.aborted)return;
      const opened=new Set([...list.querySelectorAll('details[open]')].map(e=>e.dataset.id));
      list.replaceChildren(...data.items.map(row=>{
        const el=candidate(row);el.dataset.id=row.id;el.open=opened.has(row.id);return el;
      }));
      status.textContent=data.total+' candidatos en revisión'+(data.partial?' · Últimos 1.000 expedientes':'')+' · Sin puntuación automática';
      cursor=data.nextCursor;next.disabled=!cursor;
    }catch{if(!request.signal.aborted){list.replaceChildren();status.textContent='Cola temporalmente no disponible.';}}
    finally{if(request===pending)pending=null;}
  }
  review.ontoggle=()=>{if(review.open)load();else pending?.abort();};
  byId('queue-reload').onclick=()=>load();
  next.onclick=()=>load(cursor);
  return {clear(){
    world.clear();pending?.abort();dialog.close();body.replaceChildren();list.replaceChildren();
    status.textContent='';cursor=null;next.disabled=true;
  },refresh(){if(review.open&&!pending&&!list.querySelector('[open]'))load();}};
}
