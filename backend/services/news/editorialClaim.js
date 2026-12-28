// Rules match a permitted headline. A match describes the claim. It cannot
// authenticate the issuer, grant admission, or establish that an event occurred.
import {normalizeNewsText,classifyNews} from './newsClassification.js';
import {matchEditorialRule} from './editorialRules.js';
import {stableHash} from '../../utils/stableHash.js';

export const EDITORIAL_METHOD='editorial-events-v1';
export const DEFAULT_PROFILE=Object.freeze({venue:'Bitget',pair:'BTCUSDT',product:'perpetual'});
function stageOf(text,action,stage,modality){
  if(stage==='opinion'||action==='minutes'||action==='speech')return stage;
  if(modality==='negated'||/\b(denies|denied|desmiente|desmienten|niega|niegan|not approved|no aprueba)\b/.test(text))return 'denied';
  if(action==='meeting'){
    if(/\b(cancels?|cancelled|cancela|anula)\b/.test(text))return 'cancelled';
    if(/\b(reschedules?|rescheduled|reprograma|aplaza)\b/.test(text))return 'rescheduled';
  }
  if(action==='executive_order'){
    if(/\b(signs|signed|firma)\b/.test(text))return 'signed';
    if(/\b(publication|publicacion)\b/.test(text))return 'published';
  }
  if(action==='cpi'){
    if(/\b(aplaza|postponed)\b/.test(text))return 'postponed';
    if(/\b(revised|revisado|revisa)\b/.test(text))return 'revised';
    if(/\b(scheduled|programado)\b/.test(text))return 'scheduled';
  }
  if(/\b(entran? en vigor|cierre efectivo|takes effect)\b/.test(text))return 'in_force';
  if(!['scheduled','announced'].includes(stage)&&['prospective','mixed','opinion'].includes(modality))return modality;
  return stage;
}

function scopeOf(text,topics,input,profile){
  const wanted=normalizeNewsText(profile.pair);
  const venue=(' '+text+' ').includes(' '+normalizeNewsText(profile.venue)+' ');
  const product=profile.product==='spot'?/\b(spot|contado)\b/:/\b(perpetuals?|perpetuos?)\b/;
  if(venue&&product.test(text)&&!(/\b(spot|contado)\b/.test(text)&&/\b(perpetuals?|perpetuos?)\b/.test(text))){
    if((' '+text.replace(/\bbtc usdt\b/g,'btcusdt')+' ').includes(' '+wanted+' '))return 'direct';
    if(profile.product==='perpetual' && wanted.endsWith('usdt') && input.verifiedInScope===true &&
      input.scope===profile.venue+' USDT-M perpetuals' && /\ball usdt margined perpetual/.test(text))return 'scoped';
  }
  if(/\b(btcusdt|bitcoin|btc|usdt)\b/.test(text))return 'related';
  if(topics.includes('macro'))return 'context';
  return 'none';
}

function geography(input,text,lab){
  const p=input.location;
  if(p?.precision==='verified-point' && p.evidence && (!p.fixtureOnly||lab) &&
    Number.isFinite(p.lat)&&Math.abs(p.lat)<=90&&Number.isFinite(p.lng)&&Math.abs(p.lng)<=180)return 'verified_point';
  if(input.ambiguousLocation)return 'unknown';
  if(input.areaEvidence && input.precision==='sea-area')return 'area';
  if(input.jurisdiction)return 'jurisdiction';
  if(/\b(kyiv|kiev|aden|odesa|odessa|us|mar rojo|mar negro|red sea|black sea)\b/.test(text))return 'mention';
  return /\b(bitget|tether|bitcoin)\b/.test(text)?'global':'unknown';
}

// Use documentary keys for meetings, acts, announcements and vintages.
// A broad topic match alone never links two reports.
function identity(i,action,text){
  if(i.meetingId)return ['meeting',i.sourceId,i.body||null,i.meetingId];
  if(i.series&&i.period)return ['series',i.jurisdiction,i.series,i.period];
  if(i.actId)return ['act',i.jurisdiction,i.actId];
  if(i.docketId)return ['docket',i.jurisdiction,i.docketId];
  if(i.announcementId||i.references)return ['notice',i.sourceId,i.announcementId||i.references];
  if(action==='redemptions.suspended')return ['redemption',i.sourceId,'USDT',i.publishedAt?.slice(0,10)];
  if(action==='outage' && /\bgas\b/.test(text))return ['gas',i.sourceId,i.publishedAt?.slice(0,10)];
  const site=text.match(/\b(odesa|odessa|aden|kyiv|kiev|mar negro|mar rojo)\b/)?.[0];
  if(site && (action.startsWith('port.')||action==='military.attack'))
    return [action.split('.')[0],site,i.publishedAt?.slice(0,10)];
  return ['document',i.sourceId,i.documentId||i.url||stableHash([text,i.publishedAt])];
}

