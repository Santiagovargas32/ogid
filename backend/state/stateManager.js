// Keep only the current, already projected dashboard cut. Revisions and
// historical searches remain owned by the SQLite archive.
export function createStateManager(){
  let current={awareness:{mode:'off',revision:0},news:[],hotspots:[],countries:{},meta:{dataQuality:{},sourceMode:'unavailable'}};
  return {
    getSnapshot:()=>current,
    getMeta:()=>current.meta,
    setAwareness(awareness){current={...current,awareness:{...awareness,situations:current.awareness.situations}};},
    setSituationRevision(sequence,admission){
      current={...current,awareness:{...current.awareness,situations:{sequence,admission}}};
    },
    updateIntel({news=[],riskResult,sourceMode='stored',meta={}}){
      current={awareness:current.awareness,news,hotspots:[],countries:riskResult?.countries||{},meta:{
        lastRefreshAt:meta.asOf,sourceMode,corpus:meta,dataQuality:{news:{mode:sourceMode}}
      }};
    }
  };
}
