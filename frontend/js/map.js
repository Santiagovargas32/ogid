const LEVEL_COLORS = {
  Critical: "#ff4d4f",
  Elevated: "#ff8c42",
  Monitoring: "#f4c542",
  Stable: "#38c172"
};

const EVENT_COLOR = "#d9dddf";
function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function getLevelColor(level = "Stable") {
  return LEVEL_COLORS[level] || LEVEL_COLORS.Stable;
}

export class HotspotMap {
  constructor(elementId, select, baseStatus) {
    this.elementId = elementId;
    this.select = select;
    this.baseStatus = baseStatus;
    this.map = null;
    this.baseLayer = null;
    this.hotspotLayer = null;
    this.legendElement = null;
    this.controlsElement = null;
    this.resizeObserver = null;
    this.visibility = {
      hotspots: true,
      newsSignals: true,
    };
    this.handleResize = () => {
      this.map?.invalidateSize?.(false);
    };
    this.handleControlsClick = (event) => {
      const trigger = event.target.closest("[data-map-toggle]");
      if (!trigger) {
        return;
      }

      const key = trigger.dataset.mapToggle;
      if (!Object.prototype.hasOwnProperty.call(this.visibility, key)) {
        return;
      }

      this.visibility[key] = !this.visibility[key];
      this.renderControls();
      this.updateArea();
      this.controlsElement.querySelector('[data-map-toggle="' + key + '"]').focus({preventScroll:true});
    };
  }

