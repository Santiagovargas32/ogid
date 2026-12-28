const rules=[
  [/\b(minutes|actas)\b/,'minutes','published','macro monetary_policy'],
  [/\b(urges|insta a|pide a)\b.*\b(rates|tipos)\b/,'speech','request','government monetary_policy'],
  [/\b(commissioner|comisario)\b.*\b(support|apoya)\b/,'speech','opinion','regulation'],
  [/\b(opinion|price prediction|pronostico de precio)\b/,'commentary','opinion',''],
  [/\b(meeting|reunion|consejo de ministros)\b/,'meeting','scheduled',''],
  [/\b(filed?|files|presents?|presenta)\b.*\b(registration|edgar|registro)\b/,'filing','filed','regulation'],
  [/\b(charges|acusa)\b/,'enforcement','charged','regulation'],
  [/\b(solicita comentarios|requests comments|seeks comment)\b/,'consultation','proposed','regulation'],
  [/\b(approves|aprueba)\b.*\b(etf|rule|norma)\b/,'rule.approved','adopted','regulation'],
  [/\b(executive order|orden ejecutiva|plans to sign)\b/,'executive_order','announced','government'],
  [/\b(raises|hikes|eleva|sube)\b.*\b(rates|target range|tipos)\b/,'rates.raised','adopted','macro monetary_policy'],
  [/\b(reduce|recorta|cuts|lowers)\b.*\b(rates|target range|tipos)\b/,'rates.cut','adopted','macro monetary_policy'],
  [/\b(mantiene|holds|keeps)\b.*\b(rates|tipos)\b/,'rates.unchanged','adopted','macro monetary_policy'],
  [/\b(cpi|ipc)\b/,'cpi','released','macro inflation'],
  [/\b(unemployment|desempleo)\b/,'unemployment','released','macro employment'],
  [/\b(inflation data|datos de inflacion)\b/,'release.expected','prospective','macro inflation'],
  [/\b(redemption|redemptions|canjes)\b.*\b(suspension|pause)\b|\b(pauses|suspends)\b.*\bredemptions\b/,'redemptions.suspended','in_force','crypto stablecoins'],
  [/\b(pauses|suspends|suspende)\b.*\b(withdrawals|retiros)\b/,'withdrawals.suspended','in_force','crypto'],
  [/\b(maintenance|mantenimiento)\b.*\b(perpetuals?|perpetuos?)\b/,'maintenance','scheduled','crypto infrastructure'],
  [/\b(resumes|reanuda)\b.*\b(trading|futuros|perpetual)\b/,'trading.resumed','in_force','crypto infrastructure'],
  [/\b(will pause|will suspend|suspendera)\b.*\b(trading|negociacion)\b/,'trading.suspension','scheduled','crypto'],
  [/\b(suspends|suspende|halts)\b.*\b(trading|negociacion|futuros)\b/,'trading.suspended','in_force','crypto infrastructure'],
  [/\b(reabre|reopens?|reopened)\b.*\b(port|puerto)\b/,'port.reopened','in_force','shipping'],
  [/\b(closes|closed|cierre|cierra)\b.*\b(port|puerto)\b/,'port.closed','reported','shipping'],
  [/\b(suspenden|suspends?)\b.*\b(routes?|rutas?)\b/,'route.suspended','reported','shipping supply_chain'],
  [/\b(controls? on|controles de|export controls?)\b/,'export_controls','proposed','trade'],
  [/\b(interruption|interrupcion|outage)\b.*\b(gas|electricidad|power)\b|\b(pipeline|gas)\b.*\b(interruption|outage)\b/,'outage','reported','energy infrastructure'],
  [/\b(ceasefire|alto el fuego)\b/,'ceasefire','reported','conflict diplomacy'],
  [/\b(danos|damage)\b.*\b(bridge|puente)\b/,'bridge.damage','reported','infrastructure'],
  [/\b(gunmen|hombres armados)\b.*\b(attack|atacan)\b/,'armed.attack','reported','security'],
  [/\b(missile strike|ballistic missile|missile attack|drone attack|airstrikes?|ataque con misiles|ataque aereo)\b/,'military.attack','reported','conflict']
];
const enrich=[
  [/\b(bitcoin|btc|btcusdt|ethusdt|digital asset|usdt)\b/,'crypto'],
  [/\b(sec|regulador|edgar|etf)\b/,'regulation'],
  [/\b(fomc|federal reserve|fed|bce|ecb)\b/,'macro monetary_policy'],
  [/\b(white house|moncloa|president|presidente)\b/,'government'],
  [/\b(semiconductor|semiconductors|semiconductores|chips)\b/,'trade technology'],
  [/\b(cyberattack|ciberataque)\b/,'cyber'],
  [/\b(diplomacy|diplomacia)\b/,'diplomacy'],
  [/\b(energia|energy)\b/,'energy']
];

export const matchEditorialRule=text=>rules.find(([pattern])=>pattern.test(text));

export function editorialTopics(text,base) {
  const match=matchEditorialRule(text);
  const topics=new Set(base);
  if(match)for(const tag of match[3].split(' '))if(tag)topics.add(tag);
  for(const [pattern,more] of enrich)if(pattern.test(text))for(const tag of more.split(' '))topics.add(tag);
  if(/\blocal market\b/.test(text))topics.delete('economics');
  return [...topics];
}
