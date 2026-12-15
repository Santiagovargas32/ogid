function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderWorldBrief({ data, rootId = "world-brief-body" }) {
  const root = document.getElementById(rootId);
  if (!root) {
    return () => {};
  }

  const render = ({ news, hotspots }) => {
      const topHotspot = hotspots.hotspots?.[0];
      const topNews = (news.items || []).slice(0, 3);

      root.innerHTML = `
        <div class="intel-card-body">
          <p class="intel-brief-summary">
            ${topHotspot ? `${escapeHtml(topHotspot.country)} leads escalation monitoring with hotspot score ${Number(topHotspot.hotspotScore || 0).toFixed(1)}.` : "No escalation data available."}
          </p>
          ${topNews
            .map(
              (item) => `
                <article class="intel-brief-item">
                  <strong>${escapeHtml(item.title || "Headline")}</strong>
                  <div class="small text-light-emphasis">${escapeHtml(item.sourceName || "Source")} | ${escapeHtml(item.threatLevel || "Unrated")}</div>
                  <div class="small text-light-emphasis mt-1">${escapeHtml(item.excerpt || item.summary || "")}</div>
                </article>
              `
            )
            .join("")}
        </div>
      `;
  };
  render(data);
}
