import {fileURLToPath} from 'node:url';
import {projectLegacyRssFeeds} from './services/news/newsSourceCatalog.js';

export const radarDatabase=fileURLToPath(new URL('./data/sqlite/radar.sqlite',import.meta.url));
const direct=new Set(['rss-un-news-global','rss-bbc-world','rss-guardian-world','rss-al-jazeera',
  'rss-france24-world','rss-dw-world','rss-euronews-world']);

// Only the ordinary CLI can opt in. Never take a URL or a legacy DB from the UI.
export function localRadar(env) {
  if(env.OGID_RADAR_RSS!=='1' || env.NODE_ENV==='test')return {};
  if(env.STORAGE_DB_PATH && fileURLToPath(new URL(env.STORAGE_DB_PATH,import.meta.url))!==radarDatabase)
    throw Error('OGID_RADAR_RSS requires data/sqlite/radar.sqlite');
  const rssFeeds=projectLegacyRssFeeds().filter(feed=>direct.has(feed.sourceId) &&
    !feed.disabled && !feed.generated && feed.url.startsWith('https://'));
  if(!rssFeeds.length)throw Error('No direct RSS sources available');
  return {
    storage:{databasePath:radarDatabase,localRadar:true},
    news:{providers:['rss'],allowSyntheticFallback:false,rssFeeds,directRssOnly:true,rssAggregateIntervalMs:0,rssFeedsPerCycle:3,
      rssGlobalConcurrency:2,rollingFeedHours:24,intervalMs:120000},
    backupRadar:env.OGID_RADAR_HDD==='1',archiveUUID:env.OGID_RADAR_HDD_UUID
  };
}
