import {regionalFeeds} from './services/news/regionalFeeds.js';
import {fileURLToPath} from 'node:url';
import {dashboardLanOptions} from './dashboardLan.js';
import {projectLegacyRssFeeds} from './services/news/newsSourceCatalog.js';

export const radarDatabase=fileURLToPath(new URL('./data/sqlite/radar.sqlite',import.meta.url));
// Direct news feeds from the December inventory. Defense releases are
// polled exclusively by Awareness. CNN and Politico failed validation.
// Financial feeds, the 16 Google URLs and generated searches stay out.
const direct=new Set([
  'un-news-global','bbc-world','guardian-world','al-jazeera','france24-world','dw-world','euronews-world',
  'un-press','iaea-top-news','defense-news','the-diplomat','foreign-policy','war-on-the-rocks',
  'atlantic-council','modern-war-institute','military-times','breaking-defense','defense-one','usni-news',
  'new-york-times-world','washington-post-world','sky-news-world','financial-times-world','independent-world',
  'fox-world','abc-international','cbs-world','nbc-world','npr-world','kyiv-independent','gcaptain',
  'us-defense-contracts','eia-today-in-energy','eia-press-releases','eu-sanctions-guidance',
  'cisa-advisories','cisa-news','bis-federal-register','eu-council-press-releases','uk-ministry-of-defence',
  'bellingcat','chatham-house','small-wars-journal','arms-control-association','international-crisis-group'
].map(id=>'rss-'+id));

// Use the validated HTTPS destinations without changing historical identities.
const endpoints=new Map([
  ['rss-small-wars-journal','https://smallwarsjournal.com/feed/'],
  ['rss-defense-news','https://www.defensenews.com/feed/'],
  ['rss-military-times','https://www.militarytimes.com/feed/'],
  ['rss-abc-international','https://abcnews.com/abcnews/internationalheadlines'],
  ['rss-nbc-world','https://feeds.nbcnews.com/nbcnews/public/world'],
  ['rss-washington-post-world','https://feeds.washingtonpost.com/rss/world']
]);
// Only the ordinary CLI can opt in. Never take a URL or a legacy DB from the UI.
export function localRadar(env) {
  if(env.OGID_RADAR_RSS!=='1' || env.NODE_ENV==='test')return {};
  if(env.STORAGE_DB_PATH && fileURLToPath(new URL(env.STORAGE_DB_PATH,import.meta.url))!==radarDatabase)
    throw Error('OGID_RADAR_RSS requires data/sqlite/radar.sqlite');
  const rssFeeds=projectLegacyRssFeeds().filter(feed=>direct.has(feed.sourceId) &&
    !feed.disabled && !feed.generated && feed.role!=='discovery' && !feed.queryProvider)
    .map(feed=>({...feed,url:endpoints.get(feed.sourceId)??feed.url,
      ...(feed.role==='official' && !['rss-un-news-global','rss-un-press'].includes(feed.sourceId)
        ?{minPollIntervalMs:3600000}:{})}))
    .filter(feed=>feed.url.startsWith('https://') && new URL(feed.url).hostname!=='news.google.com');
  rssFeeds.push(...regionalFeeds(env.OGID_RADAR_REGIONS));
  if(!rssFeeds.length)throw Error('No direct RSS sources available');
  return {
    lan:dashboardLanOptions(env),
    watchlistCountries:[],
    awareness:{mode:env.OGID_RADAR_AWARENESS==='1'?'shadow':'off',
      macroShadow:env.OGID_RADAR_MACRO_SHADOW==='1'},
    storage:{databasePath:radarDatabase,localRadar:true},
    news:{providers:['rss'],allowSyntheticFallback:false,rssFeeds,directRssOnly:true,rssAggregateIntervalMs:0,rssFeedsPerCycle:5,
      rssGlobalConcurrency:2,rssHostConcurrency:1,rssMaxResponseBytes:4000000,
      rollingFeedHours:24,candidateWindowHours:24,lightRadar:true,intervalMs:120000},
    worldHistory:env.OGID_RADAR_HISTORY==='1',
    backupRadar:env.OGID_RADAR_HDD==='1',archiveUUID:env.OGID_RADAR_HDD_UUID
  };
}
