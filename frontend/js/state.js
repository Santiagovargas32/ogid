const appState = {
  meta: {
    initializedAt: null,
    lastRefreshAt: null,
    refreshIntervalMs: 30_000,
    sourceMode: "initializing",
    sourceMeta: {},
    dataQuality: {},
    refreshStatus: {
      inProgress: false,
      lastTrigger: "initializing",
      lastRequestedAt: null,
      lastCompletedAt: null,
      lastDurationMs: null,
      lastRefreshId: null
    }
  },
  news: [],
  countries: {},
  hotspots: [],
  mapAssets: {
    generatedAt: null,
    staticPoints: [],
    movingSeeds: [],
    meta: {
      generatedAt: null,
      rssGeneratedAt: null,
      corpusSize: 0,
      matchedAssets: 0,
      statusCounts: {
        confirmed: 0,
        "country-inferred": 0,
        seeded: 0
      }
    }
  },
  insights: []
};

const subscribers = new Set();

function notify() {
  const snapshot = structuredClone(appState);
  for (const subscriber of subscribers) {
    subscriber(snapshot);
  }
}

function applyPayload(payload = {}) {
  if (payload.meta) {
    appState.meta = payload.meta;
  }
  if (Array.isArray(payload.news)) {
    appState.news = payload.news;
  }
  if (payload.countries && typeof payload.countries === "object") {
    appState.countries = payload.countries;
  }
  if (Array.isArray(payload.hotspots)) {
    appState.hotspots = payload.hotspots;
  }
  if (payload.mapAssets && typeof payload.mapAssets === "object") {
    appState.mapAssets = payload.mapAssets;
  }
  if (Array.isArray(payload.insights)) {
    appState.insights = payload.insights;
  }
}

export function subscribe(listener) {
  subscribers.add(listener);
  listener(structuredClone(appState));
  return () => subscribers.delete(listener);
}

export function getState() {
  return structuredClone(appState);
}

export function setSnapshot(snapshot) {
  applyPayload(snapshot);
  notify();
}

export function applyUpdate(update) {
  applyPayload(update);
  notify();
}