  init() {
    const mapContainer = document.getElementById(this.elementId);
    if (!mapContainer) {
      return;
    }

    this.map = L.map(this.elementId, {
      zoomControl: true,
      zoomAnimation: !matchMedia("(prefers-reduced-motion: reduce)").matches,
      minZoom: 2,
      maxZoom: 9,
      worldCopyJump: true,
      zoomSnap: 0.5
    }).setView([20, 5], 2);


    this.markers = new Map();
    this.map.attributionControl.addAttribution("Made with Natural Earth · 1:110m");
    this.loadBase();
    this.hotspotLayer = L.layerGroup().addTo(this.map);

    this.ensureControls();
    this.ensureLegend();
    this.renderControls();
    this.renderLegend();


    L.DomEvent.disableClickPropagation(this.controlsElement);
    this.map.on("moveend", () => this.updateArea());
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => {
        this.map?.invalidateSize?.(false);
      });
      this.resizeObserver.observe(mapContainer);
    }

    window.addEventListener("resize", this.handleResize);
    window.setTimeout(() => this.map?.invalidateSize?.(false), 80);
  }

  destroy() {
    window.removeEventListener("resize", this.handleResize);
    this.controlsElement?.removeEventListener("click", this.handleControlsClick);
    this.resizeObserver?.disconnect?.();
    this.resizeObserver = null;
    this.map?.remove?.();
    this.map = null;
  }

  ensureControls() {
    const mapContainer = document.getElementById(this.elementId);
    if (!mapContainer) {
      return;
    }

    let controls = mapContainer.querySelector(".map-overlay-controls");
    if (!controls) {
      controls = document.createElement("div");
      controls.className = "map-overlay-controls";
      controls.addEventListener("click", this.handleControlsClick);
      mapContainer.appendChild(controls);
    }

    this.controlsElement = controls;
  }

  ensureLegend() {
    const mapContainer = document.getElementById(this.elementId);
    if (!mapContainer) {
      return;
    }

    let legend = mapContainer.querySelector(".map-legend-floating");
    if (!legend) {
      legend = document.createElement("div");
      legend.className = "map-legend map-legend-floating";
      mapContainer.appendChild(legend);
    }

    this.legendElement = legend;
  }

  renderControls() {
    if (!this.controlsElement) {
      return;
    }

    const toggleButton = (key, label) => `
      <button
        type="button"
        class="map-overlay-chip ${this.visibility[key] ? "active" : "muted"}"
        data-map-toggle="${key}" aria-pressed="${this.visibility[key]}"
      >
        ${escapeHtml(label)}
      </button>
    `;

    this.controlsElement.innerHTML = `
      <div class="map-overlay-heading">Overlays</div>
      <div class="map-overlay-chip-row">
        ${toggleButton("hotspots", "Hotspots")}
        ${toggleButton("newsSignals", "News Signals")}
      </div>
    `;
  }

  renderLegend() {
    if (!this.legendElement) {
      return;
    }

    this.legendElement.innerHTML = `
      <div class="map-legend-heading">Operational Layers</div>
      <div class="map-legend-items">
        <span class="map-legend-pill"><span class="map-legend-swatch hotspot"></span>Hotspots</span>
        <span class="map-legend-pill"><span class="map-legend-swatch signal"></span>News Signals</span>
      </div>`;
  }

  async loadBase() {
    try {
      const response = await fetch("/vendor/countries-110m.json", {redirect: "error", credentials: "omit"});
      if (!response.ok) throw Error("Map unavailable");
      const topology = await response.json();
      const countries = topojson.feature(topology, topology.objects.countries);
      if (!this.map) return;
      this.baseLayer = L.geoJSON(countries, {
        interactive: false, pane: "tilePane", style: {
          color: "#42494e", weight: 0.75, fillColor: "#202529", fillOpacity: 1
        }
      }).addTo(this.map);
      this.baseStatus(true);
    } catch {
      this.baseStatus(false);
    }
  }

  render(articles, selected) {
    if (!this.map) return;
    this.groups = new Map();
    for (const {place} of articles) {
      if (place?.precision !== "exercise-point" || !place.evidence ||
          !Number.isFinite(place.lat) || !Number.isFinite(place.lng) ||
          Math.abs(place.lat)>90 || Math.abs(place.lng)>180) continue;
      const group = this.groups.get(place.id) || {place, count: 0};
      group.count++;
      this.groups.set(place.id, group);
    }
    this.selected = selected;
    if (!this.lastFitSignature && this.groups.size) {
      const bounds = L.latLngBounds([...this.groups.values()].map(({place}) => [place.lat, place.lng]));
      this.map.fitBounds(bounds, {padding:[45,65], maxZoom:4, animate:false});
      this.lastFitSignature = true;
    }
    this.updateArea();
  }

  updateArea() {
    if (!this.groups) return;
    // The entire local cut fits in a single page. Viewport changes only
    // change the visible layers, never the canonical query or acquisition.
    const bounds = this.map.getBounds().pad(0.1);
    for (const [id, marker] of this.markers) {
      if (this.groups.has(id) && bounds.contains(marker.getLatLng())) continue;
      this.hotspotLayer.removeLayer(marker);
      this.markers.delete(id);
    }
    for (const [id, {place, count}] of this.groups) {
      const location = [place.lat, place.lng];
      const cluster = count > 1;
      if (!bounds.contains(location)) continue;
      let marker = this.markers.get(id);
      if (!(cluster ? this.visibility.hotspots : this.visibility.newsSignals)) {
        if (marker) this.hotspotLayer.removeLayer(marker);
        this.markers.delete(id);
        continue;
      }
      if (!marker) {
        marker = L.circleMarker(location).addTo(this.hotspotLayer);
        this.markers.set(id, marker);
        const choose = () => this.select(id);
        marker.on("click", choose);
        const el = marker.getElement();
        el.dataset.place = id;
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
        el.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            choose();
          }
        });
      }
      const label = place.name + " · " + count + " · " + place.evidence;
      marker.bindTooltip(escapeHtml(label));
      marker.getElement().setAttribute("aria-label", label);
      marker.getElement().setAttribute("aria-pressed", String(this.selected === id));
      marker.setRadius(this.selected === id ? 13 : cluster ? 10 : 7);
      marker.setStyle({
        color: this.selected === id ? "#fff" : "#101214", weight: this.selected === id ? 3 : 1,
        fillColor: cluster ? LEVEL_COLORS.Critical : EVENT_COLOR, fillOpacity: 0.92
      });
    }
  }

  highlight(place) {
    if (!this.map) return;
    if (!this.groups?.has(place?.id)) {
      this.selected = null;
      this.updateArea();
      return;
    }
    this.selected = place.id;
    this.map.panInside([place.lat, place.lng], {padding: [35,35], animate:false});
    this.updateArea();
  }
}
