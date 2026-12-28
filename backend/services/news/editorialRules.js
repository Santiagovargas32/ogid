// The text has already been normalized. Compile the ordered alternatives
// once so a write needs no per-article regular expressions or vocabulary setup.
function words(first,then){
  const padded=list=>list.split('|').map(term=>' '+term+' ');
  const starts=padded(first),ends=then?padded(then):null;
  return text=>starts.some(term=>{
    const index=text.indexOf(term);
    return index>=0 && (!ends||ends.some(end=>text.includes(end,index+term.length-1)));
  });
}
const either=(left,right)=>text=>left(text)||right(text);

const rules=[
  [words('minutes|actas'),'minutes','published','macro monetary_policy'],
  [words('urges|insta a|pide a','rates|tipos'),'speech','request','government monetary_policy'],
  [words('commissioner|comisario','support|apoya'),'speech','opinion','regulation'],
  [words('opinion|price prediction|pronostico de precio'),'commentary','opinion',''],
  [words('meeting|reunion|consejo de ministros'),'meeting','scheduled',''],
  [words('filed|file|files|presents|present|presenta','registration|edgar|registro'),'filing','filed','regulation'],
  [words('charges|acusa'),'enforcement','charged','regulation'],
  [words('solicita comentarios|requests comments|seeks comment'),'consultation','proposed','regulation'],
  [words('approves|aprueba','etf|rule|norma'),'rule.approved','adopted','regulation'],
  [words('executive order|orden ejecutiva|plans to sign'),'executive_order','announced','government'],
  [words('raises|hikes|eleva|sube','rates|target range|tipos'),'rates.raised','adopted','macro monetary_policy'],
  [words('reduce|recorta|cuts|lowers','rates|target range|tipos'),'rates.cut','adopted','macro monetary_policy'],
  [words('mantiene|holds|keeps','rates|tipos'),'rates.unchanged','adopted','macro monetary_policy'],
  [words('cpi|ipc'),'cpi','released','macro inflation'],
  [words('unemployment|desempleo'),'unemployment','released','macro employment'],
  [words('inflation data|datos de inflacion'),'release.expected','prospective','macro inflation'],
  [either(words('redemption|redemptions|canjes','suspension|pause'),words('pauses|suspends','redemptions')),'redemptions.suspended','in_force','crypto stablecoins'],
  [words('pauses|suspends|suspende','withdrawals|retiros'),'withdrawals.suspended','in_force','crypto'],
  [words('maintenance|mantenimiento','perpetuals|perpetual|perpetuos|perpetuo'),'maintenance','scheduled','crypto infrastructure'],
  [words('resumes|reanuda','trading|futuros|perpetual'),'trading.resumed','in_force','crypto infrastructure'],
  [words('will pause|will suspend|suspendera','trading|negociacion'),'trading.suspension','scheduled','crypto'],
  [words('suspends|suspende|halts','trading|negociacion|futuros'),'trading.suspended','in_force','crypto infrastructure'],
  [words('correction|rectificacion|correccion','port|puerto'),'port.status','corrected','shipping'],
  [words('port|puerto','closed|closure|cerrado|cierre'),'port.closed','reported','shipping'],
  [either(words('port|puerto','delays|retrasos'),words('delays|retrasos','port|puerto')),'port.delays','reported','shipping'],
  [words('reabre|reopens|reopen|reopened','port|puerto'),'port.reopened','in_force','shipping'],
  [words('closes|closed|cierre|cierra','port|puerto'),'port.closed','reported','shipping'],
  [words('suspenden|suspends|suspend','routes|route|rutas|ruta'),'route.suspended','reported','shipping supply_chain'],
  [words('controls on|control on|controles de|export controls|export control'),'export_controls','proposed','trade'],
  [either(words('interruption|interrupcion|outage','gas|electricidad|power'),words('pipeline|gas','interruption|outage')),'outage','reported','energy infrastructure'],
  [words('ceasefire|alto el fuego'),'ceasefire','reported','conflict diplomacy'],
  [words('danos|damage','bridge|puente'),'bridge.damage','reported','infrastructure'],
  [words('gunmen|hombres armados','attack|atacan'),'armed.attack','reported','security'],
  [words('missile strike|ballistic missile|missile attack|drone attack|airstrikes|airstrike|ataque con misiles|ataque aereo'),'military.attack','reported','conflict']
];
const enrich=[
  [words('bitcoin|btc|btcusdt|ethusdt|digital asset|usdt'),'crypto'],
  [words('sec|regulador|edgar|etf'),'regulation'],
  [words('fomc|federal reserve|fed|bce|ecb'),'macro monetary_policy'],
  [words('white house|moncloa|president|presidente'),'government'],
  [words('semiconductor|semiconductors|semiconductores|chips'),'trade technology'],
  [words('cyberattack|ciberataque'),'cyber'],
  [words('diplomacy|diplomacia'),'diplomacy'],
  [words('energia|energy'),'energy']
];

export function matchEditorialRule(text){
  const padded=' '+text+' ';
  return rules.find(([matches])=>matches(padded));
}

export function editorialTopics(text,base) {
  const match=matchEditorialRule(text);
  const topics=new Set(base);
  if(match)for(const tag of match[3].split(' '))if(tag)topics.add(tag);
  const padded=' '+text+' ';
  for(const [matches,more] of enrich)if(matches(padded))for(const tag of more.split(' '))topics.add(tag);
  if(/\blocal market\b/.test(text))topics.delete('economics');
  return [...topics];
}
