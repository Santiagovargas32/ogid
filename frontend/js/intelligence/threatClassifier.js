function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderThreatClassifier({ data, rootId = "threat-classifier-body" }) {
  const root = document.getElementById(rootId);
  if (!root) {
    return () => {};
  }

  const render = (payload) => {
      const levelCounts = (payload.items || []).reduce((accumulator, item) => {
        const key = String(item.threatLevel || "low").toLowerCase();
        accumulator[key] = (accumulator[key] || 0) + 1;
        return accumulator;
      }, {});
      const topicCounts = (payload.items || []).reduce((accumulator, item) => {
        (item.topicTags || []).forEach((tag) => {
          accumulator[tag] = (accumulator[tag] || 0) + 1;
        });
        return accumulator;
      }, {});
      const topTopics = Object.entries(topicCounts).sort((a, b) => b[1] - a[1]).slice(0, 6);

      root.innerHTML = `
        <div class="intel-metric-row">
          <span>Critical</span><strong>${levelCounts.critical || 0}</strong>
        </div>
        <div class="intel-metric-row">
          <span>Elevated</span><strong>${levelCounts.elevated || 0}</strong>
        </div>
        <div class="intel-metric-row">
          <span>Monitoring</span><strong>${levelCounts.monitoring || 0}</strong>
        </div>
        <div class="intel-topic-list">
          ${topTopics.map(([tag, count]) => `<span class="driver-pill">${escapeHtml(tag)}:${count}</span>`).join("")}
        </div>
      `;
  };
  render(data);
}
