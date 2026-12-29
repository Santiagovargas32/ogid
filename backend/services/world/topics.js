import {normalizeNewsText} from '../news/newsClassification.js';

// This broader vocabulary is only for browsing. It cannot change alert
// priority, location, verification or the inputs to either country index.
const economics=new Set(['economics','macro','banking','trade','debt','monetary_policy','energy','inflation','employment']);
const politics=new Set(['conflict','government','diplomacy','sanctions','security','elections','civil_unrest','humanitarian','shipping']);
const economy=[
  /\b(econom(y|ic|ics|ia|ic[oa]s?|ie|ique)|wirtschaft|konjunktur|inflation|banken|banking|bank deposits|depositos bancarios|bankruptcy|banca|bancari[oa]s?|quiebra|devaluacion|divisas|deficit|deuda|dette|divida|presupuesto|orcamento|rendimientos|bonos|bonds|subsidios|sueldo minimo|salario minimo|cotizaciones|bolsa de valores|bourse|fiscal|taxes|tax cuts|impuestos|impostos|imports?|exports?|importaciones|exportacoes|comercio exterior|comercio internacional|trade deal|trade war|mercados?|wall street|crude prices|oil prices)\b/,
  /\b(central bank|bank of england|reserve bank|banco central|banco de espana|banque centrale|world bank|banco mundial|fondo monetario|imf|fmi|ecb|bce|federal reserve|fomc|selic|tipo de cambio|pouvoir d achat|enflasyon|merkez bankasi|faiz oran)\b/,
  /اقتصاد|التضخم|البنك المركزي|央行|経済|经济|物価|通胀|金利|экономик|економік|инфляц|інфляц|центробанк/u
];
const geo=[
  /\b(security council|united nations|u n (chief|security council|meeting)|consejo de seguridad|naciones unidas|conseil de securite|otan|nato|onu|diploma(tic|ts?|cia|tico|tica)|peace talks|negociaciones de paz|summit|cumbre|g7|g20|ceasefire|alto el fuego|tregua|truce|embassy|embajad[ao]r?|ambassador|foreign minister|state department|canciller(ia)?|foreign policy|politica exterior|fronteras?|border dispute|bilateral)\b/,
  /\b(military|armed forces|armed groups?|militar(es)?|ejercitos?|marina de guerra|air raids?|cross border attacks?|retaliatory (attacks?|strikes?)|pentagon|pentagono|defense minister|defence minister|ministro de defensa|bombing|bombardeos?|invasion|military offensive|ground offensive|nuclear weapons|armas nucleares|terrorismo|terrorist|golpe de estado|coup d etat|ataques? armados?|strikes (on|against)|air strikes?|naval blockade)\b/,
  /\b(government|gobierno|governo|gouvernement|regierung|coalition government|prime minister|primer ministro|presidential|presidencia|presidenciales|congreso nacional|white house|casa blanca|diputados|electoral|votantes|ballot|impeachment|asilo politico|deportations|migrantes|migration policy|refugiados|secim(ler|lerde)?|ateskes|disisleri)\b/,
  /مجلس الامن|الجيش|الحكومة|الانتخابات|حرب|وقف اطلاق النار|停火|外交|首脳|選挙|选举|停戦|政府|安理会|военн|віиськ|правительств|уряд|выборы|вибори|переговор|прекращение огня/u
];

export function archiveTopic(title,tags,countries=[]){
  if(tags.some(tag=>economics.has(tag)))return 'economy';
  if(tags.some(tag=>politics.has(tag)))return 'geo';
  const text=normalizeNewsText(title);
  if(economy.some(pattern=>pattern.test(text)))return 'economy';
  if(countries.length&&/\b(attacks? on|military strikes?|defends? (an? )?attack|condemn[s]?.{0,40}strikes|ataques? contra)\b/.test(text))return 'geo';
  return geo.some(pattern=>pattern.test(text))?'geo':'other';
}
