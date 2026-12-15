import test from "node:test";
import assert from "node:assert/strict";
import apiQuotaTracker from "../services/admin/apiQuotaTrackerService.js";

test("api quota tracker computes effective remaining using env + headers", () => {
  apiQuotaTracker.reset({
    newsapiDailyLimit: 5,
    newsapiDailyBudget: 4,
    gnewsDailyLimit: 5,
    mediastackDailyLimit: 5,
  });

  apiQuotaTracker.recordCall("newsapi", {
    status: "success",
    headers: {
      "x-ratelimit-limit": "20",
      "x-ratelimit-remaining": "3"
    }
  });

  const snapshot = apiQuotaTracker.getProviderSnapshot("newsapi");
  assert.equal(snapshot.calls24h, 1);
  assert.equal(snapshot.success24h, 1);
  assert.equal(snapshot.configuredLimit, 5);
  assert.equal(snapshot.hardDailyLimit, 5);
  assert.equal(snapshot.budgetDailyLimit, 4);
  assert.equal(snapshot.headerLimit, 20);
  assert.equal(snapshot.headerRemaining, 3);
  assert.equal(snapshot.effectiveRemaining, 3);
  assert.equal(snapshot.hardRemainingDay, 4);
  assert.equal(snapshot.budgetRemainingDay, 3);
  assert.equal(snapshot.operationalStatus, "within-budget");
  assert.equal(snapshot.exhausted, false);
});

test("api quota tracker tracks editorial batch units and keeps daily and minute remaining separate", () => {
  apiQuotaTracker.reset({
    newsapiDailyLimit: 800,
    newsapiDailyBudget: 600,
    newsapiMinuteLimit: 8,
    gnewsDailyLimit: 4,
    gnewsDailyBudget: 3
  });

  apiQuotaTracker.recordCall("newsapi", {
    status: "success",
    headers: {
      "api-credits-used": "7",
      "api-credits-left": "1"
    },
    units: 7
  });
  apiQuotaTracker.recordCall("gnews", { status: "success", units: 2 });

  const newsapiSnapshot = apiQuotaTracker.getProviderSnapshot("newsapi");
  const gnewsSnapshot = apiQuotaTracker.getProviderSnapshot("gnews");
  assert.equal(newsapiSnapshot.calls24h, 1);
  assert.equal(newsapiSnapshot.callsMinute, 1);
  assert.equal(newsapiSnapshot.success24h, 1);
  assert.equal(newsapiSnapshot.units24h, 7);
  assert.equal(newsapiSnapshot.unitsMinute, 7);
  assert.equal(newsapiSnapshot.configuredMinuteLimit, 8);
  assert.equal(newsapiSnapshot.hardDailyLimit, 800);
  assert.equal(newsapiSnapshot.budgetDailyLimit, 600);
  assert.equal(newsapiSnapshot.hardMinuteLimit, 8);
  assert.equal(newsapiSnapshot.budgetMinuteLimit, null);
  assert.equal(newsapiSnapshot.apiCreditsLeft, 1);
  assert.equal(newsapiSnapshot.effectiveRemainingMinute, 1);
  assert.equal(newsapiSnapshot.effectiveRemainingDay, 593);
  assert.equal(newsapiSnapshot.effectiveRemaining, 1);
  assert.equal(newsapiSnapshot.operationalStatus, "budget-near-limit");
  assert.equal(gnewsSnapshot.calls24h, 1);
  assert.equal(gnewsSnapshot.success24h, 1);
  assert.equal(gnewsSnapshot.units24h, 2);
  assert.equal(gnewsSnapshot.hardRemainingDay, 2);
  assert.equal(gnewsSnapshot.budgetRemainingDay, 1);
  assert.equal(gnewsSnapshot.effectiveRemaining, 1);
});

test("api quota tracker purges events older than 24h", () => {
  apiQuotaTracker.reset({
    newsapiDailyLimit: 100,
    gnewsDailyLimit: 100,
    mediastackDailyLimit: 100,
  });

  const oldTimestamp = Date.now() - 25 * 60 * 60 * 1_000;
  apiQuotaTracker.recordCall("gnews", { status: "success", timestamp: oldTimestamp });
  apiQuotaTracker.recordCall("gnews", { status: "success", timestamp: Date.now() });

  const snapshot = apiQuotaTracker.getProviderSnapshot("gnews");
  assert.equal(snapshot.calls24h, 1);
  assert.equal(snapshot.success24h, 1);
});
