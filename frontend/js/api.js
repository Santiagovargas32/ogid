const scenario = new URLSearchParams(location.search).get("escenario");
export const demo = document.querySelector("[data-laboratory]") !== null;
export async function request(path, signal) {
  const response = await fetch(path, {signal, cache:"no-store", redirect:"error", credentials:"omit"});
  if (!response.ok) throw Error("HTTP " + response.status);
  const {ok, data} = await response.json();
  if (!ok) throw Error("Data unavailable");
  return data;
}
export const api = {
  getSituations: (signal,profile='all') => request('/api/situations?limit=50&maxBytes=196608'+(profile==='all'?'':'&profile='+encodeURIComponent(profile)),signal),
  getRevisions: (id,signal) => request('/api/situations/'+encodeURIComponent(id)+'/revisions?limit=20',signal),
  getSituationStatus: signal => request('/api/situations/status',signal),
  getAwarenessSnapshot: signal => request('/api/intel/awareness-snapshot?domain=geopolitical,security&limit=100',signal),
  getAdminNewsRaw: input => request("/api/admin/news-raw?" + new URLSearchParams(input)),
  getLimits: () => request("/api/admin/api-limits"),
  getHealth: signal => request("/api/health", signal),
  getNews: signal => request(demo ? "/api/demo/news" + (scenario === "mapa" ? "?escenario=mapa" : "") : "/api/intel/news", signal)
};
