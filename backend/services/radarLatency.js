// Only first insertions from fully committed pages. Updates to a publisher's
// timestamp, repeated fetches and clock-only revalidation cannot move a sample.
export function cohortOf(prior,now,minimum) {
  if(!prior?.lastSuccessAt)return 'initial';
  return now-prior.lastSuccessAt>2*minimum?'recovery':'regular';
}

function distribution(values) {
  const ms=values.filter(x=>Number.isFinite(x)&&x>=0).sort((a,b)=>a-b);
  const at=q=>ms[Math.ceil(q*ms.length)-1]??null;
  return {n:ms.length,p50:at(.5),p95:at(.95)};
}
function summarize(rows) {
  const publication=distribution(rows.map(r=>r.publication));
  return {n:rows.length,publication,invalid:rows.length-publication.n,
    under15:rows.filter(r=>r.publication!=null&&r.publication<900000).length,
    overDay:rows.filter(r=>r.publication>86400000).length,
    commit:distribution(rows.map(r=>r.commit)),notice:distribution(rows.map(r=>r.notice)),
    panel:distribution(rows.map(r=>r.panel)),total:distribution(rows.map(r=>r.total))};
}
function cohorts(rows){
  const groups=Object.groupBy(rows,row=>row.cohort);
  return Object.fromEntries(['initial','regular','recovery'].map(name=>[name,summarize(groups[name]||[])]));
}
export class RadarLatency {
  constructor(now=Date.now){this.now=now;this.rows=new Map();}
  record(entries){
    for(const {id,source,cohort,published,received,committed} of entries){
      if(this.rows.has(id)||!Number.isFinite(received))continue;
      this.rows.set(id,{source,cohort,committed,commit:committed-received,
        publication:Number.isFinite(published)&&received>=published?received-published:null});
      if(this.rows.size>8192)this.rows.delete(this.rows.keys().next().value);
    }
    this.cached=null;
  }
  published(news,revision){
    const now=this.now();
    for(const item of news){
      const row=this.rows.get(item.id);
      if(!row||row.total!=null)continue;
      // A filtered article may first reach the panel on a later published cut.
      row.notice??=now-row.committed;
      row.revision=revision;
      this.cached=null;
    }
  }
  rendered(revision,ids){
    if(!Number.isSafeInteger(revision)||!Array.isArray(ids)||ids.length>100)return;
    const now=this.now();
    for(const id of ids){
      const row=this.rows.get(id);
      if(!row||row.revision!==revision||row.total!=null)continue;
      row.total=now-row.committed;
      row.panel=row.total-row.notice;
      this.cached=null;
    }
  }
  snapshot(){
    if(this.cached)return this.cached;
    const rows=[...this.rows.values()];
    return this.cached={...cohorts(rows),sources:Object.fromEntries(
      Object.entries(Object.groupBy(rows,r=>r.source)).map(([key,items])=>[key,cohorts(items)]))};
  }
}