function observations(input,action,stage){
  const headline=input.title.replace(/(\d),(\d)/g,'$1.$2');
  const monetary=action.startsWith('rates.')&&stage==='adopted'&&input.sourceRole==='authority'&&
    (!input.documentType||input.documentType==='policy_statement')&&input.body!=='Board of Governors';
  const fields={countsAsRateDecision:monetary,bodyIsFomc:input.body==='FOMC'};
  if(monetary)Object.assign(fields,{levelPct:null,rangePct:null,previousRangePct:null,deltaBp:null});
  if(input.series)fields.surprise=null;
  if(monetary){
    const range=headline.match(/(\d+\.\d+)\s*[-–]\s*(\d+\.\d+).*?\bfrom\s+(\d+\.\d+)\s*[-–]\s*(\d+\.\d+)/i);
    const points=headline.match(/\b(\d+)\s+(?:basis points|puntos b[aá]sicos)\b/i);
    if(range){
      // Compute endpoint changes as decimal integers at a common scale.
      const raw=range.slice(1);
      const places=Math.max(2,...raw.map(n=>n.split('.')[1].length));
      if(places<=6&&raw.every(n=>n.length<=12)){
        const [a,b,c,d]=raw.map(value=>{
          const [whole,fraction]=value.split('.');
          return Number(whole+fraction.padEnd(places,'0'));
        });
        if(a<=b && c<=d){
          fields.rangePct=raw.slice(0,2);
          fields.previousRangePct=raw.slice(2);
          fields.endpointDeltaBp=[(a-c)/10**(places-2),(b-d)/10**(places-2)];
          fields.deltaBp=a-c===b-d?fields.endpointDeltaBp[0]:null;
        }
      }
    }else if(points)fields.deltaBp=Number(points[1])*(action==='rates.cut'?-1:1);
    if(/\b(tres tipos|three rates)\b/i.test(headline)){
      fields.observations=['deposit','refinancing','marginal-lending'].map(series=>({series,level:null,deltaBp:fields.deltaBp??null}));
    }
  }
  if(['cpi','unemployment'].includes(action)&&['revised','released'].includes(stage)&&input.series&&input.period){
    const value=headline.match(/([+-]?\d+(?:\.\d+)?)\s*%/);
    if(value){
      fields.value=value[1];
      fields.unit=input.series.endsWith('-MOM')?'percent_mom':'percent';
    }
    const from=headline.match(/\bfrom\s+([+-]?\d+(?:\.\d+)?)\s*%/i);
    if(from&&stage==='revised')fields.priorVintage=from[1];
  }
  return fields;
}

export function editorialClaim(input,{profile=DEFAULT_PROFILE,lab=false}={}){
  const text=normalizeNewsText(input.title);
  const rule=matchEditorialRule(text);
  if(!rule)return null;
  const {classification,topicTags}=classifyNews({text:input.title,language:input.language});
  const [,action,initial]=rule;
  const topics=topicTags;
  const stage=stageOf(text,action,initial,classification.modality);
  const geo=geography(input,text,lab);
  return {
    methodVersion:EDITORIAL_METHOD,action,stage,topics:[...topics],geo,allowExactPoint:geo==='verified_point',
    btcScope:scopeOf(text,[...topics],input,profile),incidentVerified:false,independentOrigin:false,
    contextKey:stableHash(identity(input,action,text)),originId:input.originId||null,
    sourceRole:input.sourceRole,body:input.body||null,documentType:input.documentType||null,
    meetingId:input.meetingId||null,actId:input.actId||null,docketId:input.docketId||null,
    fileNumber:input.fileNumber||null,filer:input.filer||null,distributor:input.distributor||null,
    speakerCapacity:input.speakerCapacity||null,extraordinary:input.extraordinary===true,
    scheduledAt:input.scheduledAt||input.startsAt||null,effectiveAt:input.effectiveAt||null,
    period:input.period||null,series:input.series||null,jurisdiction:input.jurisdiction||null,
    languageStatus:classification.status,rule:action+'.'+stage,
    ...observations(input,action,stage)
  };
}

export function editorialTransition(input,claim,previous,{now=Date.now(),historical=false}={}){
  const seen=Date.parse(input.observedAt),published=Date.parse(input.publishedAt);
  if(!claim||!['press','authority','operator','issuer','regulator','calendar'].includes(input.sourceRole)||historical||input.admitted!==true||!input.sourceId||input.synthetic||input.provenance?.synthetic||
    input.stale||input.provenance?.stale||['demo','synthetic','fallback','seeded'].includes(input.dataMode)||
    !(published<=seen&&seen<=now&&now-published<=86400000)||claim.languageStatus!=='evaluated')return 'none';
  const {action,stage,btcScope}=claim;
  if(['opinion','mixed','prospective','proposed','announced','filed','published','request'].includes(stage)||
    action==='withdrawals.suspended'||input.ambiguousLocation)return 'none';
  if(action.startsWith('trading.')||action==='maintenance'){
    if(input.sourceRole!=='operator'||!['direct','scoped'].includes(btcScope))return 'none';
  }
  if(action==='redemptions.suspended'&&input.sourceRole!=='issuer')return 'none';
  if(input.channel==='rss' && (action.startsWith('trading.')||['maintenance','outage','redemptions.suspended'].includes(action)))return 'none';
  if(action.startsWith('rates.')&&!claim.countsAsRateDecision)return 'none';
  if(['rule.approved','enforcement'].includes(action)&&input.sourceRole!=='regulator')return 'none';
  if(['cpi','unemployment','meeting','executive_order','export_controls'].includes(action)&&
    !['authority','calendar','regulator'].includes(input.sourceRole))return 'none';
  if(previous?.rule===claim.rule&&previous.scheduledAt===claim.scheduledAt&&previous.value===claim.value&&
    (previous.deltaBp??null)===(claim.deltaBp??null) && JSON.stringify(previous.rangePct)===JSON.stringify(claim.rangePct))return 'none';
  if(['denied','revised','cancelled','corrected'].includes(stage))return previous?'correction':'none';
  if(stage==='rescheduled')return previous?'update':'agenda';
  if(['scheduled','postponed'].includes(stage))return 'agenda';
  if(['port.reopened','trading.resumed'].includes(action))return previous?'resolved':'none';
  return previous && !['scheduled','rescheduled','announced','postponed','proposed'].includes(previous.stage)?'update':'first';
}
