// Keep only the current, already projected dashboard cut. Revisions and
// historical searches remain owned by the SQLite archive.
export function createStateManager(){
  let current={news:[],hotspots:[],countries:{},meta:{dataQuality:{},sourceMode:'unavailable'}};
  return {
    getSnapshot:()=>current,
    getMeta:()=>current.meta,
    updateIntel({news=[],riskResult,sourceMode='stored',meta={}}){
      current={news,hotspots:[],countries:riskResult?.countries||{},meta:{
        lastRefreshAt:meta.asOf,sourceMode,corpus:meta,dataQuality:{news:{mode:sourceMode}}
      }};
    }
  };
}
