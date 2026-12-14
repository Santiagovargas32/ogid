import {api,request} from './api.js';
import {resourceCards} from './resourceView.js';

const admin=location.pathname==='/admin';
document.querySelector('a[href="'+location.pathname+'"]').setAttribute('aria-current','page');
const content=document.querySelector('#content'),notice=document.querySelector('#notice');
const heading=admin?'Estado del servidor':'Mar Rojo';
document.title=heading+' · OGID local';
document.querySelector('h1').textContent=heading;
document.querySelector('#section').textContent=admin?'Administración / Recursos':'Ejercicio ficticio / 12 de octubre de 2026';
document.querySelector('#subtitle').textContent=admin?
  'Lecturas del equipo local. La protección funciona aunque cierres esta página.':
  'Noticias simuladas · 12 publicaciones y 13 versiones. Las réplicas de un despacho comparten origen.';
function element(tag,text){
  const node=document.createElement(tag);node.textContent=text;return node;
}
function article(title,lines){
  const row=document.createElement('article');
  row.append(element('h2',title),...lines.map(line=>element('p',line)));
  return row;
}
async function render(){
  try{
    if(admin){
      const health=await api.getHealth();
      content.className='cards';
      content.replaceChildren(...resourceCards(health.storage).map(({title,lines})=>article(title,lines)));
      notice.textContent='Instantánea de las '+new Date(health.timestamp).toLocaleTimeString('es-ES');
    }else{
      const items=await request('/api/demo/news');
      content.replaceChildren(...items.sort((a,b)=>b.revision-a.revision).map(item=>{
        const row=article(item.title,[item.source+' · '+item.publishedAt.slice(11,16)+' UTC']);
        row.prepend(element('small',item.revision>1?'Simulación · Rectificación · versión '+item.revision:'Simulación'));
        return row;
      }));
    }
  }catch{notice.textContent='Medición caducada. No se pudo contactar con el servidor local.';}
  if(admin)setTimeout(render,5000);
}
const socket=new WebSocket('ws://'+location.host+'/ws');
window.addEventListener('pagehide',()=>socket.close(),{once:true});
void render();
