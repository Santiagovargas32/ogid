import {priorityRule,regionalRule,regionalLanguages,inferLanguage} from './worldRules.js';
import {editorialTopics} from './editorialRules.js';
import {countryNumbers} from '../../utils/radarCountries.js';
import { BASELINE_COUNTRIES, detectCountryMentions } from '../../utils/countryCatalog.js';

export const NEWS_CLASSIFICATION_VERSION = 'news-classification-v4';
export const NEWS_LANGUAGES = Object.freeze(['en', 'es', 'fr', 'de', 'pt', 'it', ...regionalLanguages]);
export const normalizeNewsText = value => String(value || '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
// Compile the fixed vocabulary once. Article text is padded once per pass;
// no article-dependent cache or classifier/threshold change is involved.
const needles=phrases=>phrases.map(phrase=>` ${normalizeNewsText(phrase)} `);
const any=phrases=>{const values=needles(phrases);return text=>values.some(value=>text.includes(value));};
const COUNTRY_ALIASES = {US:['estados unidos','etats unis','vereinigte staaten'],RU:['rusia','russie','russland'],CN:['chine'],UA:['ucrania'],SY:['siria','syrie'],IQ:['irak'],AF:['afganistan'],KP:['corea del norte','coree du nord','nordkorea'],KR:['corea del sur','coree du sud','sudkorea'],IN:['inde'],PK:['paquistan'],TR:['turquia','turquie'],ET:['etiopia','ethiopie'],CO:['colombie'],MM:['birmania','birmanie']};
const countryMatchers=BASELINE_COUNTRIES.filter(country=>COUNTRY_ALIASES[country.iso2]).map(country=>[country.iso2,any(COUNTRY_ALIASES[country.iso2])]);
const americanRegion=any(['latin america','america latina','south america','america del sur','central america','america central','north america','america del norte']);
const unitedStates=any(['united states','usa','estados unidos','etats unis','vereinigte staaten']);
export function extractNewsCountries(value, existing = []) {
  const text = ` ${normalizeNewsText(value)} `, result = new Set([...existing,...detectCountryMentions(value)]);
  for (const [country,matches] of countryMatchers) if(matches(text))result.add(country);
  if (americanRegion(text)&&!unitedStates(text)) result.delete('US');
  return [...result];
}
const TOPICS = {
  conflict:['conflict','war','missile','missiles','drone','drones','airstrike','airstrikes','troop','troops','artillery','misil','misiles','guerra','ataque aereo','tropas','frappe aerienne','guerre','rakete','raketen','raketenangriff','krieg','luftangriff','missil','misseis','ataque militar'],
  cyber:['cyber','cyberattack','ransomware','hacked','malware','intrusion','ciberataque','ciberseguridad','cyberattaque','cyberangriff','ataque cibernetico'],
  sanctions:['sanction','sanctions','asset freeze','embargo','export control','sancion','sanciones','sanktionen','sancoes'],
  energy:['oil','gas','lng','pipeline','refinery','opec','petroleo','oleoducto','gazoduc','erdol','gasoduto'],
  shipping:['shipping','strait','tanker','maritime','port','maritimo','puerto','navieras','mar rojo','estrecho','detroit','schifffahrt','estreito'],
  economics:['tariff','inflation','default','debt','market','arancel','inflacion','dette','schulden','inflacao'],
  space:['satellite','rocket','space launch','orbital','satelite','lanzamiento espacial','lancement spatial','weltraumstart','lancamento espacial'],
  civil_unrest:['protest','protests','riot','demonstration','uprising','workers strike','labor strike','union strike','general strike','protesta','protestas','huelga','greve','manifestacion','manifestation','proteste','streik','manifestacao'],
  humanitarian:['refugee','refugees','displaced','aid','famine','food insecurity','refugiados','desplazados','aide humanitaire','fluchtlinge','ajuda humanitaria'],
  environment:['earthquake','flood','storm','wildfire','drought','terremoto','inundacion','seisme','erdbeben','inundacao']
};
const topicMatchers=Object.entries(TOPICS).map(([tag,words])=>[tag,any(words)]);
const topicTags=text=>topicMatchers.filter(([,matches])=>matches(text)).map(([tag])=>tag);
export function newsTopicTags(value) {return topicTags(` ${normalizeNewsText(value)} `);}
const LANGUAGE_HINTS = {es:['el','la','los','las','un','una','con','misil','misiles','ataque','huelga','ucrania','sanciones','reanuda','convoca','aplaza','desmiente','suspende','tipos de interes'],fr:['le','les','des','une','frappe','guerre','greve'],de:['der','die','das','und','raketen','streik','krieg'],pt:['uma','dos','com','misseis','sancoes','lancamento'],en:['the','and','in','after','missile','strike','workers','war','sanctions','release','report','news','suspends','resumes','schedules','pauses','redemptions','denies','approves','airstrikes','meeting','raises','interest rates','charges','signs','unemployment','scheduled','revised','government','trading','export controls','closed','closure','delays','correction']};
Object.assign(LANGUAGE_HINTS,{it:['gli','della','delle','nella','degli','dello','italia','attacco','aereo italiano','elezioni','tassi','governo italiano']});
LANGUAGE_HINTS.en.push(...'wants|asks|warns|strikes|clashes|against|after|support|calls|sends|is|are|has|was|were|as|on|to|what|how|says|with|for|by|from|into|over|its|hits|amid|out|new|at|why|first|lives|this|that|attack|attacks|made|but|sends|banking|sovereign|elections|prime minister|wins|default|rates|inflation rises|crisis in|resigns|cuts'.split('|'));
LANGUAGE_HINTS.es.push(...'en|por|desde|como|entre|gobierno|espana|banco central|elecciones|deuda|economia|tasas|impago|inflacion|presidente|tras|que|del|para|sobre|su|sube|baja'.split('|'));
LANGUAGE_HINTS.fr.push(...'dans|aux|avec|sur|pour|apres|france|contre|gouvernement|du|au'.split('|'));
LANGUAGE_HINTS.de.push(...'auf|aus|fur|mit|nach|von|dem|den|ist|im|zu|gegen'.split('|'));
LANGUAGE_HINTS.pt.push(...'brasil|em|do|da|nas|juros|governo|pelo|pela|apos|na|das|selic|inflacao'.split('|'));
const languageNeedles=Object.entries(LANGUAGE_HINTS).map(([language,words])=>[language,needles(words)]);
const ballisticMissile=any(['ballistic missile','misil balistico','missile balistique','ballistische rakete','missil balistico']);
const missileStrike=any(['missile strike','ataque con misiles','frappe de missiles','raketenangriff','ataque com misseis']);
const militaryEscalation=any(['airstrike','troop deployment','ataque aereo','frappe aerienne','luftangriff','mobilizacao de tropas']);
const MODAL = {
  negated: /\b(?:no sube|no baja|no impone|does not|did not|rules out|descarta|niega|kein putsch|non ha|nao eleva|desmiente|desmienten|niega|niegan|denies|denied)\b|\b(?:no|not|never|denies|denied|sin|niega|niegan|pas|aucun|kein|keine|keinen|nicht|nao)\s+(?:(?:a|an|any|un|una|hubo|houve|there|was|confirmed|reported|the|que|ningun|ninguna|de|einen|ein)\s+){0,4}(?:missile|strike|attack|ataque|misil|frappe|angriff|raketen|misseis)\b|\b(?:attack|strike|ataque|frappe|angriff)\s+(?:did not occur|never happened|no ocurrio|nao ocorreu)/,
  prospective: /\b(?:expected|fears|forecast|possible|potential|braces for|prepares for|likely|preve|posible|teme|estudia|espera que|potrebbe|may(?! \d)|might|could|will|plans?|planned|threatens?|tomorrow|podria|podrian|amenaza|manana|pourrait|demain|menace|konnte|morgen|droht|pode|podera|amanha)\b/,
  opinion: /\b(?:opinion|editorial|commentary|analysis|analisis|analyse|kommentar|opiniao)\b/
};
// Archive filters need the same language as the full classifier without
// running every priority and topic rule on years of unrelated headlines.
export function headlineLanguage(text,regional=regionalRule(text,null),padded=` ${normalizeNewsText(text)} `){
  return regional?.language || inferLanguage(languageNeedles,padded);
}
export function classifyNews({text = '', language = null, textScope = 'headline'} = {}) {
  const normalized = normalizeNewsText(text), padded=` ${normalized} `, tags = editorialTopics(normalized,topicTags(padded));
  const declared = typeof language === 'string' ? language.toLowerCase().split(/[-_]/)[0] : null;
  const nonLatin = /[\p{Script=Cyrillic}\p{Script=Han}\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text);
  const regional=regionalRule(text,declared);
  const detected = declared || headlineLanguage(text,regional,padded);
  const rule=priorityRule(normalized);
  for(const tag of rule?.tags||[])if(!tags.includes(tag))tags.push(tag);
  if(regional&&!tags.includes('conflict'))tags.push('conflict');
  const status = !normalized ? 'insufficient-text' : (declared && !NEWS_LANGUAGES.includes(declared)) || (!regional && (nonLatin||regionalLanguages.includes(declared))) ? 'unsupported-language' : detected ? 'evaluated' : 'unknown-language';
  if(/\b(?:air raids?|military strikes?|air strikes?|missile attacks?|bombings?|ataques aereos)\b/.test(normalized)&&!tags.includes('conflict'))tags.push('conflict');
  const modalities = Object.entries(MODAL).filter(([,rule])=>rule.test(normalized)).map(([name])=>name);
  if(regional?.uncertain || /[?？]/.test(text))modalities.push('prospective');
  const modality = modalities.length > 1 ? 'mixed' : modalities[0] || (status === 'evaluated' ? 'reported' : 'unknown');
  let score = status === 'evaluated' ? tags.reduce((sum, tag)=>sum+({conflict:3,cyber:2,sanctions:2,civil_unrest:2,humanitarian:1}[tag] || 0),0) : null;
  if (score !== null) {
    if (ballisticMissile(padded)) score+=3;
    if (missileStrike(padded)) score+=3;
    if (militaryEscalation(padded)) score+=2;
    score=Math.max(score,rule?.score||0,regional?6:0);
  }
  return {topicTags: tags, countryMentions: extractNewsCountries(text), level: score === null ? 'unknown' : score>=8?'critical':score>=5?'elevated':score>=2?'monitoring':'low', score,
    classification: {methodVersion: NEWS_CLASSIFICATION_VERSION, languages: NEWS_LANGUAGES, language: detected,
      status, textScope, modality, priorityReason:regional?'attack':rule?.name||'topic-weight', occurrence: 'not-established', meaning: 'news relevance; not verified incident occurrence'}};
}

export function classificationProjection(value) {
  if (!value || !['news-classification-v2','news-classification-v3',NEWS_CLASSIFICATION_VERSION].includes(value.methodVersion)) return undefined;
  return {methodVersion: value.methodVersion, language: typeof value.language==='string' && /^[a-z]{2,3}$/.test(value.language) ? value.language : null,
    status: ['evaluated','unsupported-language','unknown-language','insufficient-text'].includes(value.status) ? value.status : 'unknown-language',
    textScope: ['headline','excerpt','permitted-text'].includes(value.textScope) ? value.textScope : 'headline',
    modality: ['negated','prospective','opinion','mixed','reported','unknown'].includes(value.modality) ? value.modality : 'unknown'};
}

// Additional country names for the world map only. Match complete names in
// headlines and prefer longer phrases (e.g. Papua New Guinea over Guinea).
// Allow only specific uppercase abbreviations, never the pronoun "us".
let mapNames;
export function radarMentions(title, existing = []) {
  if (!mapNames) {
    const names = new Map();
    const ambiguous = new Set(['JO','GE','TD','CG','CD']);
    for (const language of NEWS_LANGUAGES) {
      const labels = new Intl.DisplayNames([language],{type:'region'});
      for (const code of Object.keys(countryNumbers)) {
        const name = normalizeNewsText(labels.of(code));
        if (name.length >= (['zh','ja'].includes(language)?2:3) && !ambiguous.has(code)) names.set(name,code);
      }
    }
    names.set('palestine','PS');
    names.set('palestina','PS');
    const words = [...names.keys()].sort((a,b)=>b.length-a.length).join('|');
    mapNames = {names,pattern:new RegExp('(?:^| )('+words+')(?= |$)','g'),
      cjk:new RegExp([...names.keys()].filter(k=>/^[\p{Script=Han}\p{Script=Katakana}ー]+$/u.test(k)).sort((a,b)=>b.length-a.length).join('|'),'gu')};
  }
  const countries = new Set(existing);
  if (/\bUS\b/.test(title)) countries.add('US');
  if (/\bUK\b/.test(title)) countries.add('GB');
  if (/\bUAE\b/.test(title)) countries.add('AE');
  if(/[\p{Script=Han}\p{Script=Katakana}]/u.test(title))for(const [name] of normalizeNewsText(title).matchAll(mapNames.cjk))countries.add(mapNames.names.get(name));
  for (const [,name] of normalizeNewsText(title).matchAll(mapNames.pattern)) countries.add(mapNames.names.get(name));
  return [...countries];
}
