const APPLICATION_ENV_PREFIXES = ["AGENT_", "OGID_OPENCODE_", "STORAGE_", "RESEARCH_", "MCP_OPERATOR_", "NEWS_", "NEWSAPI_", "GNEWS_", "MEDIA_", "MEDIASTACK_", "GDELT_", "MARKET_", "TWELVE_", "TWELVEDATA_", "YOUTUBE_", "WATCHLIST_", "REFRESH_", "MANUAL_", "WS_", "IMPACT_", "ADMIN_", "AI_", "NVIDIA_", "LLAMACPP_", "AWARENESS_"];
const APPLICATION_ENV_KEYS = new Set(["PORT", "HOST", "LOG_LEVEL", "ALLOW_LOCAL_ADMIN", "ALLOW_LAN_ADMIN", "DISABLE_BACKGROUND_REFRESH", "OGID_CALCULATION_POLICY_FILE"]);

for (const key of Object.keys(process.env)) {
  if (APPLICATION_ENV_KEYS.has(key) || APPLICATION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete process.env[key];
}
process.env.NODE_ENV = "test";


const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const target = new URL(url instanceof Request ? url.url : String(url));
  if (["127.0.0.1", "localhost", "::1"].includes(target.hostname)) return nativeFetch(url, options);
  throw new Error(`external-http-disabled-in-tests:${target.hostname}`);
};
