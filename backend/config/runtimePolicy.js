// Application policy lives in code. Environment variables select deployment
// endpoints, credentials and access; tests and tools may pass explicit overrides.
import {NEWS_FRESHNESS_POLICY} from '../services/news/newsFreshness.js';
function freeze(value) {
  if(value && typeof value === "object") { for(const child of Object.values(value))freeze(child);Object.freeze(value); }
  return value;
}
export const RUNTIME_POLICY = freeze({
  refreshIntervalMs: 30000,
  watchlistCountries: [
    "US",
    "ES",
    "IL",
    "IR",
    "RU",
    "CN",
    "UA",
    "TW",
    "KP",
    "KR",
    "IN",
    "PK",
    "TR",
    "SY",
    "IQ",
    "YE",
    "SD",
    "VE",
    "CO"
  ],
  wsHeartbeatMs: 15000,
  wsTransportLimits: {
    maxMessageBytes: 65536,
    maxBufferedBytes: 262144,
    maxQueueBytes: 262144,
    maxQueueItems: 64,
    slowClientMs: 10000,
    closeGraceMs: 5000
  },
  manualRefresh: {
    cooldownMs: 120000,
    perClientWindowMs: 900000,
    perClientMax: 3
  },
  news: {
    query: "geopolitics OR conflict OR sanctions OR military",
    language: "en",
    pageSize: 50,
    timeoutMs: 9000,
    intervalMs: 60000,
    backoffMaxMs: 300000,
    analyzeLimit: 3000,
    displayLimit: 100,
    projectionIntervalMs: 60000,
    rssPollIntervalMs: 60000,
    rssFeedsPerCycle: 18,
    freshnessMs: NEWS_FRESHNESS_POLICY.publicationMs,
    acquisitionFreshnessMs: NEWS_FRESHNESS_POLICY.acquisitionMs,
    dayTimeZone: "Europe/Madrid",
    candidateWindowHours: 48,
    maxPerSource: 3,
    maxSimilarHeadline: 1,
    rssAggregateIntervalMs: 30000,
    rssAggregateFeedsPerRun: 18,
    rssAggregateMaxItems: 900,
    rssPipelineMode: "canonical",
    rssGlobalConcurrency: 4,
    rssHostConcurrency: 1,
    rssCycleDeadlineMs: 25000,
    rssMaxResponseBytes: 2000000,
    rssMaxItemsPerFeed: 200,
    sourceAllowlist: [],
    domainAllowlist: [],
    retentionDays: 365,
    intervalByBandMs: {
      GREEN: 600000,
      YELLOW: 1200000,
      RED: 2700000,
      CRITICAL: 7200000
    },
    pageSizeByBand: {
      GREEN: 100,
      YELLOW: 75,
      RED: 40,
      CRITICAL: 20
    }
  },
  awareness: {
    timeoutMs: 9000,
    globalConcurrency: 2,
    hostConcurrency: 1,
    persistent403Threshold: 2,
    forbiddenCooldownMs: 3600000
  },
  apiLimits: {
    newsapiDailyLimit: 100,
    newsapiDailyBudget: 90,
    gnewsDailyLimit: 100,
    gnewsDailyBudget: 90,
    mediastackMonthlyLimit: 100,
    mediastackMonthlyBudget: 80,
    rssDailyLimit: null,
    rssDailyBudget: null,
    gdeltDailyLimit: null,
    gdeltDailyBudget: null,
  },
  storage: {
    enabled: true,
    businessEnabled: true,
    requireImport: false,
    maxInFlight: 8,
    maxCpuInFlight: 1,
    queueMaxItems: 128,
    queueMaxBytes: 33554432,
    maxCommandBytes: 8388608,
    timeoutMs: 30000,
    queueTimeoutMs: 90000,
    startupTimeoutMs: 300000,
    shutdownTimeoutMs: 300000,
    busyTimeoutMs: 2000,
    providerTimeoutMs: 280000,
    diagnosticsIntervalMs: 300000,
    readPageRows: 128,
    readPageBytes: 1048576,
    commitBatchRows: 10,
    commitBatchBytes: 131072,
    acquisitionWriteBytesPerSecond: 1048576,
    acquisitionWriteBurstBytes: 524288,
    commitBatchMs: 100,
    maintenancePageMs: 100,
    maintenanceIdlePollMs: 25,
    maintenanceIntervalMs: 1000,
    maintenanceTimeoutMs: 300000,
    generationLab: {
      timeoutMs: 30000, pagesPerStep: 64, stepDelayMs: 4, dailyMs: 86400000,
      manifestBytes: 65536, tmpfs: {quotaBytes: 256 * 2**20, floorBytes: 3 * 2**30, intervalMs: 1000}
    },
    checkpointSoftBytes: 4194304,
    checkpointHardBytes: 134217728,
    volumeBudget: {
      SSD: {quotaBytes: 4 * 2**30, floorBytes: 20 * 2**30, intervalMs: 1000},
      HDD: {quotaBytes: 40 * 2**30, floorBytes: 50 * 2**30, intervalMs: 5000},
      archiveMount: '/srv/bitcoin', archiveDirectory: 'ogid/radar',
      warningPercent: 75, pausePercent: 90, staleMs: 10000, probeTimeoutMs: 2000,
      recoveryBytes: 32 * 2**20, batchBytes: 16 * 2**20, scratchBytes: 8 * 2**20
    },
    resourcePressure: {
      sampleIntervalMs: 1000,
      staleMs: 10000,
      badSamples: 3,
      lowAvailableBytes: 1073741824,
      criticalAvailableBytes: 536870912,
      memoryFull: 5,
      ioFull: 20,
      criticalMemoryFull: 10,
      criticalIoFull: 50,
      resumeAvailableBytes: 1610612736,
      resumeMemoryFull: 1,
      resumeIoFull: 5,
      recoveryMs: 30000
    },
    commandTimeouts: {
      "domain.call:awareness:getSnapshot": 90000,
      "rss.fetch": 90000,
      "news.collect": 180000,
      "news.supplemental": 180000,
      "domain.configure": 300000,
      "domain.call:news:getProjection": 90000,
      "domain.call:news:getFeed": 90000,
      "domain.call:news:getLiveFeed": 90000,
      "domain.call:news:search": 90000,
      "domain.call:news:getItem": 90000,
      "domain.call:news:getHistory": 90000,
      "domain.call:map:getLayerBundle": 180000,
      "domain.call:map:getConfig": 180000
    },
    networkTimeoutMs: 180000
  }
});
