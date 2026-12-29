// Match an action rather than adding up incidental mentions. Scores describe
// interest to a reader. Evidence for the country index is checked separately.
export const worldRules=[
 ['default',8,'economics debt',/\b(sovereign default|defaults on (its )?(sovereign )?debt|impago (soberano|de la deuda)|default soberano|cesse de payer sa dette|incumplimiento de pago soberano|suspende pagos de (la )?deuda)\b/],
 ['bank',8,'economics banking',/\b(bank run|banking crisis|crisis bancaria|crise bancaria|corrida bancaria|bank failure|quiebra bancaria|collasso bancario|crise bancaire|bankenkrise)\b/],
 ['coup',8,'government security',/\b(coup d etat|military coup|golpe de estado|golpe militar|colpo di stato|militarputsch)\b/],
 ['attack',6,'conflict security',/\b(missile (strike|attack)s?|airstrikes?|drone attack|ataque (aereo|con misiles|con drones)|bombardeos?|frappe aerienne|attacco missilistico|angriff mit raketen|ataque com misseis)\b/],
 ['rates',5,'macro economics monetary_policy',/\b(fed|ecb|bce|fomc|copom|banxico|banco (central|de la republica|de mexico|de inglaterra)|central bank|bank of (england|japan|canada)|federal reserve|reserve bank|banque centrale|ezb|banca centrale)\b.{0,80}\b(raises|hikes|cuts|holds|keeps|reduces|decides|sube|recorta|eleva|baja|mantiene|aumenta|mantem|reduz|corta|rialza|taglia|maintient|abaisse|releve|senkt|erhoht)\b.{0,55}\b(rates?|tipos?|tasa[s]?|selic|juros|tassi|taux|leitzins|zinsen)\b/],
 ['sanctions',5,'sanctions trade',/\b(imposes?|applies|levanta|impone|aprueba|adopts|introduces|impoe|adopte|verhangt)\b.{0,45}\b(sanctions|sanciones|sancoes|sanzioni|sanktionen|tariffs|aranceles|tarifas)\b/],
 ['transport',5,'shipping supply_chain',/\b(canal|strait|estrecho|frontera|border|pipeline|gasoducto|port of [a-z]+|puerto de [a-z]+)\b.{0,48}\b(closed|shut|closes|blocked|reopens|cerrado|cierre|cierra|bloqueado|reabre|fechado)\b|\b(cierre del puerto de [a-z]+|cierre del estrecho|cierra el canal|blockade of the strait)\b/],
 ['ceasefire',5,'diplomacy conflict',/\b(ceasefire (takes effect|begins|collapses)|alto el fuego (entra en vigor|se rompe)|entra en vigor (el |un )?alto el fuego|cessez le feu entre en vigueur)\b/],
 ['macro-release',5,'economics macro',/\b(inflacion|inflation|inflacao|inflazione|ipc|cpi|pib|gdp|desempleo|unemployment|arbeitslosenquote)\b.{0,40}\b(sube|baja|aumenta|cae|se situa|crece|se contrae|falls|rises|rose|fell|slows|hits|contracts|sinkt|steigt|sobe|cai|augmente|recule|scende|sale)\b.{0,35}\d/],
 ['election',5,'government elections',/\b(wins (the )?(presidential |general )?elections?|gana las elecciones|elecciones anticipadas|dimite (el |la )?(presidente|primer ministro)|prime minister resigns|vence as eleicoes|remporte l election)\b/],
 ['energy',5,'energy infrastructure',/\b(nationwide blackout|apagon (nacional|masivo)|power grid collapse|oil embargo|embargo petrolero|interrupcion del suministro de gas)\b/],
 ['macro',2,'macro economics',/\b(gdp|pib|inflacion|inflation|inflacao|inflazione|interest rates|tipos de interes|tasas de interes|taux d interet|tassi di interesse|desempleo|unemployment|exportaciones|recesion|recession|aranceles|tariffs)\b/],
 ['politics',2,'government',/\b(eleccion(es)?|election(s)?|eleicoes|elezioni|referendum|wahlen|parliament|parlamento|parlement)\b/]
];
const extra=[
 ['ar',/هجوم صاروخي|غارة جوية/,/قد |سوف |غدا|ينفي|لم |لا |احتمال|تحليل/],
 ['ru',/ракетн(ый|ого) удар|авиаудар/,/может|завтра|нет |не |опроверг|возможн|анализ/],
 ['uk',/ракетн(ий|ого) удар|авіаудар/,/може|завтра|не |немає|аналіз/],
 ['tr',/füze saldırısı|hava saldırısı/,/yarın|olabilir|değil|iddia|analiz/],
 ['zh',/导弹袭击|空袭/,/可能|明天|否认|没有|分析/],
 ['ja',/ミサイル攻撃|空爆/,/可能性|明日|否定|ない|分析/]
];

export const regionalLanguages=extra.map(([lang])=>lang);
export function regionalRule(text,lang) {
 const line=String(text).toLowerCase();
 const found=extra.filter(([code,pattern])=>(!lang||lang===code)&&pattern.test(line));
 if(found.length!==1)return null;
 const [language,,caution]=found[0];
 return {language,uncertain:caution.test(line)};
}
export function priorityRule(text){
 for(const [name,score,tags,re] of worldRules)
   if(re.test(text))return {name,score,tags:tags.split(' ')};
 return null;
}
export function inferLanguage(hints,padded){
 const count=([,words])=>words.filter(word=>padded.includes(word)).length;
 const scores=hints.map(entry=>[entry[0],count(entry)]).sort((a,b)=>b[1]-a[1]);
 return scores[0][1] && scores[0][1]>scores[1][1]?scores[0][0]:null;
}
