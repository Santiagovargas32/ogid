import {countryNumbers,unwrapCountries} from "./radarCountries.js";
const ISO = new Map(Object.entries(countryNumbers).map(([code,id])=>[id,code]));

const regionNames = new Intl.DisplayNames(["es"], {type:"region"});
const LAND = {color:"#42494e", weight:0.75, fillColor:"#202529", fillOpacity:1};

const EVENT_COLOR = "#d9dddf";
function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export class HotspotMap {
  constructor(elementId, select, baseStatus, {demo,selectCountry}) {
    this.demo = demo;
    this.selectCountry = selectCountry;
    this.mentions = new Map();
    this.selectedCountries = new Set();
    this.elementId = elementId;
    this.select = select;
    this.baseStatus = baseStatus;
    this.map = null;
    this.baseLayer = null;
    this.hotspotLayer = null;
    this.legendElement = null;
    this.controlsElement = null;
    this.resizeObserver = null;
    this.visibility = demo ? {hotspots:true, newsSignals:true} : {mentions:true, points:true};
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
      this.paintMentions();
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
      minZoom: 0,
      maxZoom: 9,
      worldCopyJump: true,
      zoomSnap: 0.5
    }).setView([20, 5], 2);
    if (!this.demo) this.map.fitBounds([[-58,-175],[78,178]], {animate:false});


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
      <div class="map-overlay-heading">Capas</div>
      <div class="map-overlay-chip-row">
        ${this.demo ? toggleButton("hotspots","Hotspots") + toggleButton("newsSignals","News Signals")
          : toggleButton("mentions","Menciones") + toggleButton("points","Puntos verificados")}
      </div>
    `;
  }

  renderLegend() {
    if (!this.legendElement) {
      return;
    }

    if (!this.demo) {
      this.legendElement.innerHTML = `
        <div class="map-legend-heading">Pulsa un país para filtrar</div>
        <button class="filter-chip" type="button" data-unlocated hidden></button>
        <div class="map-legend-items">
          <span class="map-legend-pill"><span class="map-legend-swatch mentions"></span>Menciones · 1 / 4 / 10+</span>
          <span class="map-legend-pill"><span class="map-legend-swatch selected"></span>Filtro activo</span>
          <span class="map-legend-pill"><span class="map-legend-swatch signal"></span>Ubicación verificada</span>
        </div>`;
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
      const countries = unwrapCountries(topojson.feature(topology, topology.objects.countries));
      if (!this.map) return;
      this.baseLayer = L.geoJSON(countries, {interactive:!this.demo,style:LAND,smoothFactor:0.3}).addTo(this.map);
      if (!this.demo) this.baseLayer.eachLayer(layer=>{
        const code = ISO.get(Number(layer.feature.id));
        const el = layer.getElement();
        el.classList.remove("leaflet-interactive");
        if (!code) return;
        const choose = () => {
          if (this.visibility.mentions && this.mentions.has(code)) this.selectCountry(code);
        };
        layer.on("click", choose);
        el.addEventListener("keydown", event=>{
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) choose();
        });
      });
      this.paintMentions();
      this.baseStatus(true);
    } catch {
      this.baseStatus(false);
    }
  }

  setMentions(articles, countries) {
    if (this.demo) return;
    const button=this.legendElement?.querySelector('[data-unlocated]');
    if(button){
      const ids=new Set(articles.filter(row=>['global','unknown','jurisdiction','area'].includes(row.editorial?.geo))
        .map(row=>row.caseId||row.id));
      button.hidden=ids.size===0;
      button.textContent=ids.size+' sin punto · Ver feed';
      button.onclick=()=>document.getElementById('news-profile')?.focus();
    }
    this.selectedCountries = countries;
    this.mentions.clear();
    for (const article of articles) {
      for (const iso of new Set(article.countryMentions)) {
        this.mentions.set(iso, (this.mentions.get(iso) || 0) + 1);
      }
    }
    this.paintMentions();
  }

  paintMentions() {
    if (this.demo) return;
    this.baseLayer?.eachLayer(layer=>{
      const code = ISO.get(Number(layer.feature.id));
      if (!code) return;
      const count = this.visibility.mentions && this.mentions.get(code);
      const el = layer.getElement();
      el.classList.toggle("leaflet-interactive", Boolean(count));
      if (!count) {
        if (!el.dataset.mention) return;
        layer.unbindTooltip();
        layer.setStyle(LAND);
        for (const key of ["data-mention","tabindex","role","aria-pressed","aria-label"]) el.removeAttribute(key);
        return;
      }
      const selected = this.selectedCountries.has(code);
      const label = regionNames.of(code) + " · " + count + (count===1 ? " noticia" : " noticias");
      layer.setStyle({...LAND, fillColor:selected ? "#8ef3bb" : count>=10 ? "#76b7d1" : count>=4 ? "#528ca8" : "#355b70", color:"#101517"});
      el.dataset.mention = code;
      el.setAttribute("role","button");
      el.setAttribute("tabindex","0");
      el.setAttribute("aria-label",label);
      el.setAttribute("aria-pressed",String(selected));
      if (layer.getTooltip()) layer.setTooltipContent(escapeHtml(label));
      else layer.bindTooltip(escapeHtml(label));
    });
  }

  render(articles, selected) {
    if (!this.map) return;
    this.groups = new Map();
    const represented=new Set();
    for (const {place,caseId} of articles) {
      if (!place?.id || place.precision !== (this.demo ? "exercise-point" : "verified-point") || !place.evidence ||
          !Number.isFinite(place.lat) || !Number.isFinite(place.lng) ||
          Math.abs(place.lat)>90 || Math.abs(place.lng)>180) continue;
      const key=caseId && caseId+'/'+place.id;
      if(key && represented.has(key))continue;
      if(key)represented.add(key);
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
      if (!(this.demo ? (cluster ? this.visibility.hotspots : this.visibility.newsSignals) : this.visibility.points)) {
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
        fillColor: cluster && this.demo ? "#ff4d4f" : EVENT_COLOR, fillOpacity: 0.92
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
