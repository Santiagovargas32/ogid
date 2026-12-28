export function createBusinessAdapters(manager, {context=()=>undefined,onCommit=()=>{}}={}) {
  const call=(service,method,args=[],options={})=>manager.request("domain.call",{service,method,args,...(options.context?{context:context()}: {})},{timeoutMs:options.timeoutMs,signal:options.signal,requestId:options.requestId});
  const proxy=(service,methods,options={})=>Object.fromEntries(methods.map(method=>[method,(...args)=>call(service,method,args,options)]));
  const news=proxy("news",["search","getItem","getHistory","coverage","recordContext","getFeed","getLiveFeed","enrichEditorialPage","sourceAssessments","sourceAssessment","sourceCoverage","sourceDossiers","sourceDossier","sourceDossierDrafts","sourceDossierDraft","comparisons","comparison","comparisonClaim","comparisonChanges"]);
  for(const method of ['proposeSourceDossier','reviewSourceDossier'])news[method]=input=>call('news',method,[input],{requestId:input.requestId});
  news.importSourceAssessments=input=>call('news','importSourceAssessments',[input],{requestId:input.requestId});
  news.reviewComparison=input=>call('news','reviewComparison',[input],{requestId:input.requestId});
  news.getProjection=(input)=>call("news","getProjection",[input],{context:true});
  news.recordContext=snapshot=>call("news","recordContext",[{meta:{lastRefreshAt:snapshot.meta?.lastRefreshAt,dataQuality:snapshot.meta?.dataQuality},countries:snapshot.countries}]);
  news.ingest = async (...args) => {
    const result = await call('news','ingest',args);
    await onCommit(result);
    return result;
  };
  return {
    news,
    situations: proxy('situations',['list','detail','changes','revisions','status','review','processPage','syncRadar']),
    awareness: proxy('awareness',['getSnapshot','reconcile','parseSource','setSourceStale'])
  };
}
