import { parseCountries, parsePositiveInt } from "../utils/filters.js";
import { computeCountryInstability } from "../services/intel/countryInstabilityService.js";

function mapResponse(data) {
  return {
    ok: true,
    data
  };
}

function filterRankedCountries(ranking = [], countries = []) {
  if (!countries.length) {
    return ranking;
  }
  const set = new Set(countries);
  return ranking.filter((item) => set.has(item.iso2));
}

export async function getCountryInstability(req, res) {
  const config = res.app.locals.config;
  const aggregator = res.app.locals.business.news;
  const countries = req.query.countries ? parseCountries(req.query.countries, config.watchlistCountries || []) : [];
  const aggregateNews = await aggregator.getFeed({
    force: req.query.force === "1" || req.query.force === "true",
    countries,
    limit: 250
  });
  const snapshot = res.app.locals.stateManager.getSnapshot();
  const result = computeCountryInstability({ snapshot, aggregateNews });
  const ranking = filterRankedCountries(result.ranking, countries);
  res.json(
    mapResponse({
      generatedAt: result.generatedAt,
      ranking,
      countries: Object.fromEntries(ranking.map((item) => [item.iso2, result.countries[item.iso2]]))
    })
  );
}

export async function getHotspotsV2(req, res) {
  const config = res.app.locals.config;
  const aggregator = res.app.locals.business.news;
  const countries = req.query.countries ? parseCountries(req.query.countries, config.watchlistCountries || []) : [];
  const aggregateNews = await aggregator.getFeed({
    force: req.query.force === "1" || req.query.force === "true",
    countries,
    limit: 300
  });
  const snapshot = res.app.locals.stateManager.getSnapshot();
  // Country mentions and centroids are not event coordinates.
  res.json(mapResponse({generatedAt:aggregateNews.generatedAt,hotspots:snapshot.hotspots,eventCount:0}));
}

export async function getIntelAnomalies(req, res) {
  const signalCorrelator = res.app.locals.signalCorrelator;
  res.json(
    mapResponse(
      signalCorrelator.getAnomalies({
        activeWindowHours: parsePositiveInt(req.query.activeWindowHours, 2, { min: 1, max: 48 }),
        baselineDays: parsePositiveInt(req.query.baselineDays, 7, { min: 1, max: 30 })
      })
    )
  );
}
