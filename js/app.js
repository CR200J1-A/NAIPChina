import * as pdfjsLib from '../vendor/pdf.js';
import {
  parseWaypointsFromPdfDoc,
  parseAd219FromPdfDoc,
  mergeAd219IntoWaypoints,
} from './parser.js';
import {
  parseStandsFromPdfDoc,
  parseRunwaysFromPdfDoc,
  parseProceduresFrom0CPdfDoc,
  computeChartGeoref,
  destinationPoint,
  initialBearing,
} from './airport_parsers.js';
import { renderGeoreferencedPdfOverlay } from './chart_overlay.js';
import { initLiveTracker } from './live_tracker.js';
import {
  isAndroidNativeApp,
  getLocalChartsFolderStatus,
  pickLocalChartsFolder,
  downloadAndInstallAndroidPack,
  cancelAndroidPackDownload,
  fetchChartPdfBytes,
  HF_REGIONS,
  HF_FULL_ZIP_URL,
  getHfMirrorMode,
  setHfMirrorMode,
  getChartCycle,
  setChartCycle,
  getHfFullZipUrl,
  getHfSingleChartUrl,
  getHfRegionUrl,
  downloadSingleChartDirect,
  downloadAirportZipDirect,
} from './chart_loader.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.js';

const OVERRIDES_STORAGE_KEY = 'navdataphaser_navaid_overrides_v1';
const OVERLAY_CALIB_STORAGE_KEY = 'navdataphaser_overlay_calib_v1';

const CATEGORY_META = {
  terminal: { label: '终端区航路点', color: '#0284c7' },
  enroute: { label: '航路报告点', color: '#d97706' },
  navaid: { label: '导航台', color: '#059669' },
  ils: { label: '着陆设施 (ILS)', color: '#e11d48' },
  other: { label: '其他航路点', color: '#7c3aed' },
};

const PROC_COLORS = {
  SID: '#0284c7',
  STAR: '#059669',
  IAP: '#e11d48',
  HOLD: '#7c3aed',
};

// Application State
const state = {
  activeTab: 'waypoints',
  waypoints: [],
  charts: [],
  stands: [],
  runways: [],
  procedures: [],
  overlayCharts: [],
  chartDirectory: [],
  dirGroupFilter: 'all',
  dirSearch: '',
  activePreviewFile: null,

  // Waypoint filters
  search: '',
  categoryFilter: 'all',
  chartFilter: 'all',
  showLabels: true,
  showWaypoints: true,
  selectedKey: null,

  // Procedure filters & active selections
  procTypeFilter: 'all',
  procRunwayFilter: 'all',
  procSearch: '',
  selectedProcIds: new Set(),
  focusedProcId: null,

  // Ground layer toggles
  showRunways: true,
  showStands: false,
  standSearch: '',
  activeOverlayId: 'none',
  overlayOpacity: 0.85,
  dragAlignMode: false,

  // Measurement
  measureMode: false,
  measurePoints: [],
};

// Leaflet Map Initialization (Default: Clean White Chart Canvas)
const WhiteGridLayer = L.GridLayer.extend({
  createTile() {
    const tile = document.createElement('canvas');
    tile.width = 256;
    tile.height = 256;
    const ctx = tile.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.strokeRect(0, 0, 256, 256);
    ctx.strokeStyle = '#f1f5f9';
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.moveTo(0, 128);
    ctx.lineTo(256, 128);
    ctx.stroke();
    return tile;
  },
});

const WhitePlainLayer = L.GridLayer.extend({
  createTile() {
    const tile = document.createElement('canvas');
    tile.width = 256;
    tile.height = 256;
    const ctx = tile.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 256, 256);
    return tile;
  },
});

const BingSatelliteLayer = L.TileLayer.extend({
  getTileUrl(coords) {
    let q = '';
    for (let i = coords.z; i > 0; i--) {
      let d = 0;
      const mask = 1 << (i - 1);
      if ((coords.x & mask) !== 0) d += 1;
      if ((coords.y & mask) !== 0) d += 2;
      q += d;
    }
    const s = (coords.x + coords.y) & 3;
    return `https://ecn.t${s}.tiles.virtualearth.net/tiles/a${q}.jpeg?g=1`;
  },
});

const BASEMAPS = {
  whiteGrid: new WhiteGridLayer(),
  whitePlain: new WhitePlainLayer(),
  esriTopo: L.tileLayer(
    'https://mt{s}.google.com/vt/lyrs=p&x={x}&y={y}&z={z}',
    { subdomains: ['0', '1', '2', '3'], attribution: '&copy; Google Terrain', maxZoom: 18 }
  ),
  osm: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  }),
  satellite: new BingSatelliteLayer('', {
    attribution: '&copy; Microsoft Bing',
    maxZoom: 19,
  }),
  googleSat: L.tileLayer(
    'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
    { subdomains: ['0', '1', '2', '3'], attribution: '&copy; Google Satellite', maxZoom: 20 }
  ),
};

const map = L.map('map', {
  center: [34.447, 108.752],
  zoom: 9,
  zoomControl: true,
  attributionControl: false,
  layers: [BASEMAPS.whiteGrid],
});

let currentBasemap = BASEMAPS.whiteGrid;
const chartOverlayLayer = L.layerGroup().addTo(map);
const airwaysCanvasRenderer = L.canvas({ padding: 0.5, tolerance: 10 });
const chinaAirwaysLayer = L.layerGroup().addTo(map);
const airwayHighlightLayer = L.layerGroup().addTo(map);
const chinaAirportsLayer = L.layerGroup().addTo(map);
const runwaysLayer = L.layerGroup().addTo(map);
const standsLayer = L.layerGroup().addTo(map);
const proceduresLayer = L.layerGroup().addTo(map);
const markersLayer = L.layerGroup().addTo(map);
const measureLayer = L.layerGroup().addTo(map);

const markerByKey = new Map();
const renderedOverlayCache = new Map(); // id -> { overlay, bounds }

// DOM Elements
const dropZone = document.getElementById('dropZone');
const pdfFileInput = document.getElementById('pdfFileInput');
const chkAppendMode = document.getElementById('chkAppendMode');
const parseStatus = document.getElementById('parseStatus');
const chartTags = document.getElementById('chartTags');
const totalBadge = document.getElementById('totalBadge');
const searchInput = document.getElementById('searchInput');
const btnClearSearch = document.getElementById('btnClearSearch');
const categoryFilters = document.getElementById('categoryFilters');
const waypointList = document.getElementById('waypointList');
const airportSelect = document.getElementById('airportSelect');
const btnClear = document.getElementById('btnClear');
const btnToggleLabels = document.getElementById('btnToggleLabels');
const btnChinaAirways = document.getElementById('btnChinaAirways');
const airwaysPanel = document.getElementById('airwaysPanel');
const airwaysTotalTag = document.getElementById('airwaysTotalTag');
const airwaySeriesChips = document.getElementById('airwaySeriesChips');
const airwaySearchInput = document.getElementById('airwaySearchInput');
const airwaySearchResults = document.getElementById('airwaySearchResults');
const btnAirwaysAll = document.getElementById('btnAirwaysAll');
const btnAirwaysNone = document.getElementById('btnAirwaysNone');
const btnAirwaysZoomChina = document.getElementById('btnAirwaysZoomChina');
const btnCloseAirwaysPanel = document.getElementById('btnCloseAirwaysPanel');
const btnClearAirwayHighlight = document.getElementById('btnClearAirwayHighlight');

const btnChinaAirports = document.getElementById('btnChinaAirports');
const airportsPanel = document.getElementById('airportsPanel');
const airportsTotalTag = document.getElementById('airportsTotalTag');
const chkAirportLabels = document.getElementById('chkAirportLabels');
const airportRegionChips = document.getElementById('airportRegionChips');
const airportSearchInput = document.getElementById('airportSearchInput');
const airportSearchResults = document.getElementById('airportSearchResults');
const btnAirportsZoomChina = document.getElementById('btnAirportsZoomChina');
const btnCloseAirportsPanel = document.getElementById('btnCloseAirportsPanel');
const btnFitBounds = document.getElementById('btnFitBounds');
const btnQuickAirport = document.getElementById('btnQuickAirport');
const btnMeasure = document.getElementById('btnMeasure');
const measureBanner = document.getElementById('measureBanner');
const measureText = document.getElementById('measureText');
const btnClearMeasure = document.getElementById('btnClearMeasure');
const basemapSelect = document.getElementById('basemapSelect');
const cursorCoords = document.getElementById('cursorCoords');
const dragOverlay = document.getElementById('dragOverlay');

// Tab & Procedure & Ground & Directory DOM
const tabBadgeWaypoints = document.getElementById('tabBadgeWaypoints');
const tabBadgeProcedures = document.getElementById('tabBadgeProcedures');
const tabBadgeGround = document.getElementById('tabBadgeGround');
const tabBadgeDirectory = document.getElementById('tabBadgeDirectory');

const dirSearchInput = document.getElementById('dirSearchInput');
const dirGroupFilters = document.getElementById('dirGroupFilters');
const chartDirList = document.getElementById('chartDirList');
const pdfPreviewPane = document.getElementById('pdfPreviewPane');
const pdfCanvasWrap = document.getElementById('pdfCanvasWrap');
const pdfPreviewCanvas = document.getElementById('pdfPreviewCanvas');
const pdfLoadingHint = document.getElementById('pdfLoadingHint');
const pdfPreviewPageNo = document.getElementById('pdfPreviewPageNo');
const pdfPreviewTitle = document.getElementById('pdfPreviewTitle');
const pdfPreviewFile = document.getElementById('pdfPreviewFile');
const pdfPageInfo = document.getElementById('pdfPageInfo');
const pdfZoomInfo = document.getElementById('pdfZoomInfo');
const btnPdfPrev = document.getElementById('btnPdfPrev');
const btnPdfNext = document.getElementById('btnPdfNext');
const btnPdfZoomOut = document.getElementById('btnPdfZoomOut');
const btnPdfZoomIn = document.getElementById('btnPdfZoomIn');
const btnPdfRotate = document.getElementById('btnPdfRotate');
const btnOpenPdfNewTab = document.getElementById('btnOpenPdfNewTab');
const btnClosePdfPreview = document.getElementById('btnClosePdfPreview');

const procTypeFilters = document.getElementById('procTypeFilters');
const procRunwaySelect = document.getElementById('procRunwaySelect');
const procSearchInput = document.getElementById('procSearchInput');
const btnClearProcs = document.getElementById('btnClearProcs');
const procList = document.getElementById('procList');
const procLegDrawer = document.getElementById('procLegDrawer');
const legDrawerTitle = document.getElementById('legDrawerTitle');
const legDrawerBody = document.getElementById('legDrawerBody');
const btnCloseLegDrawer = document.getElementById('btnCloseLegDrawer');

const overlayChartSelect = document.getElementById('overlayChartSelect');
const overlayOpacity = document.getElementById('overlayOpacity');
const overlayOpacityVal = document.getElementById('overlayOpacityVal');
const overlayMetaText = document.getElementById('overlayMetaText');
const btnDragAlign = document.getElementById('btnDragAlign');
const nudgeDx = document.getElementById('nudgeDx');
const nudgeDy = document.getElementById('nudgeDy');
const nudgeScale = document.getElementById('nudgeScale');
const nudgeRot = document.getElementById('nudgeRot');
const btnResetNudge = document.getElementById('btnResetNudge');
const btnZoomAirport = document.getElementById('btnZoomAirport');
const chkShowRunways = document.getElementById('chkShowRunways');
const chkShowStands = document.getElementById('chkShowStands');
const chkShowWaypoints = document.getElementById('chkShowWaypoints');
const rwyCountEl = document.getElementById('rwyCount');
const standCountEl = document.getElementById('standCount');
const runwayCards = document.getElementById('runwayCards');
const standSearchInput = document.getElementById('standSearchInput');
const standList = document.getElementById('standList');

function wpKey(w) {
  return `${w.sourceFile}::${w.id}::${w.lat}::${w.lon}`;
}

function showStatus(msg, isError = false) {
  parseStatus.textContent = msg;
  parseStatus.classList.toggle('error', isError);
  parseStatus.classList.remove('hidden');
}

function toDms(val, posChar, negChar) {
  const hemi = val >= 0 ? posChar : negChar;
  const abs = Math.abs(val);
  const d = Math.floor(abs);
  const mFloat = (abs - d) * 60;
  const m = Math.floor(mFloat);
  const s = ((mFloat - m) * 60).toFixed(1).padStart(4, '0');
  return `${hemi}${String(d).padStart(posChar === 'N' ? 2 : 3, '0')}°${String(m).padStart(2, '0')}'${s}"`;
}

function calcDistanceAndBearing(lat1, lon1, lat2, lon2) {
  const R_KM = 6371.0088;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δφ = toRad(lat2 - lat1);
  const Δλ = toRad(lon2 - lon1);
  const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  const km = R_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const nm = km / 1.852;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  const bearing = (toDeg(Math.atan2(y, x)) + 360) % 360;
  return { km, nm, bearing };
}

function createWaypointIcon(category, isSelected = false) {
  const color = CATEGORY_META[category]?.color || '#0284c7';
  const size = isSelected ? 22 : 16;
  const stroke = isSelected ? '#0f172a' : '#ffffff';
  const strokeW = isSelected ? 2.2 : 1.5;

  let svg = '';
  if (category === 'enroute') {
    svg = `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <polygon points="10,2 18,17 2,17" fill="${color}" stroke="${stroke}" stroke-width="${strokeW}" />
    </svg>`;
  } else if (category === 'navaid') {
    svg = `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <polygon points="10,1.5 17.5,5.8 17.5,14.2 10,18.5 2.5,14.2 2.5,5.8" fill="${color}" stroke="${stroke}" stroke-width="${strokeW}" />
      <circle cx="10" cy="10" r="2.2" fill="#0b1120" />
    </svg>`;
  } else if (category === 'terminal') {
    svg = `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <polygon points="10,1.5 12.6,7.4 18.5,10 12.6,12.6 10,18.5 7.4,12.6 1.5,10 7.4,7.4" fill="${color}" stroke="${stroke}" stroke-width="${strokeW}" />
    </svg>`;
  } else if (category === 'ils') {
    svg = `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <polygon points="10,2 18,10 10,18 2,10" fill="${color}" stroke="${stroke}" stroke-width="${strokeW}" />
      <line x1="6" y1="10" x2="14" y2="10" stroke="#ffffff" stroke-width="1.8" />
    </svg>`;
  } else {
    svg = `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <circle cx="10" cy="10" r="6.5" fill="${color}" stroke="${stroke}" stroke-width="${strokeW}" />
    </svg>`;
  }

  return L.divIcon({
    className: 'wp-marker-icon',
    html: svg,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

// ======================= TAB SWITCHING =======================
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.activeTab = btn.dataset.tab;
    document.querySelectorAll('.nav-tab').forEach((t) => t.classList.toggle('active', t === btn));
    document.getElementById('panelWaypoints').classList.toggle('active', state.activeTab === 'waypoints');
    document.getElementById('panelProcedures').classList.toggle('active', state.activeTab === 'procedures');
    document.getElementById('panelGround').classList.toggle('active', state.activeTab === 'ground');
    document.getElementById('panelDirectory').classList.toggle('active', state.activeTab === 'directory');
  });
});

// ======================= WAYPOINTS RENDERING =======================
function getFilteredWaypoints() {
  const q = state.search.trim().toLowerCase();
  return state.waypoints.filter((w) => {
    if (state.categoryFilter !== 'all' && w.category !== state.categoryFilter) return false;
    if (state.chartFilter !== 'all' && w.sourceFile !== state.chartFilter && w.ad219Source !== state.chartFilter) {
      return false;
    }
    if (q) {
      const hay = `${w.id} ${w.navaidName || ''} ${w.navaidType || ''} ${w.frequency || ''} ${w.channel || ''} ${w.coordCompact} ${w.chartNo} ${w.airport} ${w.airportName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderChartTags() {
  totalBadge.textContent = `${state.waypoints.length} 点`;
  if (!state.charts.length) {
    chartTags.innerHTML = `<span style="color:var(--text-muted);font-size:11.5px;">尚未加载航图</span>`;
    return;
  }
  const allTag = `<button class="chart-tag ${state.chartFilter === 'all' ? 'active' : ''}" data-file="all">
    全部 <span class="tag-count">${state.waypoints.length}</span>
  </button>`;
  const tags = state.charts
    .map((c) => {
      const label = [c.icao || '', c.chartNo || c.fileName].filter(Boolean).join(' ');
      const active = state.chartFilter === c.fileName ? 'active' : '';
      return `<button class="chart-tag ${active}" data-file="${c.fileName}" title="${c.fileName}">
        ${label} <span class="tag-count">${c.count}</span>
      </button>`;
    })
    .join('');
  chartTags.innerHTML = allTag + tags;
  chartTags.querySelectorAll('.chart-tag').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chartFilter = btn.dataset.file;
      renderAll(false);
    });
  });
}

function renderCategoryCounts() {
  const base = state.waypoints.filter(
    (w) => state.chartFilter === 'all' || w.sourceFile === state.chartFilter || w.ad219Source === state.chartFilter
  );
  const counts = { all: base.length, terminal: 0, enroute: 0, navaid: 0, ils: 0, other: 0 };
  for (const w of base) {
    if (counts[w.category] !== undefined) counts[w.category]++;
  }
  for (const [k, v] of Object.entries(counts)) {
    const el = categoryFilters.querySelector(`[data-count="${k}"]`);
    if (el) el.textContent = v;
  }
}

function renderWaypointList(filtered) {
  if (!filtered.length) {
    waypointList.innerHTML = `<div class="empty-state">没有匹配的航路点</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const w of filtered) {
    const key = wpKey(w);
    const row = document.createElement('div');
    row.className = `wp-row ${state.selectedKey === key ? 'selected' : ''}`;
    row.dataset.key = key;
    const freqLine = [w.navaidName, w.frequency, w.channel].filter(Boolean).join(' · ');
    row.innerHTML = `
      <div class="wp-id">
        <span class="dot dot-${w.category}"></span>
        <span title="${w.id}">${w.id}</span>
      </div>
      <div class="wp-coord" title="${w.coordCompact}">
        ${w.coordCompact}
        ${freqLine ? `<span class="wp-sub">${freqLine}</span>` : ''}
      </div>
      <div class="wp-src">${w.ad219Enriched ? '0W+2.19' : (w.chartNo || '-')}</div>
    `;
    row.addEventListener('click', () => selectWaypoint(w, true));
    frag.appendChild(row);
  }
  waypointList.innerHTML = '';
  waypointList.appendChild(frag);
}

function buildPopupHtml(w) {
  const cat = CATEGORY_META[w.category] || CATEGORY_META.other;
  const key = wpKey(w);
  const titleText = w.navaidName ? `${w.id} · ${w.navaidName}` : w.id;
  return `
    <div class="wp-popup">
      <div class="wp-popup-header">
        <span class="wp-popup-id">${titleText}</span>
        <span class="wp-popup-cat" style="background:${cat.color}22;color:${cat.color};border:1px solid ${cat.color}55">${cat.label}</span>
      </div>
      <div class="wp-popup-grid">
        ${w.navaidType ? `<span class="wp-popup-label">设施类型</span><span class="wp-popup-val">${w.navaidType}</span>` : ''}
        ${w.frequency ? `<span class="wp-popup-label">频率</span><span class="wp-popup-val">${w.frequency}${w.channel ? ` / ${w.channel}` : ''}</span>` : ''}
        ${w.hours ? `<span class="wp-popup-label">工作时间</span><span class="wp-popup-val">${w.hours}</span>` : ''}
        ${w.dmeElevation ? `<span class="wp-popup-label">DME标高</span><span class="wp-popup-val">${w.dmeElevation}</span>` : ''}
        <span class="wp-popup-label">WGS-84</span>
        <span class="wp-popup-val">${w.coordCompact}</span>
        <span class="wp-popup-label">十进制度</span>
        <span class="wp-popup-val">${w.lat.toFixed(6)}, ${w.lon.toFixed(6)}</span>
        ${w.owCoord ? `<span class="wp-popup-label">0W原坐标</span><span class="wp-popup-val">${w.owCoord}</span>` : ''}
        <span class="wp-popup-label">来源</span>
        <span class="wp-popup-val">${w.ad219Enriched ? `${w.sourceFile} + AD 2.19` : `${w.sourceFile}${w.chartNo ? ` (${w.chartNo})` : ''}`}</span>
        ${w.effectiveDate ? `<span class="wp-popup-label">生效日期</span><span class="wp-popup-val">EFF ${w.effectiveDate}</span>` : ''}
      </div>
      ${w.remarks ? `<div class="wp-popup-remarks">${w.remarks}</div>` : ''}
      <div class="wp-popup-footer">
        <button class="btn btn-xs btn-edit-wp" data-wp-key="${encodeURIComponent(key)}">编辑台站参数</button>
      </div>
    </div>
  `;
}

function renderMapMarkers(filtered, shouldFitBounds = false) {
  markersLayer.clearLayers();
  markerByKey.clear();
  if (!state.showWaypoints) return;

  const bounds = [];
  for (const w of filtered) {
    const key = wpKey(w);
    const isSelected = state.selectedKey === key;
    const marker = L.marker([w.lat, w.lon], {
      icon: createWaypointIcon(w.category, isSelected),
      zIndexOffset: isSelected ? 500 : 0,
    });
    marker.bindPopup(buildPopupHtml(w), { maxWidth: 320 });
    if (state.showLabels) {
      marker.bindTooltip(w.id, {
        permanent: true,
        direction: 'right',
        offset: [8, 0],
        className: 'wp-label-tooltip',
      });
    }
    marker.on('click', (e) => {
      if (state.measureMode) {
        L.DomEvent.stopPropagation(e);
        addMeasurePoint(w.lat, w.lon, w.id);
        return;
      }
      selectWaypoint(w, false);
    });
    marker.addTo(markersLayer);
    markerByKey.set(key, marker);
    bounds.push([w.lat, w.lon]);
  }

  if (shouldFitBounds && bounds.length > 0) {
    map.fitBounds(bounds, { padding: [45, 45], maxZoom: 12 });
  }
}

function selectWaypoint(w, flyTo = false) {
  const prevKey = state.selectedKey;
  const key = wpKey(w);
  state.selectedKey = key;

  if (prevKey && markerByKey.has(prevKey)) {
    const prevWp = state.waypoints.find((x) => wpKey(x) === prevKey);
    if (prevWp) {
      markerByKey.get(prevKey).setIcon(createWaypointIcon(prevWp.category, false));
      markerByKey.get(prevKey).setZIndexOffset(0);
    }
  }
  const marker = markerByKey.get(key);
  if (marker) {
    marker.setIcon(createWaypointIcon(w.category, true));
    marker.setZIndexOffset(500);
    if (flyTo) map.flyTo([w.lat, w.lon], Math.max(map.getZoom(), 11), { duration: 0.5 });
    marker.openPopup();
  }
  waypointList.querySelectorAll('.wp-row').forEach((row) => {
    const active = row.dataset.key === key;
    row.classList.toggle('selected', active);
    if (active && !flyTo) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

// ======================= PROCEDURES (SID / STAR / IAP) =======================
function buildWaypointLookup() {
  const mapById = new Map();
  for (const w of state.waypoints) {
    const key = w.id.toUpperCase();
    if (!mapById.has(key) || w.ad219Enriched) {
      mapById.set(key, { lat: w.lat, lon: w.lon, id: w.id });
    }
  }
  // Also add runway thresholds (e.g., RW05L, 05L)
  for (const r of state.runways) {
    mapById.set(`RW${r.endA.designator}`, { lat: r.endA.lat, lon: r.endA.lon, id: `RW${r.endA.designator}` });
    mapById.set(`RW${r.endB.designator}`, { lat: r.endB.lat, lon: r.endB.lon, id: `RW${r.endB.designator}` });
  }
  return mapById;
}

function renderProcedureFilters() {
  const counts = { all: state.procedures.length, SID: 0, STAR: 0, IAP: 0 };
  const runways = new Set();
  for (const p of state.procedures) {
    if (counts[p.type] !== undefined) counts[p.type]++;
    if (p.runway) {
      p.runway.split('/').forEach((r) => runways.add(r));
    }
  }
  for (const [k, v] of Object.entries(counts)) {
    const el = procTypeFilters.querySelector(`[data-pcount="${k}"]`);
    if (el) el.textContent = v;
  }

  const prevVal = state.procRunwayFilter;
  procRunwaySelect.innerHTML =
    `<option value="all">全部跑道</option>` +
    [...runways]
      .sort()
      .map((r) => `<option value="${r}" ${prevVal === r ? 'selected' : ''}>RWY ${r}</option>`)
      .join('');
}

function getFilteredProcedures() {
  const q = state.procSearch.trim().toLowerCase();
  return state.procedures.filter((p) => {
    if (state.procTypeFilter !== 'all' && p.type !== state.procTypeFilter) return false;
    if (state.procRunwayFilter !== 'all') {
      const rwys = (p.runway || '').split('/');
      if (!rwys.includes(state.procRunwayFilter)) return false;
    }
    if (q) {
      const fixes = p.legs.map((l) => l.fix).join(' ');
      const hay = `${p.title} ${p.name} ${p.subType || ''} ${p.runway} ${p.chartNo} ${fixes}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function formatIapDisplayName(p) {
  const raw = String(p.name || '').trim();
  const sub = String(p.subType || 'IAP').trim();
  const rwy = String(p.runway || '').split('/')[0].trim();

  // Already readable full name like "ILS/DME z RWY24", "RNP ILS/DME y RWY24", "NDB/DME RWY06"
  if (/RWY\d{2}/i.test(raw)) return raw;

  // Extract optional transition in parentheses e.g. "(JU205)"
  const transMatch = raw.match(/\(([^)]+)\)/);
  const trans = transMatch ? ` (${transMatch[1].trim()})` : '';

  // Extract core code e.g. "I01-Y", "R23-Z", "R06", "D10", "Q24"
  const core = raw.replace(/\([^)]*\)/g, '').trim().split(/\s+/)[0] || '';
  const suffixMatch = core.match(/-([A-Z])$/i);
  const suffix = suffixMatch ? ` ${suffixMatch[1].toLowerCase()}` : '';

  const rwyPart = rwy ? ` RWY${rwy}` : '';
  return `${sub}${suffix}${rwyPart}${trans}`;
}

function getProcDisplayTag(p) {
  return p.type === 'IAP' && p.subType ? p.subType : p.type;
}

function getProcTagClass(p) {
  if (p.type === 'IAP' && p.subType) {
    const key = String(p.subType).toUpperCase().replace(/[\s/]+/g, '-');
    return `proc-type-IAP proc-sub-${key}`;
  }
  return `proc-type-${p.type}`;
}

function renderProcedureList() {
  const list = getFilteredProcedures();
  if (!list.length) {
    procList.innerHTML = `<div class="empty-state">没有匹配的飞行程序</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of list) {
    const checked = state.selectedProcIds.has(p.id);
    const row = document.createElement('div');
    row.className = `proc-row ${checked ? 'active' : ''}`;
    const fixChain = p.legs.map((l) => l.fix).filter(Boolean).join(' → ');
    const tagText = getProcDisplayTag(p);
    const tagCls = getProcTagClass(p);
    const displayName = p.type === 'IAP'
      ? formatIapDisplayName(p)
      : `${p.runway ? `RWY${p.runway} ` : ''}${p.name}`;
    row.innerHTML = `
      <input type="checkbox" ${checked ? 'checked' : ''} />
      <div class="proc-info">
        <div class="proc-title-line">
          <span class="proc-type-tag ${tagCls}">${tagText}</span>
          <span>${displayName}</span>
        </div>
        <div class="proc-meta" title="${fixChain}">${fixChain || p.title} (${p.chartNo})</div>
      </div>
    `;

    const chk = row.querySelector('input');
    const toggle = (fromCheckbox = false) => {
      if (!fromCheckbox) chk.checked = !chk.checked;
      if (chk.checked) {
        state.selectedProcIds.add(p.id);
        state.focusedProcId = p.id;
        showProcLegDrawer(p);
      } else {
        state.selectedProcIds.delete(p.id);
        if (state.focusedProcId === p.id) {
          procLegDrawer.classList.add('hidden');
          const floatEl = document.getElementById('ndpProfileFloat');
          if (floatEl) { floatEl.classList.add('hidden'); floatEl.classList.remove('zoomed'); }
        }
      }
      row.classList.toggle('active', chk.checked);
      renderSelectedProcedures(chk.checked);
    };

    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      toggle(true);
    });
    row.addEventListener('click', () => toggle(false));
    frag.appendChild(row);
  }
  procList.innerHTML = '';
  procList.appendChild(frag);
}

function parseAltConstraint(leg) {
  const raw = String(leg?.alt || '').trim();
  if (!raw) return { kind: 'none', raw: '', text: '', html: '', unit: leg?.altUnit || 'm', refM: null, loM: null, hiM: null };
  if (/^MAP/i.test(raw)) {
    return { kind: 'map', raw, text: 'MAPt', html: '<span class="alt-map">MAPt</span>', unit: '', refM: null, loM: null, hiM: null };
  }
  const unit = leg?.altUnit === 'ft' ? 'ft' : 'm';
  const toM = (v) => (unit === 'ft' ? v * 0.3048 : v);

  // ARINC 424 window format e.g. 05910B04930A (below hi / above lo)
  const winMatch = raw.match(/^(\d+(?:\.\d+)?)B(\d+(?:\.\d+)?)A$/i);
  if (winMatch) {
    const hi = parseFloat(winMatch[1]);
    const lo = parseFloat(winMatch[2]);
    const hiStr = String(hi);
    const loStr = String(lo);
    return {
      kind: 'window',
      raw,
      text: `${loStr}–${hiStr}${unit}`,
      html: `<span class="alt-window">${hiStr}<span class="alt-sep">/</span>${loStr}${unit}</span>`,
      unit,
      refM: toM((hi + lo) / 2),
      loM: toM(lo),
      hiM: toM(hi),
    };
  }

  // Range format e.g. 1500-2100
  const rangeMatch = raw.match(/^(\d+(?:\.\d+)?)\s*[-~]\s*(\d+(?:\.\d+)?)$/);
  if (rangeMatch) {
    const a = parseFloat(rangeMatch[1]);
    const b = parseFloat(rangeMatch[2]);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return {
      kind: 'window',
      raw,
      text: `${lo}–${hi}${unit}`,
      html: `<span class="alt-window">${hi}<span class="alt-sep">/</span>${lo}${unit}</span>`,
      unit,
      refM: toM((lo + hi) / 2),
      loM: toM(lo),
      hiM: toM(hi),
    };
  }

  // At or above e.g. 2400+
  const aboveMatch = raw.match(/^(\d+(?:\.\d+)?)\s*\+$/);
  if (aboveMatch) {
    const val = parseFloat(aboveMatch[1]);
    return {
      kind: 'above',
      raw,
      text: `≥${val}${unit}`,
      html: `<span class="alt-above">${val}${unit}</span>`,
      unit,
      refM: toM(val),
      loM: toM(val),
      hiM: null,
    };
  }

  // At or below e.g. 1800-
  const belowMatch = raw.match(/^(\d+(?:\.\d+)?)\s*-$/);
  if (belowMatch) {
    const val = parseFloat(belowMatch[1]);
    return {
      kind: 'below',
      raw,
      text: `≤${val}${unit}`,
      html: `<span class="alt-below">${val}${unit}</span>`,
      unit,
      refM: toM(val),
      loM: null,
      hiM: toM(val),
    };
  }

  // Exact altitude e.g. 1500
  const exactMatch = raw.match(/^(\d+(?:\.\d+)?)$/);
  if (exactMatch) {
    const val = parseFloat(exactMatch[1]);
    return {
      kind: 'at',
      raw,
      text: `${val}${unit}`,
      html: `<span class="alt-at">${val}${unit}</span>`,
      unit,
      refM: toM(val),
      loM: toM(val),
      hiM: toM(val),
    };
  }

  return { kind: 'other', raw, text: `${raw}${unit}`, html: `<span class="alt-other">${raw}${unit}</span>`, unit, refM: null, loM: null, hiM: null };
}

function formatSpeedConstraint(leg) {
  const raw = String(leg?.speed || '').trim();
  if (!raw) return '';
  if (/[a-zA-Z]/.test(raw)) return raw;
  return `${raw}kt`;
}

function formatVpaConstraint(leg) {
  const raw = String(leg?.vpa || '').trim();
  if (!raw) return '';
  const num = parseFloat(raw);
  if (!Number.isFinite(num)) return raw;
  return `${num.toFixed(1)}°`;
}

function buildConstraintBadgeHtml(pt, accentColor) {
  const alt = parseAltConstraint(pt.leg);
  const spd = formatSpeedConstraint(pt.leg);
  const vpa = formatVpaConstraint(pt.leg);
  const fixText = `${pt.label}${pt.leg.flyover ? '◉' : ''}`;
  const detailParts = [];
  if (alt.kind !== 'none') detailParts.push(alt.html);
  if (spd) detailParts.push(`<span class="spd-tag">${spd}</span>`);
  if (vpa) detailParts.push(`<span class="vpa-tag">${vpa}</span>`);
  const detailHtml = detailParts.length
    ? `<div class="proc-c-row">${detailParts.join('')}</div>`
    : '';
  return `<div class="proc-c-inner" style="border-left-color:${accentColor}">
    <div class="proc-c-fix">${fixText}</div>
    ${detailHtml}
  </div>`;
}

function buildApproachProfileSvg(proc) {
  if (!proc || proc.type !== 'IAP' || !Array.isArray(proc.legs) || !proc.legs.length) return '';

  const wpLookup = buildWaypointLookup();
  const rwyId = proc.runway ? proc.runway.split('/')[0] : '';
  const rwyThr = rwyId ? wpLookup.get(`RW${rwyId}`) : null;
  const aptElevM = Number.isFinite(Number(state.currentAirportMeta?.elevM))
    ? Number(state.currentAirportMeta.elevM)
    : 0;

  // Collect non-missed legs that have coordinates
  const rawPts = [];
  for (const leg of proc.legs) {
    if (leg.missed) break;
    if (!leg.fix) continue;
    const wp = wpLookup.get(leg.fix.toUpperCase());
    if (!wp) continue;
    const alt = parseAltConstraint(leg);
    const vpaNum = parseFloat(leg.vpa);
    rawPts.push({
      id: wp.id,
      lat: wp.lat,
      lon: wp.lon,
      leg,
      alt,
      spd: formatSpeedConstraint(leg),
      vpa: Number.isFinite(vpaNum) && vpaNum > 0 ? vpaNum : null,
      isMap: Boolean(leg.mapt || alt.kind === 'map'),
      isThr: /^RW\d/i.test(wp.id),
    });
  }

  if (rawPts.length < 2) return '';

  // Append runway threshold anchor if not already present and within 12 NM of last fix
  const lastPt = rawPts[rawPts.length - 1];
  if (rwyThr && !lastPt.isThr) {
    const dToThr = calcDistanceAndBearing(lastPt.lat, lastPt.lon, rwyThr.lat, rwyThr.lon).nm;
    if (dToThr > 0.05 && dToThr < 12) {
      rawPts.push({
        id: `RW${rwyId}`,
        lat: rwyThr.lat,
        lon: rwyThr.lon,
        leg: { alt: '', altUnit: 'm', speed: '', vpa: '' },
        alt: { kind: 'thr', raw: '', text: `${Math.round(aptElevM)}m`, refM: aptElevM, loM: aptElevM, hiM: aptElevM },
        spd: '',
        vpa: null,
        isMap: false,
        isThr: true,
      });
    }
  }

  // Compute cumulative distance from first fix and distance-to-end (NM)
  const cumNm = [0];
  for (let i = 1; i < rawPts.length; i++) {
    const d = calcDistanceAndBearing(rawPts[i - 1].lat, rawPts[i - 1].lon, rawPts[i].lat, rawPts[i].lon).nm;
    cumNm.push(cumNm[i - 1] + d);
  }
  const totalNm = Math.max(cumNm[cumNm.length - 1], 0.5);
  rawPts.forEach((p, i) => {
    p.distRemNm = totalNm - cumNm[i];
  });

  // Determine nominal glidepath / descent angle
  const vpaValues = rawPts.map((p) => p.vpa).filter((v) => v !== null);
  const hasExplicitVpa = vpaValues.length > 0;
  const nominalVpa = hasExplicitVpa ? vpaValues[vpaValues.length - 1] : 3.0;
  const tchM = 15; // ~50 ft threshold crossing height
  const baseElevM = rawPts[rawPts.length - 1].isThr ? aptElevM : aptElevM;
  const tanVpa = Math.tan((nominalVpa * Math.PI) / 180);
  const gpPct = (tanVpa * 100).toFixed(2);

  // Compute realistic monotonically descending plot altitudes (NEVER project unconstrained transition fixes UP onto a 3° glidepath!)
  for (const p of rawPts) {
    p.gpAltM = baseElevM + tchM + p.distRemNm * 1852 * tanVpa;
    p.plotAltM = p.alt.refM !== null ? p.alt.refM : null;
  }
  for (let i = 0; i < rawPts.length; i++) {
    if (rawPts[i].plotAltM !== null) continue;
    // Find nearest previous and next points with explicit altitude
    let prevIdx = -1;
    for (let j = i - 1; j >= 0; j--) if (rawPts[j].plotAltM !== null) { prevIdx = j; break; }
    let nextIdx = -1;
    for (let j = i + 1; j < rawPts.length; j++) if (rawPts[j].plotAltM !== null) { nextIdx = j; break; }

    if (prevIdx !== -1 && nextIdx !== -1) {
      const a = rawPts[prevIdx];
      const b = rawPts[nextIdx];
      const span = Math.max(0.001, a.distRemNm - b.distRemNm);
      const frac = Math.min(1, Math.max(0, (a.distRemNm - rawPts[i].distRemNm) / span));
      rawPts[i].plotAltM = a.plotAltM + (b.plotAltM - a.plotAltM) * frac;
    } else if (nextIdx !== -1) {
      // Leading unconstrained point: hold flat at next constrained altitude (never climb!)
      rawPts[i].plotAltM = rawPts[nextIdx].plotAltM;
    } else if (prevIdx !== -1) {
      // Trailing unconstrained point (e.g. MAPt before threshold)
      rawPts[i].plotAltM = Math.min(rawPts[prevIdx].plotAltM, Math.max(baseElevM, rawPts[i].gpAltM));
    } else {
      rawPts[i].plotAltM = Math.max(baseElevM, rawPts[i].gpAltM);
    }
  }

  // Y scale bounds
  const allAlts = [baseElevM];
  for (const p of rawPts) {
    allAlts.push(p.plotAltM);
    if (p.distRemNm <= 12) allAlts.push(p.gpAltM);
  }
  const rawMin = Math.min(...allAlts);
  const rawMax = Math.max(...allAlts);
  const yMin = Math.floor((rawMin - 60) / 100) * 100;
  const yMax = Math.ceil((rawMax + 180) / 200) * 200;
  const ySpan = Math.max(yMax - yMin, 300);

  // SVG dimensions (large, sharp canvas for clear viewing)
  const W = 720;
  const H = 265;
  const pad = { l: 52, r: 24, t: 28, b: 44 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  // X runs left (farther, totalNm) -> right (threshold, 0 NM)
  const xOf = (distRemNm) => pad.l + ((totalNm - distRemNm) / totalNm) * plotW;
  const yOf = (altM) => pad.t + (1 - (altM - yMin) / ySpan) * plotH;

  // Gridlines (4 horizontal steps)
  const yGridCount = 4;
  let gridHtml = '';
  for (let i = 0; i <= yGridCount; i++) {
    const val = yMin + (ySpan * i) / yGridCount;
    const y = yOf(val);
    gridHtml += `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.18)" stroke-width="1"/>`;
    gridHtml += `<text x="${pad.l - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#cbd5e1" font-size="11" font-family="monospace">${Math.round(val)}</text>`;
  }

  // Distance ticks (bottom axis)
  const xTicks = 4;
  for (let i = 0; i <= xTicks; i++) {
    const dRem = (totalNm * i) / xTicks;
    const x = xOf(dRem);
    gridHtml += `<line x1="${x.toFixed(1)}" y1="${pad.t}" x2="${x.toFixed(1)}" y2="${H - pad.b}" stroke="rgba(148,163,184,0.10)" stroke-width="1"/>`;
    gridHtml += `<text x="${x.toFixed(1)}" y="${H - pad.b + 15}" text-anchor="middle" fill="#cbd5e1" font-size="11" font-family="monospace">${dRem.toFixed(1)}</text>`;
  }

  // Ground / Runway baseline
  const groundY = yOf(baseElevM);
  const thrX = xOf(0);
  const groundHtml = `
    <line x1="${pad.l}" y1="${groundY.toFixed(1)}" x2="${W - pad.r}" y2="${groundY.toFixed(1)}" stroke="#64748b" stroke-width="1.2"/>
    <rect x="${(thrX - 10).toFixed(1)}" y="${(groundY - 2).toFixed(1)}" width="14" height="4" fill="#e2e8f0" rx="1"/>
  `;

  // Theoretical glidepath slope line: ONLY draw from FAF / final approach segment (never stretch backward 40 NM!)
  let fafDistNm = Math.min(totalNm, 10);
  for (let i = rawPts.length - 2; i >= 0; i--) {
    if (rawPts[i].alt.refM !== null && rawPts[i].distRemNm >= 1.5 && rawPts[i].distRemNm <= 12) {
      fafDistNm = rawPts[i].distRemNm;
      break;
    }
  }
  const maxGpDist = Math.min(fafDistNm, (yMax - baseElevM - tchM) / (1852 * tanVpa));
  const gpX1 = xOf(maxGpDist);
  const gpY1 = yOf(baseElevM + tchM + maxGpDist * 1852 * tanVpa);
  const gpX2 = xOf(0);
  const gpY2 = yOf(baseElevM + tchM);
  const gpAreaHtml = `
    <polygon points="${gpX1.toFixed(1)},${groundY.toFixed(1)} ${gpX1.toFixed(1)},${gpY1.toFixed(1)} ${gpX2.toFixed(1)},${gpY2.toFixed(1)} ${gpX2.toFixed(1)},${groundY.toFixed(1)}"
      fill="rgba(225,29,72,0.12)"/>
    <line x1="${gpX1.toFixed(1)}" y1="${gpY1.toFixed(1)}" x2="${gpX2.toFixed(1)}" y2="${gpY2.toFixed(1)}"
      stroke="#fb7185" stroke-width="1.6" stroke-dasharray="5 3"/>
  `;

  // Actual procedure descent polyline connecting constrained points
  const polyPts = rawPts.map((p) => `${xOf(p.distRemNm).toFixed(1)},${yOf(p.plotAltM).toFixed(1)}`).join(' ');
  const profileFillPts = `${xOf(rawPts[0].distRemNm).toFixed(1)},${groundY.toFixed(1)} ${polyPts} ${xOf(rawPts[rawPts.length - 1].distRemNm).toFixed(1)},${groundY.toFixed(1)}`;
  const profileLineHtml = `
    <polygon points="${profileFillPts}" fill="rgba(56,189,248,0.08)"/>
    <polyline points="${polyPts}" fill="none" stroke="#f43f5e" stroke-width="2" stroke-linejoin="round"/>
  `;

  // Segment slope gradient labels (between adjacent points with numeric alt)
  let segLabelsHtml = '';
  for (let i = 0; i < rawPts.length - 1; i++) {
    const a = rawPts[i];
    const b = rawPts[i + 1];
    const dNm = a.distRemNm - b.distRemNm;
    if (dNm < 0.8) continue;
    const dh = a.plotAltM - b.plotAltM;
    if (dh <= 10) continue;
    const deg = (Math.atan2(dh, dNm * 1852) * 180) / Math.PI;
    if (deg < 0.5 || deg > 8) continue;
    const mx = (xOf(a.distRemNm) + xOf(b.distRemNm)) / 2;
    const my = (yOf(a.plotAltM) + yOf(b.plotAltM)) / 2 - 5;
    segLabelsHtml += `<text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" text-anchor="middle" fill="#fda4af" font-size="10.5" font-family="monospace" font-weight="600">${deg.toFixed(1)}°</text>`;
  }

  // Waypoint markers, constraint bars, and non-overlapping labels
  let ptsHtml = '';
  let lastLabelX = -999;
  rawPts.forEach((p, idx) => {
    const x = xOf(p.distRemNm);
    const y = yOf(p.plotAltM);
    const barColor = p.isThr ? '#e2e8f0' : '#fda4af';

    // Vertical guide
    ptsHtml += `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${x.toFixed(1)}" y2="${groundY.toFixed(1)}" stroke="rgba(148,163,184,0.22)" stroke-width="0.9" stroke-dasharray="2 2"/>`;

    // Standard constraint bar(s)
    if (p.alt.kind === 'above' || p.alt.kind === 'at' || p.alt.kind === 'window') {
      ptsHtml += `<line x1="${(x - 6).toFixed(1)}" y1="${(y + 5).toFixed(1)}" x2="${(x + 6).toFixed(1)}" y2="${(y + 5).toFixed(1)}" stroke="${barColor}" stroke-width="1.6"/>`;
    }
    if (p.alt.kind === 'below' || p.alt.kind === 'at' || p.alt.kind === 'window') {
      ptsHtml += `<line x1="${(x - 6).toFixed(1)}" y1="${(y - 5).toFixed(1)}" x2="${(x + 6).toFixed(1)}" y2="${(y - 5).toFixed(1)}" stroke="${barColor}" stroke-width="1.6"/>`;
    }

    // Node dot
    ptsHtml += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${p.isThr || p.isMap ? 3.5 : 3}" fill="${p.isThr ? '#38bdf8' : '#0f172a'}" stroke="${p.isThr ? '#e0f2fe' : '#f43f5e'}" stroke-width="1.6"/>`;

    // Label placement (alternate height if close horizontally)
    const isEdge = idx === 0 || idx === rawPts.length - 1;
    const anchor = idx === 0 ? 'start' : idx === rawPts.length - 1 ? 'end' : 'middle';
    const closePrev = !isEdge && x - lastLabelX < 40;
    const altLabelY = closePrev ? Math.max(pad.t + 11, y - 24) : Math.max(pad.t + 11, y - 11);
    const fixLabelY = closePrev ? H - 4 : H - 15;
    lastLabelX = x;

    const altTxt = p.isThr ? `${Math.round(aptElevM)}m` : p.alt.text || '';
    if (altTxt) {
      ptsHtml += `<text x="${x.toFixed(1)}" y="${altLabelY.toFixed(1)}" text-anchor="${anchor}" fill="#f8fafc" font-size="11" font-family="monospace" font-weight="700">${altTxt}</text>`;
    }
    ptsHtml += `<text x="${x.toFixed(1)}" y="${fixLabelY.toFixed(1)}" text-anchor="${anchor}" fill="${p.isThr ? '#38bdf8' : '#e2e8f0'}" font-size="11" font-family="monospace" font-weight="600">${p.id}</text>`;
  });

  // Decision Height / Minimum Descent Altitude (DA/DH or MDA/MDH) reference line
  const procNameUp = String(proc.name || '').toUpperCase();
  const isIls = proc.subType === 'ILS' || proc.subType === 'ILS/DME' || /^I\d|ILS/.test(procNameUp);
  const isRnp = proc.subType === 'RNP' || proc.subType === 'RNP AR' || /^R\d|RNP|RNAV/.test(procNameUp);
  let minimaKind = 'DA';
  let minimaHgtM = null;
  let minimaAltM = null;
  let minimaIsRef = false;
  if (proc.minima && (Number.isFinite(Number(proc.minima.daM)) || Number.isFinite(Number(proc.minima.dhM)))) {
    minimaKind = proc.minima.kind === 'MDA' ? 'MDA' : 'DA';
    minimaHgtM = Number.isFinite(Number(proc.minima.dhM)) ? Number(proc.minima.dhM) : Number(proc.minima.daM) - baseElevM;
    minimaAltM = Number.isFinite(Number(proc.minima.daM)) ? Number(proc.minima.daM) : baseElevM + minimaHgtM;
  } else if (isIls) {
    minimaKind = 'DA';
    minimaHgtM = 60; // Standard CAT I reference DH 60m (200ft)
    minimaAltM = baseElevM + minimaHgtM;
    minimaIsRef = true;
  } else if (isRnp) {
    minimaKind = 'DA';
    minimaHgtM = 100; // Typical LNAV/VNAV reference
    minimaAltM = baseElevM + minimaHgtM;
    minimaIsRef = true;
  } else {
    minimaKind = 'MDA';
    minimaHgtM = 120; // Typical non-precision reference
    minimaAltM = baseElevM + minimaHgtM;
    minimaIsRef = true;
  }
  const dhFt = Math.round(minimaHgtM * 3.28084);
  const daFt = Math.round(minimaAltM * 3.28084);
  const daLabelShort = `${minimaIsRef ? '参考' : ''}${minimaKind} ${Math.round(minimaAltM)}m (${minimaKind === 'DA' ? 'DH' : 'MDH'} ${Math.round(minimaHgtM)}m/${dhFt}ft)`;
  const daY = yOf(Math.min(yMax, Math.max(yMin, minimaAltM)));
  const daDistNm = Math.min(totalNm, Math.max(0.1, (minimaAltM - baseElevM - tchM) / (1852 * tanVpa)));
  const daX = xOf(daDistNm);
  const daLineStartX = xOf(Math.min(totalNm, Math.max(maxGpDist, daDistNm + 4)));
  const daLineHtml = `
    <line x1="${daLineStartX.toFixed(1)}" y1="${daY.toFixed(1)}" x2="${thrX.toFixed(1)}" y2="${daY.toFixed(1)}"
      stroke="#f59e0b" stroke-width="1.3" stroke-dasharray="5 3" opacity="0.95"/>
    <line x1="${daX.toFixed(1)}" y1="${daY.toFixed(1)}" x2="${daX.toFixed(1)}" y2="${groundY.toFixed(1)}"
      stroke="#f59e0b" stroke-width="1" stroke-dasharray="2 2" opacity="0.7"/>
    <polygon points="${daX.toFixed(1)},${(daY - 4).toFixed(1)} ${(daX + 4).toFixed(1)},${daY.toFixed(1)} ${daX.toFixed(1)},${(daY + 4).toFixed(1)} ${(daX - 4).toFixed(1)},${daY.toFixed(1)}"
      fill="#f59e0b" stroke="#0f172a" stroke-width="0.9"/>
    <text x="${(thrX - 6).toFixed(1)}" y="${Math.max(pad.t + 12, daY - 6).toFixed(1)}" text-anchor="end"
      fill="#fbbf24" font-size="11" font-family="monospace" font-weight="700">${minimaIsRef ? '参考' : ''}${minimaKind} ${Math.round(minimaAltM)}m/${daFt}ft (${minimaKind === 'DA' ? 'DH' : 'MDH'} ${Math.round(minimaHgtM)}m/${dhFt}ft)</text>
  `;

  const angleLabel = hasExplicitVpa ? `VPA ${nominalVpa.toFixed(1)}° (${gpPct}%)` : `参考坡度 ${nominalVpa.toFixed(1)}° (${gpPct}%)`;
  return `
    <div class="approach-profile-box">
      <div class="approach-profile-header">
        <span>进近下降坡面 · ${formatIapDisplayName(proc)}</span>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="approach-profile-meta">${angleLabel} · ${daLabelShort} · 全程 ${totalNm.toFixed(1)} NM · 标高 ${Math.round(aptElevM)} m</span>
          <button type="button" class="profile-zoom-btn" data-action="zoom-profile">放大</button>
          <button type="button" class="profile-zoom-btn" data-action="close-profile">×</button>
        </div>
      </div>
      <svg viewBox="0 0 ${W} ${H}" class="approach-profile-svg" preserveAspectRatio="xMidYMid meet">
        ${gridHtml}
        ${gpAreaHtml}
        ${daLineHtml}
        ${profileLineHtml}
        ${groundHtml}
        ${segLabelsHtml}
        ${ptsHtml}
        <text x="${pad.l}" y="16" fill="#cbd5e1" font-size="11" font-family="monospace">高度 (m)</text>
        <text x="${W - pad.r}" y="16" text-anchor="end" fill="#fda4af" font-size="11" font-family="monospace" font-weight="700">${hasExplicitVpa ? `GP ${nominalVpa.toFixed(1)}°` : `Ref ${nominalVpa.toFixed(1)}°`}</text>
      </svg>
    </div>
  `;
}

function getOrCreateProfileFloat() {
  let el = document.getElementById('ndpProfileFloat');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ndpProfileFloat';
    el.className = 'ndp-profile-float hidden';
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'close-profile') {
        el.classList.add('hidden');
        el.classList.remove('zoomed');
      } else if (btn.dataset.action === 'zoom-profile') {
        const zoomed = el.classList.toggle('zoomed');
        btn.textContent = zoomed ? '还原' : '放大';
      }
    });
  }
  return el;
}

function showProcLegDrawer(proc) {
  const displayTitle = proc.type === 'IAP'
    ? `${formatIapDisplayName(proc)} (${proc.chartNo})`
    : `${proc.title} (${proc.chartNo})`;
  legDrawerTitle.textContent = displayTitle;
  const hasVpa = proc.legs.some((l) => Boolean(l.vpa));
  const profileHtml = proc.type === 'IAP' ? buildApproachProfileSvg(proc) : '';
  procLegDrawer.classList.toggle('has-profile', false);

  const floatEl = getOrCreateProfileFloat();
  if (profileHtml) {
    floatEl.innerHTML = profileHtml;
    floatEl.classList.remove('hidden');
  } else {
    floatEl.classList.add('hidden');
    floatEl.classList.remove('zoomed');
  }

  const rows = proc.legs
    .map((l, i) => {
      const alt = parseAltConstraint(l);
      const spd = formatSpeedConstraint(l);
      const vpa = formatVpaConstraint(l);
      return `
      <tr>
        <td>${i + 1}</td>
        <td>${l.pathTerm}${l.arcCenter ? `[${l.arcCenter},${l.arcRadiusNm}]` : ''}${l.missed ? ' <span style="color:#94a3b8;font-size:10px;">[复飞]</span>' : ''}</td>
        <td><strong>${l.fix || '-'}</strong>${l.flyover ? ' ◉' : ''}</td>
        <td>${l.course || '-'}</td>
        <td>${l.turn || '-'}</td>
        <td>${alt.kind !== 'none' ? alt.html : '-'}</td>
        <td>${spd || '-'}</td>
        ${hasVpa ? `<td>${vpa || '-'}</td>` : ''}
      </tr>`;
    })
    .join('');

  legDrawerBody.innerHTML = `
    <table class="leg-table">
      <thead>
        <tr><th>#</th><th>航径</th><th>定位点</th><th>航向</th><th>转弯</th><th>高度限制</th><th>速度</th>${hasVpa ? '<th>坡角</th>' : ''}</tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
  procLegDrawer.classList.remove('hidden');
}

function createArrowMarker(lat1, lon1, lat2, lon2, color) {
  const midLat = (lat1 + lat2) / 2;
  const midLon = (lon1 + lon2) / 2;
  const brg = initialBearing(lat1, lon1, lat2, lon2);
  return L.marker([midLat, midLon], {
    interactive: false,
    icon: L.divIcon({
      className: 'proc-arrow-icon',
      html: `<svg viewBox="0 0 16 16" width="14" height="14" style="transform:rotate(${brg}deg)">
        <polygon points="8,1 14,13 8,10 2,13" fill="${color}" stroke="#ffffff" stroke-width="1"/>
      </svg>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    }),
  });
}

function renderSelectedProcedures(fitNew = false) {
  proceduresLayer.clearLayers();
  if (state.selectedProcIds.size === 0) return;

  const wpLookup = buildWaypointLookup();
  const allBounds = [];

  for (const procId of state.selectedProcIds) {
    const proc = state.procedures.find((p) => p.id === procId);
    if (!proc) continue;

    const color = PROC_COLORS[proc.type] || '#0284c7';
    const pts = [];

    // For SID starting with VA/CA/FA (no fix on leg 1), anchor start at the departure runway threshold!
    if (proc.type === 'SID' && proc.runway && proc.legs.length > 0 && !proc.legs[0].fix) {
      const firstRwy = proc.runway.split('/')[0];
      const thr = wpLookup.get(`RW${firstRwy}`);
      if (thr) {
        pts.push({ lat: thr.lat, lon: thr.lon, label: `RW${firstRwy}`, leg: proc.legs[0] });
      }
    }

    const magVar = Number(state.currentAirportMeta?.magVar || 0);
    for (const leg of proc.legs) {
      if (!leg.fix) {
        // Project missed approach CA/VA/FA/CD vector leg (no fix, has magnetic course) as a 4 NM dashed gray segment
        if (leg.missed && leg.course && pts.length > 0) {
          const prev = pts[pts.length - 1];
          const crsMag = parseFloat(leg.course);
          if (Number.isFinite(crsMag)) {
            const crsTrue = (crsMag + magVar + 360) % 360;
            const dest = destinationPoint(prev.lat, prev.lon, crsTrue, 4 * 1852);
            pts.push({
              lat: dest.lat,
              lon: dest.lon,
              label: `${leg.pathTerm} ${String(Math.round(crsMag)).padStart(3, '0')}°`,
              leg: { ...leg, _virtualMissed: true },
            });
          }
        }
        continue;
      }
      const wp = wpLookup.get(leg.fix.toUpperCase());
      if (wp) {
        pts.push({ lat: wp.lat, lon: wp.lon, label: wp.id, leg });
      }
    }

    if (pts.length < 2) continue;

    // Build smooth path geometry: split normal vs missed approach legs so missed approach draws in gray!
    const MISSED_COLOR = '#94a3b8';
    const normalPathLatLngs = [];
    const missedPathLatLngs = [];
    const arrowItems = []; // { from, to, color }
    let hasEnteredMissed = false;

    for (let i = 0; i < pts.length - 1; i++) {
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const nextLeg = p2.leg;
      const isMissedSeg = Boolean(nextLeg.missed || p1.leg.missed);
      const segColor = isMissedSeg ? MISSED_COLOR : color;
      const targetPath = isMissedSeg ? missedPathLatLngs : normalPathLatLngs;

      if (!targetPath.length) {
        targetPath.push([p1.lat, p1.lon]);
      } else {
        const last = targetPath[targetPath.length - 1];
        if (last[0] !== p1.lat || last[1] !== p1.lon) {
          targetPath.push([p1.lat, p1.lon]);
        }
      }
      if (isMissedSeg) hasEnteredMissed = true;

      if ((nextLeg.pathTerm === 'RF' || nextLeg.pathTerm === 'AF') && nextLeg.arcCenter) {
        const center = wpLookup.get(nextLeg.arcCenter.toUpperCase());
        if (center) {
          const b1 = initialBearing(center.lat, center.lon, p1.lat, p1.lon);
          const b2 = initialBearing(center.lat, center.lon, p2.lat, p2.lon);
          const d1 = calcDistanceAndBearing(center.lat, center.lon, p1.lat, p1.lon).km * 1000;
          const d2 = calcDistanceAndBearing(center.lat, center.lon, p2.lat, p2.lon).km * 1000;

          // Sweep delta in the specified turn direction (R = clockwise +, L = counter-clockwise -)
          let delta = ((b2 - b1 + 540) % 360) - 180;
          if (nextLeg.turn === 'R' && delta < 0) delta += 360;
          else if (nextLeg.turn === 'L' && delta > 0) delta -= 360;

          const steps = Math.max(12, Math.ceil(Math.abs(delta) / 5));
          const arcPts = [];
          for (let s = 1; s <= steps; s++) {
            const frac = s / steps;
            const brg = (b1 + delta * frac + 360) % 360;
            const rInterp = d1 + (d2 - d1) * frac;
            const ap = s === steps ? { lat: p2.lat, lon: p2.lon } : destinationPoint(center.lat, center.lon, brg, rInterp);
            arcPts.push([ap.lat, ap.lon]);
            targetPath.push([ap.lat, ap.lon]);
          }
          const midIdx = Math.floor(arcPts.length / 2);
          const aFrom = midIdx > 0 ? arcPts[midIdx - 1] : [p1.lat, p1.lon];
          const aTo = arcPts[midIdx];
          arrowItems.push({ from: aFrom, to: aTo, color: segColor });
          continue;
        }
      }

      targetPath.push([p2.lat, p2.lon]);
      arrowItems.push({ from: [p1.lat, p1.lon], to: [p2.lat, p2.lon], color: segColor });
    }

    if (normalPathLatLngs.length >= 2) {
      allBounds.push(...normalPathLatLngs);
      const line = L.polyline(normalPathLatLngs, {
        color,
        weight: 3.2,
        opacity: 0.9,
        dashArray: proc.type === 'IAP' ? '8 5' : null,
      });
      line.bindTooltip(`${proc.title} (${proc.chartNo})`, { sticky: true });
      line.on('click', () => showProcLegDrawer(proc));
      line.addTo(proceduresLayer);
    }

    if (missedPathLatLngs.length >= 2) {
      allBounds.push(...missedPathLatLngs);
      const missedLine = L.polyline(missedPathLatLngs, {
        color: MISSED_COLOR,
        weight: 2.5,
        opacity: 0.85,
        dashArray: '6 5',
      });
      missedLine.bindTooltip(`${proc.title} · 复飞段 (Missed Approach)`, { sticky: true });
      missedLine.on('click', () => showProcLegDrawer(proc));
      missedLine.addTo(proceduresLayer);
    }

    // Direction arrows on each segment / RF arc midpoint
    for (const item of arrowItems) {
      createArrowMarker(item.from[0], item.from[1], item.to[0], item.to[1], item.color).addTo(proceduresLayer);
    }

    // Highlight fixes & altitude/speed constraints along the procedure
    for (const pt of pts) {
      const ptColor = pt.leg.missed ? MISSED_COLOR : color;
      L.circleMarker([pt.lat, pt.lon], {
        radius: pt.leg.flyover ? 6.5 : 4.5,
        color: ptColor,
        fillColor: '#ffffff',
        fillOpacity: 1,
        weight: 2.2,
      }).addTo(proceduresLayer);

      L.marker([pt.lat, pt.lon], {
        interactive: false,
        zIndexOffset: pt.leg.alt || pt.leg.speed || pt.leg.vpa ? 400 : 200,
        icon: L.divIcon({
          className: 'proc-constraint-label',
          html: buildConstraintBadgeHtml(pt, ptColor),
          iconSize: null,
          iconAnchor: [-8, 12],
        }),
      }).addTo(proceduresLayer);
    }
  }

  if (fitNew && allBounds.length > 0) {
    map.fitBounds(allBounds, { padding: [55, 55], maxZoom: 12 });
  }
}

// ======================= AIRPORT GROUND (RUNWAYS, STANDS, 2A/2P OVERLAY) =======================
function renderRunways() {
  runwaysLayer.clearLayers();
  rwyCountEl.textContent = state.runways.length;

  runwayCards.innerHTML = state.runways
    .map(
      (r) => `
      <div class="rwy-card" data-rwy="${r.id}">
        <strong>RWY ${r.id}</strong>
        <span>${r.lengthM}×${r.widthM}m · ${r.trueBrg}°T</span>
      </div>`
    )
    .join('');

  runwayCards.querySelectorAll('.rwy-card').forEach((card) => {
    card.addEventListener('click', () => {
      const rwy = state.runways.find((r) => r.id === card.dataset.rwy);
      if (rwy) map.fitBounds(rwy.polygon, { padding: [80, 80], maxZoom: 15 });
    });
  });

  if (!state.showRunways) return;

  for (const r of state.runways) {
    // Runway asphalt polygon
    const poly = L.polygon(r.polygon, {
      color: '#0f172a',
      weight: 1.5,
      fillColor: '#1e293b',
      fillOpacity: 0.9,
    });
    poly.bindPopup(`
      <div class="wp-popup">
        <div class="wp-popup-header">
          <span class="wp-popup-id">RWY ${r.id}</span>
          <span class="wp-popup-cat" style="background:#0284c722;color:#38bdf8;border:1px solid #0284c755">跑道</span>
        </div>
        <div class="wp-popup-grid">
          <span class="wp-popup-label">长 × 宽</span><span class="wp-popup-val">${r.lengthM} m × ${r.widthM} m</span>
          <span class="wp-popup-label">真方位</span><span class="wp-popup-val">${r.endA.trueBrg || r.trueBrg}° / ${r.endB.trueBrg || ''}°</span>
          <span class="wp-popup-label">磁方位</span><span class="wp-popup-val">${r.endA.magBrg || '-'}° / ${r.endB.magBrg || '-'}°</span>
          <span class="wp-popup-label">入口标高</span><span class="wp-popup-val">${r.endA.designator}: ${r.endA.thrElev || '-'} | ${r.endB.designator}: ${r.endB.thrElev || '-'}</span>
        </div>
      </div>
    `);
    poly.addTo(runwaysLayer);

    // Centerline & extended final approach centerlines (2 NM each side)
    const brgAB = initialBearing(r.endA.lat, r.endA.lon, r.endB.lat, r.endB.lon);
    const extA = destinationPoint(r.endA.lat, r.endA.lon, (brgAB + 180) % 360, 2200);
    const extB = destinationPoint(r.endB.lat, r.endB.lon, brgAB, 2200);

    L.polyline(
      [
        [extA.lat, extA.lon],
        [r.endA.lat, r.endA.lon],
      ],
      { color: '#64748b', weight: 1.2, dashArray: '5 5', interactive: false }
    ).addTo(runwaysLayer);

    L.polyline(
      [
        [r.endB.lat, r.endB.lon],
        [extB.lat, extB.lon],
      ],
      { color: '#64748b', weight: 1.2, dashArray: '5 5', interactive: false }
    ).addTo(runwaysLayer);

    // Runway end designator badges
    for (const end of [r.endA, r.endB]) {
      L.marker([end.lat, end.lon], {
        interactive: false,
        icon: L.divIcon({
          className: 'rwy-end-label',
          html: end.designator,
          iconSize: [28, 16],
          iconAnchor: [14, 8],
        }),
      }).addTo(runwaysLayer);
    }
  }
}

function renderStands() {
  standsLayer.clearLayers();
  standCountEl.textContent = state.stands.length;

  const q = state.standSearch.trim().toLowerCase();
  const filtered = state.stands.filter((s) => !q || s.id.toLowerCase().includes(q) || s.coordCompact.toLowerCase().includes(q));

  // Render sidebar stand list
  if (!filtered.length) {
    standList.innerHTML = `<div class="empty-state">没有匹配的停机位</div>`;
  } else {
    const frag = document.createDocumentFragment();
    for (const s of filtered.slice(0, 300)) {
      const row = document.createElement('div');
      row.className = 'wp-row';
      row.innerHTML = `
        <div class="wp-id"><span class="dot" style="background:#4f46e5;"></span><span>${s.id}</span></div>
        <div class="wp-coord">${s.coordCompact}</div>
        <div class="wp-src">${s.chartNo || '0P'}</div>
      `;
      row.addEventListener('click', () => {
        if (!state.showStands) {
          state.showStands = true;
          chkShowStands.checked = true;
          renderStands();
        }
        map.flyTo([s.lat, s.lon], 16, { duration: 0.5 });
      });
      frag.appendChild(row);
    }
    standList.innerHTML = '';
    standList.appendChild(frag);
  }

  if (!state.showStands) return;

  for (const s of filtered) {
    const dot = L.circleMarker([s.lat, s.lon], {
      radius: 3.5,
      color: '#312e81',
      fillColor: '#6366f1',
      fillOpacity: 0.9,
      weight: 1,
    });
    dot.bindPopup(`
      <div class="wp-popup">
        <div class="wp-popup-header">
          <span class="wp-popup-id">停机位 ${s.id}</span>
          <span class="wp-popup-cat" style="background:#6366f122;color:#818cf8;border:1px solid #6366f155">停机位</span>
        </div>
        <div class="wp-popup-grid">
          <span class="wp-popup-label">WGS-84</span><span class="wp-popup-val">${s.coordCompact}</span>
          <span class="wp-popup-label">十进制度</span><span class="wp-popup-val">${s.lat.toFixed(6)}, ${s.lon.toFixed(6)}</span>
          <span class="wp-popup-label">来源</span><span class="wp-popup-val">${s.sourceFile}</span>
        </div>
      </div>
    `);
    dot.bindTooltip(s.id, {
      permanent: true,
      direction: 'top',
      offset: [0, -4],
      className: 'stand-label',
    });
    dot.addTo(standsLayer);
  }
}

function renderOverlaySelect() {
  const prev = state.activeOverlayId;
  overlayChartSelect.innerHTML =
    `<option value="none">关闭航图叠加</option>` +
    state.overlayCharts
      .map((c) => `<option value="${c.id}" ${prev === c.id ? 'selected' : ''}>${c.label}</option>`)
      .join('');
}

async function applyChartOverlay(overlayId, zoomToOverlay = false) {
  chartOverlayLayer.clearLayers();
  state.activeOverlayId = overlayId;

  if (overlayId === 'none') {
    overlayMetaText.textContent = '选择 2P-1（停机位置/滑行道图）或 2A-1（机场图）即可精准叠加显示滑行道与航站楼';
    return;
  }

  const item = state.overlayCharts.find((c) => c.id === overlayId);
  if (!item || !item.georef) {
    overlayMetaText.textContent = '该航图缺少配准控制点，请先加载对应机场的 0P 停机位或 AD 2.12 跑道数据';
    return;
  }

  overlayMetaText.textContent = `正在渲染并配准 ${item.label}...`;

  try {
    let cached = renderedOverlayCache.get(item.id);
    if (!cached) {
      let pdfDoc;
      if (item.pdfBuffer) {
        pdfDoc = await pdfjsLib.getDocument({ data: item.pdfBuffer.slice(0) }).promise;
      } else {
        const buf = await fetchChartPdfBytes(item.url);
        pdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
      }
      cached = await renderGeoreferencedPdfOverlay(pdfDoc, item.georef, {
        renderScale: 1.8,
        maxOutSize: 2400,
        opacity: state.overlayOpacity,
      });
      renderedOverlayCache.set(item.id, cached);
    }

    cached.overlay.setOpacity(state.overlayOpacity);
    cached.baseBounds = cached.baseBounds || cached.bounds;
    loadOverlayCalibToInputs(item.id);
    cached.overlay.addTo(chartOverlayLayer);
    applyOverlayNudge(cached, false);
    updateDragAlignVisuals();
    overlayMetaText.textContent = `已配准：${item.georef.method} · 拟合误差 RMSE ≈ ${item.georef.fit.rmseM}m`;

    if (zoomToOverlay) {
      map.fitBounds(cached.overlay.getBounds(), { padding: [30, 30], maxZoom: 15 });
    }
  } catch (err) {
    console.error('Overlay render error:', err);
    overlayMetaText.textContent = `航图渲染失败: ${err.message}`;
  }
}

function getAllOverlayCalibs() {
  try {
    return JSON.parse(localStorage.getItem(OVERLAY_CALIB_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveOverlayCalib(overlayId) {
  if (!overlayId || overlayId === 'none') return;
  const all = getAllOverlayCalibs();
  all[overlayId] = {
    dx: Number(nudgeDx.value) || 0,
    dy: Number(nudgeDy.value) || 0,
    scale: Number(nudgeScale.value) || 100,
    rot: Number(nudgeRot.value) || 0,
  };
  localStorage.setItem(OVERLAY_CALIB_STORAGE_KEY, JSON.stringify(all));
}

function loadOverlayCalibToInputs(overlayId) {
  const saved = getAllOverlayCalibs()[overlayId];
  nudgeDx.value = saved ? String(saved.dx) : '0';
  nudgeDy.value = saved ? String(saved.dy) : '0';
  nudgeScale.value = saved ? String(saved.scale) : '100';
  nudgeRot.value = saved ? String(saved.rot) : '0';
}

function applyOverlayNudge(cached, persist = true) {
  if (!cached || !cached.baseBounds) return;
  const dxM = Number(nudgeDx.value) || 0;
  const dyM = Number(nudgeDy.value) || 0;
  const scaleFactor = Math.max(0.5, Math.min(2.0, (Number(nudgeScale.value) || 100) / 100));
  const rotDeg = Number(nudgeRot.value) || 0;

  const [[s, w], [n, e]] = cached.baseBounds;
  const cLat = (s + n) / 2;
  const cLon = (w + e) / 2;
  const dLat = (n - s) * 0.5 * scaleFactor;
  const dLon = (e - w) * 0.5 * scaleFactor;

  const latOff = dyM / 111320;
  const lonOff = dxM / (111320 * Math.cos((cLat * Math.PI) / 180));

  cached.overlay.setBounds([
    [cLat - dLat + latOff, cLon - dLon + lonOff],
    [cLat + dLat + latOff, cLon + dLon + lonOff],
  ]);

  const imgEl = cached.overlay.getElement();
  if (imgEl) {
    // Preserve Leaflet's translate3d positioning and append rotation cleanly
    const baseTransform = (imgEl.style.transform || '').replace(/\s*rotate\([^)]*\)/g, '');
    imgEl.style.transformOrigin = 'center center';
    imgEl.style.transform = rotDeg !== 0 ? `${baseTransform} rotate(${rotDeg}deg)` : baseTransform;
  }

  if (persist) saveOverlayCalib(state.activeOverlayId);
}

// Re-apply rotation after Leaflet zoom/pan updates img transform
map.on('zoomend moveend', () => {
  const cached = renderedOverlayCache.get(state.activeOverlayId);
  if (cached && (Number(nudgeRot.value) || 0) !== 0) {
    applyOverlayNudge(cached, false);
  }
});

function updateDragAlignVisuals() {
  const mapEl = map.getContainer();
  const active = state.dragAlignMode && state.activeOverlayId !== 'none';
  mapEl.classList.toggle('drag-align-mode', active);
  btnDragAlign.classList.toggle('active', active);
  btnDragAlign.textContent = active ? '✅ 完成拖动校准（正在拖动航图）' : '✋ 开启拖动校准航图';

  if (active) {
    map.dragging.disable();
  } else {
    map.dragging.enable();
  }

  const cached = renderedOverlayCache.get(state.activeOverlayId);
  const imgEl = cached?.overlay?.getElement();
  if (imgEl) {
    imgEl.classList.toggle('drag-align-active', active);
  }
}

// Direct Mouse Drag-to-Align Handler on Map Container
let isDraggingOverlay = false;
let dragStartLatLng = null;
let dragStartDx = 0;
let dragStartDy = 0;

map.on('mousedown', (e) => {
  if (!state.dragAlignMode || state.activeOverlayId === 'none') return;
  const cached = renderedOverlayCache.get(state.activeOverlayId);
  if (!cached) return;
  isDraggingOverlay = true;
  dragStartLatLng = e.latlng;
  dragStartDx = Number(nudgeDx.value) || 0;
  dragStartDy = Number(nudgeDy.value) || 0;
});

map.on('mousemove', (e) => {
  if (!isDraggingOverlay || !dragStartLatLng) return;
  const cached = renderedOverlayCache.get(state.activeOverlayId);
  if (!cached) return;

  const dLat = e.latlng.lat - dragStartLatLng.lat;
  const dLon = e.latlng.lng - dragStartLatLng.lng;
  const cosLat = Math.cos((dragStartLatLng.lat * Math.PI) / 180);

  const deltaY = dLat * 111320;
  const deltaX = dLon * 111320 * cosLat;

  nudgeDx.value = String(Math.round(dragStartDx + deltaX));
  nudgeDy.value = String(Math.round(dragStartDy + deltaY));
  applyOverlayNudge(cached, false);
});

window.addEventListener('mouseup', () => {
  if (isDraggingOverlay) {
    isDraggingOverlay = false;
    dragStartLatLng = null;
    saveOverlayCalib(state.activeOverlayId);
  }
});

function zoomToAirportArea() {
  if (state.runways.length > 0) {
    const pts = state.runways.flatMap((r) => r.polygon);
    map.fitBounds(pts, { padding: [60, 60], maxZoom: 14 });
  } else if (state.stands.length > 0) {
    map.fitBounds(state.stands.map((s) => [s.lat, s.lon]), { padding: [50, 50], maxZoom: 15 });
  }
}

// ======================= CHART DIRECTORY & PDF PREVIEW =======================
function getCurrentAirportIcao(chartItem = null) {
  if (chartItem?.icao && /^[A-Z]{4}$/i.test(chartItem.icao)) return chartItem.icao.toUpperCase();
  if (chartItem?.url) {
    const m = String(chartItem.url).match(/icao=([A-Z]{4})/i);
    if (m) return m[1].toUpperCase();
  }
  const firstUrl = state.chartDirectory?.[0]?.url || '';
  const m1 = firstUrl.match(/icao=([A-Z]{4})/i);
  if (m1) return m1[1].toUpperCase();
  const selVal = airportSelect?.value || '';
  const m2 = selVal.match(/([A-Z]{4})(?:\.json)?$/i);
  if (m2) return m2[1].toUpperCase();
  return '';
}

function renderChartDirectory() {
  tabBadgeDirectory.textContent = state.chartDirectory.length;

  const counts = {
    all: state.chartDirectory.length,
    '机场细则': 0,
    '机场/地面': 0,
    '离场图 (SID)': 0,
    '进场/数据 (STAR)': 0,
    '进近图 (IAP)': 0,
  };
  for (const c of state.chartDirectory) {
    if (counts[c.group] !== undefined) counts[c.group]++;
  }
  for (const [k, v] of Object.entries(counts)) {
    const el = dirGroupFilters.querySelector(`[data-dcount="${k}"]`);
    if (el) el.textContent = v;
  }

  const q = state.dirSearch.trim().toLowerCase();
  const filtered = state.chartDirectory.filter((c) => {
    if (state.dirGroupFilter !== 'all' && c.group !== state.dirGroupFilter) return false;
    if (q) {
      const hay = `${c.pageNo} ${c.name} ${c.fileName} ${c.group} ${c.chartType || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    chartDirList.innerHTML = `<div class="empty-state">没有匹配的航图</div>`;
    return;
  }

  const shortGroup = (g) =>
    ({
      '机场细则': '细则',
      '机场/地面': '地面',
      '离场图 (SID)': 'SID',
      '进场/数据 (STAR)': 'STAR',
      '进近图 (IAP)': 'IAP',
    }[g] || '其他');

  const curIcao = getCurrentAirportIcao();
  const btnHfCur = document.getElementById('btnHfCurrentAirport');
  if (btnHfCur && !btnHfCur.disabled) {
    btnHfCur.textContent = curIcao ? `⬇ 下载 ${curIcao} ZIP` : '⬇ 下载本场 ZIP';
  }

  const frag = document.createDocumentFragment();
  for (const c of filtered) {
    const row = document.createElement('div');
    row.className = `dir-row ${state.activePreviewFile === c.fileName ? 'active' : ''}`;
    row.innerHTML = `
      <span class="dir-page-badge" title="${c.pageNo}">${c.pageNo}</span>
      <span class="dir-name" title="${c.name} (${c.fileName})">${c.name}${c.isModify ? '<span class="dir-mod-tag">修订</span>' : ''}</span>
      <span class="dir-group">${shortGroup(c.group)}</span>
      <button type="button" class="dir-dl-btn" title="单击直接下载 ${c.fileName}">⬇</button>
    `;
    const dlBtn = row.querySelector('.dir-dl-btn');
    if (dlBtn) {
      dlBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (dlBtn.disabled) return;
        dlBtn.disabled = true;
        dlBtn.textContent = '…';
        try {
          await downloadSingleChartDirect(getCurrentAirportIcao(c), c.fileName);
          dlBtn.textContent = '✓';
          setTimeout(() => { dlBtn.textContent = '⬇'; dlBtn.disabled = false; }, 1500);
        } catch (err) {
          dlBtn.textContent = '!';
          showStatus(`下载失败: ${err.message || err}`, true);
          setTimeout(() => { dlBtn.textContent = '⬇'; dlBtn.disabled = false; }, 2000);
        }
      });
    }
    row.addEventListener('click', () => openPdfPreview(c));
    frag.appendChild(row);
  }
  chartDirList.innerHTML = '';
  chartDirList.appendChild(frag);
}

let previewPdfDoc = null;
let previewPageNum = 1;
let previewScale = 1.0;
let previewRotation = 0;
let previewRenderTask = null;

async function renderPreviewPage() {
  if (!previewPdfDoc) return;
  if (previewRenderTask) {
    try { previewRenderTask.cancel(); } catch {}
    previewRenderTask = null;
  }

  const page = await previewPdfDoc.getPage(previewPageNum);
  const baseVp = page.getViewport({ scale: 1, rotation: previewRotation });

  // Auto-fit width/height on initial load (previewScale === 0)
  if (previewScale <= 0) {
    const availW = Math.max(300, pdfCanvasWrap.clientWidth - 40);
    const availH = Math.max(300, pdfCanvasWrap.clientHeight - 40);
    previewScale = Math.min(availW / baseVp.width, availH / baseVp.height, 2.2);
    previewScale = Math.max(0.5, Number(previewScale.toFixed(2)));
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vp = page.getViewport({ scale: previewScale, rotation: previewRotation });
  const renderVp = page.getViewport({ scale: previewScale * dpr, rotation: previewRotation });

  pdfPreviewCanvas.width = Math.ceil(renderVp.width);
  pdfPreviewCanvas.height = Math.ceil(renderVp.height);
  pdfPreviewCanvas.style.width = `${Math.ceil(vp.width)}px`;
  pdfPreviewCanvas.style.height = `${Math.ceil(vp.height)}px`;

  const ctx = pdfPreviewCanvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pdfPreviewCanvas.width, pdfPreviewCanvas.height);

  pdfPageInfo.textContent = `${previewPageNum} / ${previewPdfDoc.numPages}`;
  pdfZoomInfo.textContent = `${Math.round(previewScale * 100)}%`;

  previewRenderTask = page.render({ canvasContext: ctx, viewport: renderVp });
  try {
    await previewRenderTask.promise;
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.error('Preview render error:', err);
  }
  syncAndRedrawPdfAnnotations();
}

async function openPdfPreview(chartItem) {
  state.activePreviewFile = chartItem.fileName;
  pdfPreviewPageNo.textContent = chartItem.pageNo || 'PDF';
  pdfPreviewTitle.textContent = chartItem.name || chartItem.fileName;
  pdfPreviewFile.textContent = chartItem.fileName;
  const curIcao = getCurrentAirportIcao(chartItem);
  const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  btnOpenPdfNewTab.href = isLocal ? chartItem.url : getHfSingleChartUrl(curIcao, chartItem.fileName, false);
  const btnDlHf = document.getElementById('btnDownloadPdfHf');
  if (btnDlHf) {
    btnDlHf.onclick = async () => {
      if (btnDlHf.disabled) return;
      btnDlHf.disabled = true;
      const orig = btnDlHf.textContent;
      btnDlHf.textContent = '下载中...';
      try {
        await downloadSingleChartDirect(curIcao, chartItem.fileName);
        btnDlHf.textContent = '✅ 已下载';
      } catch (err) {
        showStatus(`下载失败: ${err.message || err}`, true);
        btnDlHf.textContent = '下载失败';
      } finally {
        setTimeout(() => { btnDlHf.textContent = orig; btnDlHf.disabled = false; }, 1500);
      }
    };
  }
  pdfPreviewPane.classList.remove('hidden');
  pdfLoadingHint.classList.remove('hidden');
  renderChartDirectory();

  try {
    const buf = await fetchChartPdfBytes(chartItem.url);
    previewPdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
    previewPageNum = 1;
    previewScale = 0; // trigger auto-fit
    previewRotation = 0;
    await renderPreviewPage();
  } catch (err) {
    console.error('Failed to load chart PDF:', err);
    showStatus(`加载航图 ${chartItem.fileName} 失败: ${err.message}`, true);
  } finally {
    pdfLoadingHint.classList.add('hidden');
  }
}

function closePdfPreview() {
  state.activePreviewFile = null;
  previewPdfDoc = null;
  pdfPreviewPane.classList.add('hidden');
  renderChartDirectory();
}

btnPdfPrev.addEventListener('click', () => {
  if (previewPdfDoc && previewPageNum > 1) {
    previewPageNum--;
    renderPreviewPage();
  }
});
btnPdfNext.addEventListener('click', () => {
  if (previewPdfDoc && previewPageNum < previewPdfDoc.numPages) {
    previewPageNum++;
    renderPreviewPage();
  }
});
btnPdfZoomIn.addEventListener('click', () => {
  if (!previewPdfDoc) return;
  previewScale = Math.min(3.5, Number((previewScale * 1.2).toFixed(2)));
  renderPreviewPage();
});
btnPdfZoomOut.addEventListener('click', () => {
  if (!previewPdfDoc) return;
  previewScale = Math.max(0.4, Number((previewScale / 1.2).toFixed(2)));
  renderPreviewPage();
});
btnPdfRotate.addEventListener('click', () => {
  if (!previewPdfDoc) return;
  previewRotation = (previewRotation + 90) % 360;
  renderPreviewPage();
});

btnClosePdfPreview.addEventListener('click', closePdfPreview);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !pdfPreviewPane.classList.contains('hidden')) {
    closePdfPreview();
  }
});

dirSearchInput.addEventListener('input', () => {
  state.dirSearch = dirSearchInput.value;
  renderChartDirectory();
});

dirGroupFilters.querySelectorAll('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    state.dirGroupFilter = pill.dataset.group;
    dirGroupFilters.querySelectorAll('.pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    renderChartDirectory();
  });
});

// ======================= MASTER RENDER =======================
function renderAll(shouldFitBounds = false) {
  tabBadgeWaypoints.textContent = state.waypoints.length;
  tabBadgeProcedures.textContent = state.procedures.length;
  tabBadgeGround.textContent = state.runways.length + state.stands.length;

  renderChartTags();
  renderCategoryCounts();
  const filteredWp = getFilteredWaypoints();
  renderWaypointList(filteredWp);
  renderMapMarkers(filteredWp, shouldFitBounds);

  renderProcedureFilters();
  renderProcedureList();
  renderSelectedProcedures(false);

  renderRunways();
  renderStands();
  renderOverlaySelect();
  renderChartDirectory();
}

// ======================= MEASUREMENT TOOL =======================
function toggleMeasureMode() {
  state.measureMode = !state.measureMode;
  btnMeasure.classList.toggle('active', state.measureMode);
  measureBanner.classList.toggle('hidden', !state.measureMode);
  if (!state.measureMode) clearMeasure();
  else measureText.textContent = '测距模式：请在画布上点击起点（或点击任意航路点）';
}

function clearMeasure() {
  state.measurePoints = [];
  measureLayer.clearLayers();
  if (state.measureMode) measureText.textContent = '测距模式：请在画布上点击起点（或点击任意航路点）';
}

function addMeasurePoint(lat, lon, label = null) {
  if (state.measurePoints.length >= 2) clearMeasure();
  const ptLabel = label || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  state.measurePoints.push({ lat, lon, label: ptLabel });

  L.circleMarker([lat, lon], {
    radius: 6,
    color: '#0284c7',
    fillColor: '#ffffff',
    fillOpacity: 1,
    weight: 2.2,
  }).addTo(measureLayer);

  if (state.measurePoints.length === 1) {
    measureText.textContent = `起点: ${ptLabel} — 请点击终点`;
  } else if (state.measurePoints.length === 2) {
    const [p1, p2] = state.measurePoints;
    const { km, nm, bearing } = calcDistanceAndBearing(p1.lat, p1.lon, p2.lat, p2.lon);
    L.polyline([[p1.lat, p1.lon], [p2.lat, p2.lon]], {
      color: '#0284c7',
      weight: 2.5,
      dashArray: '6 6',
    }).addTo(measureLayer);
    measureText.textContent = `${p1.label} → ${p2.label} | ${nm.toFixed(2)} NM (${km.toFixed(2)} km) | 真航向 ${bearing.toFixed(1)}°T`;
  }
}

map.on('click', (e) => {
  if (state.measureMode) {
    addMeasurePoint(e.latlng.lat, e.latlng.lng);
    return;
  }
  if (!state.dragAlignMode && airwaysState.highlightedCode) {
    clearAirwayHighlight();
    map.closePopup();
  }
});

map.on('mousemove', (e) => {
  const { lat, lng } = e.latlng;
  cursorCoords.textContent = `WGS-84: ${toDms(lat, 'N', 'S')} ${toDms(lng, 'E', 'W')} (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
});

// ======================= BROWSER PDF UPLOAD (ALL NAIP TYPES) =======================
async function handlePdfFiles(fileList) {
  const pdfFiles = Array.from(fileList).filter((f) => /\.pdf$/i.test(f.name));
  if (!pdfFiles.length) {
    showStatus('请选择有效的 PDF 航图文件', true);
    return;
  }

  if (!chkAppendMode.checked) {
    state.waypoints = [];
    state.charts = [];
    state.stands = [];
    state.runways = [];
    state.procedures = [];
    state.overlayCharts = [];
    state.selectedProcIds.clear();
    renderedOverlayCache.clear();
    chartOverlayLayer.clearLayers();
    state.activeOverlayId = 'none';
  }

  const summary = [];
  const pendingAd219 = [];
  const pendingOverlays = [];

  for (const file of pdfFiles) {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
      const name = file.name;

      // Content-aware classification (supports both new-format 0W/0P/0C/2A/2P and old-format 4E/4F..4J/2)
      const p1 = await doc.getPage(1);
      const tc1 = await p1.getTextContent();
      const p1Text = tc1.items.map((i) => i.str.trim()).join(' ');

      const is0P = /0P-.*\.pdf$/i.test(name) || (p1Text.includes('停机位坐标') && !p1Text.includes('机场图'));
      const is0C = /0C-.*\.pdf$/i.test(name) || (p1Text.includes('航径') && p1Text.includes('定位点'));
      const isOverlay2A = /2A-.*\.pdf$/i.test(name) || /^[A-Z]{4}-2\.pdf$/i.test(name) || (p1Text.includes('标高和跑道长宽') && p1Text.includes('跑道边灯'));
      const isOverlay2P = /2P-.*\.pdf$/i.test(name) || p1Text.includes('停机位置图');
      const is0W = /0W-.*\.pdf$/i.test(name) || p1Text.includes('航路点坐标');

      if (is0P) {
        const res = await parseStandsFromPdfDoc(doc, name);
        state.stands = state.stands.filter((s) => s.sourceFile !== name).concat(res.stands);
        summary.push(`${res.stands.length} 停机位`);
      } else if (is0C) {
        const res = await parseProceduresFrom0CPdfDoc(doc, name);
        state.procedures = state.procedures.filter((p) => p.sourceFile !== name).concat(res.procedures);
        summary.push(`${res.procedures.length} 飞行程序`);
      } else if (isOverlay2A || isOverlay2P) {
        const kind = isOverlay2A ? '2A' : '2P';
        pendingOverlays.push({ name, kind, buf, doc });
        if (isOverlay2A) {
          const inlineStands = await parseStandsFromPdfDoc(doc, name);
          if (inlineStands.stands.length > 0) {
            state.stands = state.stands.filter((s) => s.sourceFile !== name).concat(inlineStands.stands);
            summary.push(`${inlineStands.stands.length} 停机位`);
          }
        }
      } else if (is0W) {
        const res = await parseWaypointsFromPdfDoc(doc, name);
        state.waypoints = state.waypoints.filter((w) => w.sourceFile !== name).concat(res.waypoints);
        state.charts = state.charts.filter((c) => c.fileName !== name).concat([{ ...res.meta, count: res.waypoints.length }]);
        summary.push(`${res.waypoints.length} 航路点`);
      } else {
        // Try AD 2 (AD 2.19 + AD 2.12), fallback to 0W
        const ad219 = await parseAd219FromPdfDoc(doc, name);
        if (ad219.navaids.length > 0) {
          pendingAd219.push(ad219);
          state.charts = state.charts.filter((c) => c.fileName !== name).concat([{ ...ad219.meta, count: ad219.navaids.length }]);
          const rwys = await parseRunwaysFromPdfDoc(doc, ad219.navaids, name);
          if (rwys.length) {
            state.runways = state.runways.filter((r) => r.sourceFile !== name).concat(rwys);
            summary.push(`${rwys.length} 跑道`);
          }
        } else {
          const res = await parseWaypointsFromPdfDoc(doc, name);
          state.waypoints = state.waypoints.filter((w) => w.sourceFile !== name).concat(res.waypoints);
          state.charts = state.charts.filter((c) => c.fileName !== name).concat([{ ...res.meta, count: res.waypoints.length }]);
          summary.push(`${res.waypoints.length} 航路点`);
        }
      }
    } catch (err) {
      console.error('Parse error:', file.name, err);
      showStatus(`解析 ${file.name} 失败: ${err.message}`, true);
    }
  }

  for (const ad of pendingAd219) {
    const merged = mergeAd219IntoWaypoints(state.waypoints, ad.navaids);
    state.waypoints = merged.waypoints;
    summary.push(`${ad.navaids.length} 台站/ILS`);
  }

  for (const ov of pendingOverlays) {
    const georef = await computeChartGeoref(ov.doc, { stands: state.stands, runways: state.runways });
    state.overlayCharts = state.overlayCharts.filter((c) => c.id !== ov.name);
    renderedOverlayCache.delete(ov.name);
    state.overlayCharts.push({
      id: ov.name,
      kind: ov.kind,
      label: ov.kind === '2A' ? `机场图 (${ov.name.replace(/\.pdf$/i, '')})` : `停机位置图 (${ov.name.replace(/\.pdf$/i, '')})`,
      pdfBuffer: ov.buf,
      georef,
    });
    summary.push(`叠加图 ${ov.name}`);
  }

  applySavedOverrides();
  showStatus(`已解析 ${pdfFiles.length} 个 PDF：${summary.join('，') || '完成'}`);
  renderAll(true);
}

// ======================= MANUAL NAVAID OVERRIDES =======================
function loadOverrides() {
  try {
    return JSON.parse(localStorage.getItem(OVERRIDES_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}
function saveOverride(id, patch) {
  const all = loadOverrides();
  all[id] = { ...(all[id] || {}), ...patch };
  localStorage.setItem(OVERRIDES_STORAGE_KEY, JSON.stringify(all));
}
function applySavedOverrides() {
  const overrides = loadOverrides();
  for (const w of state.waypoints) {
    if (overrides[w.id]) Object.assign(w, overrides[w.id]);
  }
}

const editModal = document.getElementById('editModal');
const editModalTitle = document.getElementById('editModalTitle');
const editForm = document.getElementById('editForm');
let editingWaypoint = null;

function openEditModal(w) {
  editingWaypoint = w;
  editModalTitle.textContent = `编辑台站参数 · ${w.id}`;
  document.getElementById('editNavaidName').value = w.navaidName || '';
  document.getElementById('editNavaidType').value = w.navaidType || '';
  document.getElementById('editFrequency').value = w.frequency || '';
  document.getElementById('editChannel').value = w.channel || '';
  document.getElementById('editHours').value = w.hours || '';
  document.getElementById('editDmeElevation').value = w.dmeElevation || '';
  document.getElementById('editRemarks').value = w.remarks || '';
  editModal.classList.remove('hidden');
}
function closeEditModal() {
  editModal.classList.add('hidden');
  editingWaypoint = null;
}

document.getElementById('btnCloseModal').addEventListener('click', closeEditModal);
document.getElementById('btnCancelModal').addEventListener('click', closeEditModal);
editModal.addEventListener('click', (e) => {
  if (e.target === editModal) closeEditModal();
});
editForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!editingWaypoint) return;
  const patch = {
    navaidName: document.getElementById('editNavaidName').value.trim(),
    navaidType: document.getElementById('editNavaidType').value.trim(),
    frequency: document.getElementById('editFrequency').value.trim(),
    channel: document.getElementById('editChannel').value.trim(),
    hours: document.getElementById('editHours').value.trim(),
    dmeElevation: document.getElementById('editDmeElevation').value.trim(),
    remarks: document.getElementById('editRemarks').value.trim(),
  };
  Object.assign(editingWaypoint, patch);
  saveOverride(editingWaypoint.id, patch);
  const target = editingWaypoint;
  closeEditModal();
  renderAll(false);
  selectWaypoint(target, false);
  showStatus(`已保存 ${target.id} 的台站参数`);
});

map.on('popupopen', (e) => {
  const btn = e.popup.getElement()?.querySelector('.btn-edit-wp');
  if (btn) {
    btn.addEventListener('click', () => {
      const key = decodeURIComponent(btn.dataset.wpKey);
      const wp = state.waypoints.find((x) => wpKey(x) === key);
      if (wp) openEditModal(wp);
    });
  }
});

// ======================= LOAD MULTI-AIRPORT DATASETS =======================
let airportsIndex = [];
let charts2613Index = null;
let charts2613IndexPromise = null;

async function ensureCharts2613Index() {
  if (charts2613Index) return charts2613Index;
  if (!charts2613IndexPromise) {
    charts2613IndexPromise = fetch('./data/charts_2613_index.json?v=20261229b', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        charts2613Index = j;
        return j;
      })
      .catch(() => null);
  }
  return charts2613IndexPromise;
}

async function applyActiveChartCycleDirectory(shouldRender = true) {
  const cycle = getChartCycle();
  const icao = (state.currentIcao || getCurrentAirportIcao() || '').toUpperCase();
  if (cycle === '2613' && icao) {
    const idx = await ensureCharts2613Index();
    const entry = idx?.airports?.[icao];
    if (entry && Array.isArray(entry.charts) && entry.charts.length > 0) {
      state.chartDirectory = entry.charts.map((c) => ({
        name: c.name,
        pageNo: c.pageNo,
        chartType: c.chartType || '',
        group: c.group || '其他航图',
        isModify: false,
        fileName: c.fileName,
        url: `/api/chart?icao=${encodeURIComponent(icao)}&file=${encodeURIComponent(c.fileName)}&cycle=2613`,
      }));
    } else {
      state.chartDirectory = state.baseChartDirectory || [];
    }
  } else {
    state.chartDirectory = state.baseChartDirectory || [];
  }
  if (shouldRender) {
    renderChartDirectory();
  }
}

// Airports whose physical aerodrome changed between AIRAC cycles (e.g. ZBHH: 2606 白塔 -> 2613 盛乐)
const CYCLE_AIRPORT_OVERRIDES = {
  ZBHH: {
    '2606': { url: './data/airports/ZBHH.json', label: 'ZBHH 呼和浩特/白塔 (2606)' },
    '2613': { url: './data/airports/ZBHH_2613.json', label: 'ZBHH 呼和浩特/盛乐 (2613)' },
  },
};

function resolveCycleAirportUrl(url, label = '') {
  const m = String(url || '').match(/airports\/([A-Z]{4})(?:_\d{4})?\.json/i);
  if (!m) return { url, label };
  const icao = m[1].toUpperCase();
  const cycle = getChartCycle();
  const ov = CYCLE_AIRPORT_OVERRIDES[icao]?.[cycle];
  if (ov) return { url: ov.url, label: ov.label };
  return { url, label };
}

let procCyclesIndexPromise = null;
function ensureProcCyclesIndex() {
  if (!procCyclesIndexPromise) {
    procCyclesIndexPromise = fetch('./data/procedures_cycles_index.json?v=20261229q', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return procCyclesIndexPromise;
}

async function applyActiveCycleProcedures(icao, cycle = getChartCycle()) {
  const code = String(icao || '').toUpperCase();
  if (!code || CYCLE_AIRPORT_OVERRIDES[code]) return false;
  const idx = await ensureProcCyclesIndex();
  if (!idx || !Array.isArray(idx.diffAirports) || !idx.diffAirports.includes(code)) return false;
  const expectedCount = idx[cycle]?.[code];
  if (expectedCount === 0) {
    state.procedures = [];
    return true;
  }
  if (expectedCount == null) return false;
  const url = `./data/procedures_${cycle}/${code}.json?v=20261229q`;
  try {
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) return false;
    const procs = await resp.json();
    if (Array.isArray(procs)) {
      state.procedures = procs;
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

async function loadAirportDataset(url, label = '') {
  try {
    const resolved = resolveCycleAirportUrl(url, label);
    url = resolved.url;
    label = resolved.label;
    const bustUrl = `${url}${url.includes('?') ? '&' : '?'}v=20261229q`;
    const resp = await fetch(bustUrl, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    state.waypoints = data.waypoints || [];
    state.charts = data.charts || [];
    state.stands = data.stands || [];
    state.runways = data.runways || [];
    state.procedures = data.procedures || [];
    state.overlayCharts = data.overlayCharts || [];
    state.baseChartDirectory = data.chartDirectory || [];
    state.currentIcao = (data.icao || '').toUpperCase();
    state.currentAirportMeta = data;
    state.chartDirectory = state.baseChartDirectory;
    await applyActiveCycleProcedures(state.currentIcao, getChartCycle());
    await applyActiveChartCycleDirectory(false);

    // Populate runway summary cards for HMT / official eAIP airports when no polygon geometry exists
    if (data.isHmt && Array.isArray(data.runwaySummary) && data.runwaySummary.length > 0 && (!data.runways || data.runways.length === 0)) {
      const rwyCardsEl = document.getElementById('runwayCards');
      if (rwyCardsEl) {
        rwyCardsEl.innerHTML = `<div class="ground-card" style="margin-top:6px;font-size:11.5px;line-height:1.5;">
          <div style="font-weight:700;color:#38bdf8;margin-bottom:4px;">${data.icao} ${data.airportName || ''} · 官方 eAIP 摘要</div>
          <div><b>所属机构：</b>${data.region || '—'} · <b>FIR：</b>${data.fir || '—'}</div>
          <div><b>标高：</b>${data.elevM ?? '—'} m (${data.elevFt || '—'})</div>
          <div><b>进近频率：</b>${data.appCallsign || '—'} ${(data.appFreqs || []).join(' / ')}</div>
          <div style="margin-top:4px;"><b>跑道：</b><br/>${data.runwaySummary.map((r) => `• ${r}`).join('<br/>')}</div>
          ${data.eaipUrl ? `<div style="margin-top:6px;"><a href="${data.eaipUrl}" target="_blank" rel="noopener" style="color:#34d399;text-decoration:underline;">↗ 打开当地民航局官方 eAIP 原文</a></div>` : ''}
        </div>`;
      }
    }
    closePdfPreview();
    state.selectedProcIds.clear();
    state.activeOverlayId = 'none';
    chartOverlayLayer.clearLayers();
    renderedOverlayCache.clear();
    procLegDrawer.classList.add('hidden');
    state.chartFilter = 'all';
    state.categoryFilter = 'all';
    state.search = '';
    searchInput.value = '';
    btnClearSearch.classList.add('hidden');
    applySavedOverrides();

    const title = label || `${data.icao || ''} ${data.airportName || ''}`.trim() || '机场数据';
    showStatus(
      `已加载 ${title}：${state.waypoints.length} 航路点/台站 · ${state.procedures.length} 飞行程序 · ${state.runways.length} 跑道 · ${state.stands.length} 停机位`
    );
    renderAll(true);
  } catch (err) {
    console.warn('Dataset load failed:', err);
    showStatus('请拖拽 NAIP PDF 航图文件开始解析');
    renderAll(false);
  }
}

async function initAirports() {
  try {
    const resp = await fetch('./data/airports_index.json');
    if (resp.ok) {
      airportsIndex = await resp.json();
      if (airportsIndex.length > 0) {
        airportSelect.innerHTML = airportsIndex
          .map((a) => `<option value="${a.url}">${a.label}</option>`)
          .join('');
        const dl = document.getElementById('airportJumpDatalist');
        if (dl) {
          dl.innerHTML = airportsIndex
            .map((a) => `<option value="${a.icao}">${a.label}</option>`)
            .join('');
        }
        // Support deep linking from Section 1 (enroute.html?icao=XXXX&cycle=2613)
        const params = new URLSearchParams(window.location.search);
        const qCycle = params.get('cycle');
        if (qCycle === '2606' || qCycle === '2613') {
          setChartCycle(qCycle);
        }
        const qIcao = (params.get('icao') || '').trim().toUpperCase();
        const target = qIcao
          ? airportsIndex.find((a) => a.icao === qIcao) || airportsIndex[0]
          : airportsIndex[0];
        if (target && airportSelect) airportSelect.value = target.url;
        await loadAirportDataset(target.url, target.label);
        return;
      }
    }
  } catch (err) {
    console.warn('No airports_index.json, falling back to default_waypoints.json', err);
  }
  airportSelect.innerHTML = `<option value="./data/default_waypoints.json">默认机场</option>`;
  await loadAirportDataset('./data/default_waypoints.json');
}

// ======================= EXPORTS =======================
function downloadFile(content, fileName, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

document.getElementById('btnExportJson').addEventListener('click', () => {
  downloadFile(
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        waypoints: getFilteredWaypoints(),
        runways: state.runways,
        stands: state.stands,
        procedures: state.procedures,
      },
      null,
      2
    ),
    'navdata_export.json',
    'application/json'
  );
});

document.getElementById('btnExportCsv').addEventListener('click', () => {
  const data = getFilteredWaypoints();
  const header = ['ID', 'Latitude', 'Longitude', 'OriginalCoord', 'Format', 'Category', 'NavaidName', 'NavaidType', 'Frequency', 'Channel', 'Hours', 'DmeElevation', 'Remarks', 'Airport', 'ChartNo', 'SourceFile'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = data.map((w) =>
    [w.id, w.lat, w.lon, w.coordCompact, w.format, w.category, w.navaidName, w.navaidType, w.frequency, w.channel, w.hours, w.dmeElevation, w.remarks, w.airport, w.chartNo, w.sourceFile]
      .map(esc)
      .join(',')
  );
  downloadFile('\uFEFF' + [header.join(','), ...rows].join('\r\n'), 'waypoints.csv', 'text/csv;charset=utf-8');
});

document.getElementById('btnExportGeoJson').addEventListener('click', () => {
  const features = [
    ...getFilteredWaypoints().map((w) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [w.lon, w.lat] },
      properties: { featureType: 'waypoint', id: w.id, category: w.category, frequency: w.frequency, coordCompact: w.coordCompact },
    })),
    ...state.runways.map((r) => ({
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [[...r.polygon.map(([la, lo]) => [lo, la]), [r.polygon[0][1], r.polygon[0][0]]]],
      },
      properties: { featureType: 'runway', id: r.id, lengthM: r.lengthM, widthM: r.widthM },
    })),
    ...state.stands.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { featureType: 'stand', id: s.id },
    })),
  ];
  downloadFile(JSON.stringify({ type: 'FeatureCollection', features }, null, 2), 'navdata.geojson', 'application/geo+json');
});

// ======================= UI EVENT LISTENERS =======================
dropZone.addEventListener('click', () => pdfFileInput.click());
pdfFileInput.addEventListener('change', (e) => {
  if (e.target.files?.length) {
    handlePdfFiles(e.target.files);
    e.target.value = '';
  }
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  dragOverlay.classList.remove('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragOverlay.classList.add('hidden');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dragOverlay.classList.add('hidden');
  if (e.dataTransfer?.files?.length) handlePdfFiles(e.dataTransfer.files);
});

searchInput.addEventListener('input', () => {
  state.search = searchInput.value;
  btnClearSearch.classList.toggle('hidden', !state.search);
  renderAll(false);
});
btnClearSearch.addEventListener('click', () => {
  state.search = '';
  searchInput.value = '';
  btnClearSearch.classList.add('hidden');
  renderAll(false);
});

categoryFilters.querySelectorAll('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    state.categoryFilter = pill.dataset.cat;
    categoryFilters.querySelectorAll('.pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    renderAll(false);
  });
});

// Procedure UI events
procTypeFilters.querySelectorAll('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    state.procTypeFilter = pill.dataset.ptype;
    procTypeFilters.querySelectorAll('.pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    renderProcedureList();
  });
});
procRunwaySelect.addEventListener('change', () => {
  state.procRunwayFilter = procRunwaySelect.value;
  renderProcedureList();
});
procSearchInput.addEventListener('input', () => {
  state.procSearch = procSearchInput.value;
  renderProcedureList();
});
btnClearProcs.addEventListener('click', () => {
  state.selectedProcIds.clear();
  procLegDrawer.classList.add('hidden');
  renderProcedureList();
  renderSelectedProcedures(false);
});
btnCloseLegDrawer.addEventListener('click', () => procLegDrawer.classList.add('hidden'));

// Ground UI events
overlayChartSelect.addEventListener('change', () => {
  if (overlayChartSelect.value === 'none') {
    state.dragAlignMode = false;
    updateDragAlignVisuals();
  }
  applyChartOverlay(overlayChartSelect.value, overlayChartSelect.value !== 'none');
});
btnDragAlign.addEventListener('click', () => {
  if (state.activeOverlayId === 'none') {
    showStatus('请先在上方选择要叠加的航图（如 ZSYW-2 或 ZLXY-2P-1）', true);
    return;
  }
  state.dragAlignMode = !state.dragAlignMode;
  updateDragAlignVisuals();
  if (state.dragAlignMode) {
    showStatus('已开启拖动校准：直接在画布上按住鼠标左键拖动航图，松开自动保存');
  } else {
    showStatus('已退出拖动校准，恢复画布平移');
  }
});
overlayOpacity.addEventListener('input', () => {
  const val = Number(overlayOpacity.value);
  state.overlayOpacity = val / 100;
  overlayOpacityVal.textContent = `${val}%`;
  const cached = renderedOverlayCache.get(state.activeOverlayId);
  if (cached) cached.overlay.setOpacity(state.overlayOpacity);
});
[nudgeDx, nudgeDy, nudgeScale, nudgeRot].forEach((inp) => {
  inp.addEventListener('input', () => {
    const cached = renderedOverlayCache.get(state.activeOverlayId);
    if (cached) applyOverlayNudge(cached, true);
  });
});
btnResetNudge.addEventListener('click', () => {
  nudgeDx.value = '0';
  nudgeDy.value = '0';
  nudgeScale.value = '100';
  nudgeRot.value = '0';
  const cached = renderedOverlayCache.get(state.activeOverlayId);
  if (cached) applyOverlayNudge(cached, true);
});
chkShowRunways.addEventListener('change', () => {
  state.showRunways = chkShowRunways.checked;
  renderRunways();
});
chkShowStands.addEventListener('change', () => {
  state.showStands = chkShowStands.checked;
  renderStands();
});
chkShowWaypoints.addEventListener('change', () => {
  state.showWaypoints = chkShowWaypoints.checked;
  renderMapMarkers(getFilteredWaypoints(), false);
});
standSearchInput.addEventListener('input', () => {
  state.standSearch = standSearchInput.value;
  renderStands();
});
btnZoomAirport.addEventListener('click', zoomToAirportArea);
btnQuickAirport.addEventListener('click', zoomToAirportArea);

// Top toolbar events
airportSelect.addEventListener('change', () => {
  const opt = airportSelect.selectedOptions[0];
  if (opt && opt.value) {
    loadAirportDataset(opt.value, opt.textContent);
  }
});
btnClear.addEventListener('click', () => {
  state.waypoints = [];
  state.charts = [];
  state.stands = [];
  state.runways = [];
  state.procedures = [];
  state.overlayCharts = [];
  state.selectedProcIds.clear();
  state.activeOverlayId = 'none';
  chartOverlayLayer.clearLayers();
  clearMeasure();
  showStatus('已清空所有数据');
  renderAll(false);
});
btnToggleLabels.addEventListener('click', () => {
  state.showLabels = !state.showLabels;
  btnToggleLabels.classList.toggle('active', state.showLabels);
  renderMapMarkers(getFilteredWaypoints(), false);
});
btnFitBounds.addEventListener('click', () => renderMapMarkers(getFilteredWaypoints(), true));
btnMeasure.addEventListener('click', toggleMeasureMode);
btnClearMeasure.addEventListener('click', clearMeasure);

basemapSelect.addEventListener('change', (e) => {
  const next = BASEMAPS[e.target.value];
  if (next && next !== currentBasemap) {
    map.removeLayer(currentBasemap);
    next.addTo(map);
    currentBasemap = next;
  }
});

// ======================= CHINA ENROUTE AIRWAYS (ENR 3.2 & 3.3) =======================
const SERIES_COLORS = {
  A: '#0284c7',
  B: '#0369a1',
  G: '#2563eb',
  R: '#1d4ed8',
  H: '#0d9488',
  J: '#0f766e',
  V: '#059669',
  W: '#64748b',
  X: '#475569',
  RNAV: '#9333ea',
};

const airwaysState = {
  loaded: false,
  visible: false,
  data: null,
  activeSeries: new Set(['A', 'B', 'G', 'R', 'H', 'J', 'V', 'W', 'X', 'RNAV']),
  highlightedCode: null,
};

async function ensureChinaAirwaysLoaded() {
  if (airwaysState.loaded) return true;
  try {
    showStatus('正在加载全国航路网数据...');
    const resp = await fetch('./data/china_airways.json');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    airwaysState.data = await resp.json();
    airwaysState.loaded = true;
    airwaysTotalTag.textContent = `${airwaysState.data.totalAirways} 条`;
    renderAirwaySeriesChips();
    showStatus(
      `已加载中国航路网：${airwaysState.data.totalAirways} 条航路 · ${airwaysState.data.totalUniqueWaypoints} 个航路点`
    );
    return true;
  } catch (err) {
    console.error('Failed to load china_airways.json:', err);
    showStatus(`加载全国航路网失败: ${err.message}`, true);
    return false;
  }
}

function renderAirwaySeriesChips() {
  if (!airwaysState.data) return;
  const counts = airwaysState.data.seriesCounts || {};
  const order = ['A', 'B', 'G', 'R', 'H', 'J', 'V', 'W', 'X', 'RNAV'];
  airwaySeriesChips.innerHTML = order
    .filter((s) => counts[s] > 0)
    .map((s) => {
      const active = airwaysState.activeSeries.has(s) ? 'active' : '';
      const color = SERIES_COLORS[s] || '#0284c7';
      return `<button class="series-chip ${active}" data-series="${s}" style="--chip-color:${color}">
        <span class="chip-dot"></span>${s} (${counts[s]})
      </button>`;
    })
    .join('');

  airwaySeriesChips.querySelectorAll('.series-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const s = btn.dataset.series;
      if (airwaysState.activeSeries.has(s)) airwaysState.activeSeries.delete(s);
      else airwaysState.activeSeries.add(s);
      btn.classList.toggle('active', airwaysState.activeSeries.has(s));
      renderChinaAirways();
    });
  });
}

function renderChinaAirways() {
  chinaAirwaysLayer.clearLayers();
  if (!airwaysState.visible || !airwaysState.data) return;

  for (const aw of airwaysState.data.airways) {
    if (!airwaysState.activeSeries.has(aw.s)) continue;
    const color = SERIES_COLORS[aw.s] || '#64748b';
    const isMajor = ['A', 'B', 'G', 'R', 'RNAV'].includes(aw.s);
    const latlngs = aw.p.map((pt) => [pt[1], pt[2]]);

    const line = L.polyline(latlngs, {
      renderer: airwaysCanvasRenderer,
      color,
      weight: isMajor ? 1.8 : 1.1,
      opacity: isMajor ? 0.72 : 0.45,
      dashArray: aw.s === 'RNAV' ? '5 4' : null,
    });
    line.bindTooltip(`${aw.c} (${aw.s}系列 · ${aw.p[0][0]}→${aw.p[aw.p.length - 1][0]})`, {
      sticky: true,
    });
    line.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      highlightAirway(aw, false);
    });
    line.addTo(chinaAirwaysLayer);
  }
}

function highlightAirway(aw, fit = true) {
  airwayHighlightLayer.clearLayers();
  airwaysState.highlightedCode = aw.c;
  btnClearAirwayHighlight.classList.remove('hidden');

  const color = SERIES_COLORS[aw.s] || '#0284c7';
  const latlngs = aw.p.map((pt) => [pt[1], pt[2]]);

  const poly = L.polyline(latlngs, {
    color: '#ea580c',
    weight: 3.6,
    opacity: 0.95,
  }).addTo(airwayHighlightLayer);

  let totalKm = 0;
  let totalNm = 0;
  for (const sg of aw.g || []) {
    if (sg[1]) totalKm += sg[1];
    if (sg[2]) totalNm += sg[2];
  }

  const ptsPreview = aw.p.map((pt) => pt[0]).join(' → ');
  const midPt = latlngs[Math.floor(latlngs.length / 2)];
  L.popup({ maxWidth: 340 })
    .setLatLng(midPt)
    .setContent(`
      <div class="wp-popup">
        <div class="wp-popup-header">
          <span class="wp-popup-id">${aw.c}</span>
          <span class="wp-popup-cat" style="background:${color}22;color:${color};border:1px solid ${color}55">${aw.s} 系列航路</span>
        </div>
        <div class="wp-popup-grid">
          <span class="wp-popup-label">起止点</span><span class="wp-popup-val">${aw.p[0][0]} → ${aw.p[aw.p.length - 1][0]}</span>
          <span class="wp-popup-label">航路点数</span><span class="wp-popup-val">${aw.p.length} 个</span>
          ${totalKm ? `<span class="wp-popup-label">总长度</span><span class="wp-popup-val">${totalKm} km (${totalNm} NM)</span>` : ''}
        </div>
        <div class="wp-popup-remarks">${ptsPreview}</div>
      </div>
    `)
    .openOn(map);

  for (const pt of aw.p) {
    const marker = L.circleMarker([pt[1], pt[2]], {
      radius: pt[3] ? 4.5 : 3.5,
      color: '#ea580c',
      fillColor: pt[3] ? '#ea580c' : '#ffffff',
      fillOpacity: 1,
      weight: 1.8,
    }).addTo(airwayHighlightLayer);
    marker.bindTooltip(pt[0], {
      permanent: aw.p.length <= 25,
      direction: 'top',
      offset: [0, -4],
      className: 'wp-label-tooltip',
    });
  }

  if (fit) {
    map.fitBounds(poly.getBounds(), { padding: [50, 50], maxZoom: 9 });
  }
}

function clearAirwayHighlight() {
  airwayHighlightLayer.clearLayers();
  airwaysState.highlightedCode = null;
  btnClearAirwayHighlight.classList.add('hidden');
}

btnChinaAirways.addEventListener('click', async () => {
  if (!airwaysState.visible) {
    const ok = await ensureChinaAirwaysLoaded();
    if (!ok) return;
    airwaysState.visible = true;
    btnChinaAirways.classList.add('active');
    airwaysPanel.classList.remove('hidden');
    renderChinaAirways();
  } else if (airwaysPanel.classList.contains('hidden')) {
    airwaysPanel.classList.remove('hidden');
  } else {
    airwaysState.visible = false;
    btnChinaAirways.classList.remove('active');
    airwaysPanel.classList.add('hidden');
    chinaAirwaysLayer.clearLayers();
    clearAirwayHighlight();
  }
});

btnCloseAirwaysPanel.addEventListener('click', () => airwaysPanel.classList.add('hidden'));
btnClearAirwayHighlight.addEventListener('click', clearAirwayHighlight);

btnAirwaysAll.addEventListener('click', () => {
  airwaysState.activeSeries = new Set(['A', 'B', 'G', 'R', 'H', 'J', 'V', 'W', 'X', 'RNAV']);
  renderAirwaySeriesChips();
  renderChinaAirways();
});

btnAirwaysNone.addEventListener('click', () => {
  airwaysState.activeSeries.clear();
  renderAirwaySeriesChips();
  renderChinaAirways();
});

btnAirwaysZoomChina.addEventListener('click', () => {
  map.fitBounds([[17.5, 74.0], [52.5, 134.5]], { padding: [20, 20] });
});

airwaySearchInput.addEventListener('input', () => {
  const q = airwaySearchInput.value.trim().toUpperCase();
  if (!q || !airwaysState.data) {
    airwaySearchResults.classList.add('hidden');
    airwaySearchResults.innerHTML = '';
    return;
  }
  const matches = airwaysState.data.airways
    .filter((aw) => aw.c.includes(q) || aw.p.some((pt) => pt[0].includes(q)))
    .slice(0, 30);

  if (!matches.length) {
    airwaySearchResults.innerHTML = `<div class="empty-state" style="padding:8px;">无匹配航路</div>`;
    airwaySearchResults.classList.remove('hidden');
    return;
  }

  airwaySearchResults.innerHTML = matches
    .map(
      (aw) => `<div class="airway-res-item" data-code="${aw.c}" data-series="${aw.s}">
        <span class="airway-res-code">${aw.c}</span>
        <span class="airway-res-path">${aw.p[0][0]} → ${aw.p[aw.p.length - 1][0]} (${aw.p.length}点)</span>
      </div>`
    )
    .join('');
  airwaySearchResults.classList.remove('hidden');

  airwaySearchResults.querySelectorAll('.airway-res-item').forEach((el) => {
    el.addEventListener('click', () => {
      const aw = airwaysState.data.airways.find(
        (x) => x.c === el.dataset.code && x.s === el.dataset.series
      );
      if (aw) highlightAirway(aw, true);
    });
  });
});

// ======================= CHINA CIVIL AIRPORTS (AD 1.3.2) =======================
const airportsState = {
  loaded: false,
  visible: false,
  data: null,
  regionFilter: 'all',
  showLabels: true,
};

function createAirportMarkerIcon(isImported) {
  const color = isImported ? '#059669' : '#1d4ed8';
  const size = isImported ? 18 : 14;
  return L.divIcon({
    className: 'wp-marker-icon',
    html: `<svg viewBox="0 0 20 20" width="${size}" height="${size}">
      <circle cx="10" cy="10" r="6" fill="#ffffff" stroke="${color}" stroke-width="2.2" />
      <line x1="10" y1="1.5" x2="10" y2="4.2" stroke="${color}" stroke-width="2" />
      <line x1="10" y1="15.8" x2="10" y2="18.5" stroke="${color}" stroke-width="2" />
      <line x1="1.5" y1="10" x2="4.2" y2="10" stroke="${color}" stroke-width="2" />
      <line x1="15.8" y1="10" x2="18.5" y2="10" stroke="${color}" stroke-width="2" />
      <circle cx="10" cy="10" r="2.2" fill="${color}" />
    </svg>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

async function ensureChinaAirportsLoaded() {
  if (airportsState.loaded) return true;
  try {
    showStatus('正在加载全国民航机场数据...');
    const resp = await fetch('./data/china_airports.json');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    airportsState.data = await resp.json();
    airportsState.loaded = true;
    airportsTotalTag.textContent = `${airportsState.data.totalAirports} 座`;
    renderAirportRegionChips();
    showStatus(`已加载全国民航机场：${airportsState.data.totalAirports} 座`);
    return true;
  } catch (err) {
    console.error('Failed to load china_airports.json:', err);
    showStatus(`加载全国机场失败: ${err.message}`, true);
    return false;
  }
}

function renderAirportRegionChips() {
  if (!airportsState.data) return;
  const byReg = airportsState.data.byRegion || {};
  const regions = ['all', ...Object.keys(byReg)];
  airportRegionChips.innerHTML = regions
    .map((r) => {
      const label = r === 'all' ? `全部 (${airportsState.data.totalAirports})` : `${r.replace('管理局', '')} (${byReg[r]})`;
      const active = airportsState.regionFilter === r ? 'active' : '';
      return `<button class="series-chip ${active}" data-region="${r}" style="--chip-color:#1d4ed8">${label}</button>`;
    })
    .join('');

  airportRegionChips.querySelectorAll('.series-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      airportsState.regionFilter = btn.dataset.region;
      renderAirportRegionChips();
      renderChinaAirports();
    });
  });
}

function renderChinaAirports() {
  chinaAirportsLayer.clearLayers();
  if (!airportsState.visible || !airportsState.data) return;

  const importedMap = new Map(airportsIndex.map((a) => [a.icao.toUpperCase(), a]));

  for (const ap of airportsState.data.airports) {
    if (airportsState.regionFilter !== 'all' && ap.region !== airportsState.regionFilter) continue;

    const imported = importedMap.get(ap.icao);
    const marker = L.marker([ap.lat, ap.lon], {
      icon: createAirportMarkerIcon(Boolean(imported)),
      zIndexOffset: imported ? 350 : 200,
    });

    const jumpBtnHtml = imported
      ? `<div class="wp-popup-footer"><button class="btn btn-primary btn-xs btn-jump-airport" data-icao="${ap.icao}">打开该机场详图</button></div>`
      : '';

    marker.bindPopup(`
      <div class="wp-popup">
        <div class="wp-popup-header">
          <span class="wp-popup-id">${ap.icao}${ap.iata ? `/${ap.iata}` : ''} · ${ap.name}</span>
          <span class="wp-popup-cat" style="background:${imported ? '#05966922' : '#1d4ed822'};color:${imported ? '#34d399' : '#60a5fa'};border:1px solid ${imported ? '#05966955' : '#1d4ed855'}">${imported ? '已解析详图' : '民航机场'}</span>
        </div>
        <div class="wp-popup-grid">
          <span class="wp-popup-label">所属管理局</span><span class="wp-popup-val">${ap.region || '-'}</span>
          <span class="wp-popup-label">ARP 坐标</span><span class="wp-popup-val">${ap.coordCompact}</span>
          <span class="wp-popup-label">十进制度</span><span class="wp-popup-val">${ap.lat.toFixed(5)}, ${ap.lon.toFixed(5)}</span>
          <span class="wp-popup-label">机场标高</span><span class="wp-popup-val">${[ap.elevM, ap.elevFt].filter(Boolean).join(' / ') || '-'}</span>
        </div>
        ${jumpBtnHtml}
      </div>
    `);

    if (airportsState.showLabels) {
      marker.bindTooltip(`${ap.icao} ${ap.name}`, {
        permanent: true,
        direction: 'right',
        offset: [7, 0],
        className: `airport-label-tooltip ${imported ? 'imported' : ''}`,
      });
    }

    marker.addTo(chinaAirportsLayer);
  }
}

map.on('popupopen', (e) => {
  const jumpBtn = e.popup.getElement()?.querySelector('.btn-jump-airport');
  if (jumpBtn) {
    jumpBtn.addEventListener('click', () => {
      const target = airportsIndex.find((a) => a.icao === jumpBtn.dataset.icao);
      if (target) {
        airportSelect.value = target.url;
        loadAirportDataset(target.url, target.label);
        map.closePopup();
      }
    });
  }
});

btnChinaAirports.addEventListener('click', async () => {
  if (!airportsState.visible) {
    const ok = await ensureChinaAirportsLoaded();
    if (!ok) return;
    airportsState.visible = true;
    btnChinaAirports.classList.add('active');
    airwaysPanel.classList.add('hidden');
    airportsPanel.classList.remove('hidden');
    renderChinaAirports();
  } else if (airportsPanel.classList.contains('hidden')) {
    airwaysPanel.classList.add('hidden');
    airportsPanel.classList.remove('hidden');
  } else {
    airportsState.visible = false;
    btnChinaAirports.classList.remove('active');
    airportsPanel.classList.add('hidden');
    chinaAirportsLayer.clearLayers();
  }
});

btnCloseAirportsPanel.addEventListener('click', () => airportsPanel.classList.add('hidden'));
chkAirportLabels.addEventListener('change', () => {
  airportsState.showLabels = chkAirportLabels.checked;
  renderChinaAirports();
});
btnAirportsZoomChina.addEventListener('click', () => {
  map.fitBounds([[17.5, 74.0], [52.5, 134.5]], { padding: [20, 20] });
});

airportSearchInput.addEventListener('input', () => {
  const q = airportSearchInput.value.trim().toLowerCase();
  if (!q || !airportsState.data) {
    airportSearchResults.classList.add('hidden');
    airportSearchResults.innerHTML = '';
    return;
  }
  const matches = airportsState.data.airports
    .filter((ap) => `${ap.icao} ${ap.iata} ${ap.name} ${ap.region}`.toLowerCase().includes(q))
    .slice(0, 25);

  if (!matches.length) {
    airportSearchResults.innerHTML = `<div class="empty-state" style="padding:8px;">无匹配机场</div>`;
    airportSearchResults.classList.remove('hidden');
    return;
  }

  airportSearchResults.innerHTML = matches
    .map(
      (ap) => `<div class="airway-res-item" data-icao="${ap.icao}">
        <span class="airway-res-code">${ap.icao}${ap.iata ? `/${ap.iata}` : ''}</span>
        <span class="airway-res-path">${ap.name} (${ap.elevM || '-'})</span>
      </div>`
    )
    .join('');
  airportSearchResults.classList.remove('hidden');

  airportSearchResults.querySelectorAll('.airway-res-item').forEach((el) => {
    el.addEventListener('click', () => {
      const ap = airportsState.data.airports.find((x) => x.icao === el.dataset.icao);
      if (ap) {
        map.flyTo([ap.lat, ap.lon], 10, { duration: 0.6 });
      }
    });
  });
});

// ======================= CHINA TMA / APP SECTORS (NAIP 2613 ENR 2.1.5) =======================
(function initTmaSectorsOverlay() {
  const btnTmaSectors = document.getElementById('btnTmaSectors');
  const tmaPanel = document.getElementById('tmaSectorsPanel');
  const btnCloseTma = document.getElementById('btnCloseTmaPanel');
  const tmaTotalTag = document.getElementById('tmaSectorsTotalTag');
  const chkTmaLabels = document.getElementById('chkTmaLabels');
  const chkTmaOnlyMatched = document.getElementById('chkTmaOnlyMatched');
  const tmaSearchInput = document.getElementById('tmaSearchInput');
  const tmaSearchResults = document.getElementById('tmaSearchResults');
  const tmaQuickChips = document.getElementById('tmaQuickChips');
  if (!btnTmaSectors || !tmaPanel) return;

  const tmaLayer = L.layerGroup().addTo(map);
  const tmaLabelLayer = L.layerGroup().addTo(map);
  const tmaState = {
    visible: false,
    loaded: false,
    entries: [],
    activeIdx: -1,
  };
  const PALETTE = ['#0284c7', '#7c3aed', '#059669', '#d97706', '#e11d48', '#0891b2', '#4f46e5', '#65a30d', '#c026d3', '#ea580c', '#2563eb', '#0d9488', '#db2777', '#ca8a04', '#0ea5e9', '#9333ea'];
  const getSectorColor = (idx) => PALETTE[idx % PALETTE.length];

  function calcRingArea(latlngs) {
    let area = 0;
    for (let i = 0, j = latlngs.length - 1; i < latlngs.length; j = i++) {
      area += (latlngs[j][1] + latlngs[i][1]) * (latlngs[j][0] - latlngs[i][0]);
    }
    return Math.abs(area / 2);
  }

  function pointInRing(lat, lon, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i][0], xi = ring[i][1];
      const yj = ring[j][0], xj = ring[j][1];
      const intersect = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function buildMultiSectorPopup(hits) {
    const header = hits.length > 1
      ? `<div style="font-size:12px;font-weight:700;color:#d97706;margin-bottom:6px;padding-bottom:4px;border-bottom:1px solid #cbd5e1;">📍 此处共有 ${hits.length} 个重叠管制扇区（全部显示）</div>`
      : '';
    const cards = hits.map(({ p, color }) => `
      <div style="font-size:11.5px;line-height:1.45;margin-bottom:8px;padding-left:8px;border-left:3px solid ${color};">
        <strong style="color:${color};">${p.name || ''} ${p.code ? '(' + p.code + ')' : ''}</strong><br/>
        管制区：${p.area || '—'}（${p.areaType || ''}）<br/>
        垂直范围：<b>${p.vertical || '—'}</b><br/>
        主用频率：<b>${p.mainFreq || '—'}</b>${p.stbyFreq ? ` · 备频：${p.stbyFreq}` : ''}<br/>
        服务时间：${p.hours || '—'}${p.remark ? `<br/>备注：${p.remark}` : ''}
      </div>
    `).join('');
    return `<div style="max-height:320px;overflow-y:auto;min-width:240px;">${header}${cards}</div>`;
  }

  function openOverlappingPopupAt(latlng, fallbackEntry) {
    const visibleEntries = tmaState.visibleEntries || tmaState.entries;
    const hits = visibleEntries.filter((e) => pointInRing(latlng.lat, latlng.lng, e.latlngs));
    const list = hits.length ? hits : (fallbackEntry ? [fallbackEntry] : []);
    if (!list.length) return;
    // Sort by area ascending (inner / lower sectors first, outer / upper sectors below)
    list.sort((a, b) => a.ringArea - b.ringArea);
    L.popup({ maxWidth: 340 })
      .setLatLng(latlng)
      .setContent(buildMultiSectorPopup(list))
      .openOn(map);
  }

  async function ensureTmaLoaded() {
    if (tmaState.loaded) return true;
    try {
      showStatus('正在加载全国 2613 期进近与终端管制区扇区 (293 个)...');
      const r = await fetch('./data/china_tma_app_sectors_2613.geojson');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const geo = await r.json();
      const feats = geo.features || [];
      tmaState.entries = feats.map((feat, idx) => {
        const p = feat.properties || {};
        const color = getSectorColor(idx);
        const latlngs = (feat.geometry?.coordinates?.[0] || []).map(([lon, lat]) => [lat, lon]);
        const ringArea = calcRingArea(latlngs);
        const poly = L.polygon(latlngs, {
          color,
          weight: 2,
          dashArray: idx % 2 === 1 ? '5, 3' : null,
          fillColor: color,
          fillOpacity: 0.12,
        });
        poly.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          highlightSector(idx, false);
          openOverlappingPopupAt(ev.latlng, tmaState.entries[idx]);
        });
        const center = poly.getBounds().getCenter();
        const lbl = L.tooltip({ permanent: true, direction: 'center', className: 'airport-map-label' })
          .setLatLng(center)
          .setContent(p.code || p.name || '');
        return { idx, p, latlngs, ringArea, poly, lbl, color };
      });
      tmaState.loaded = true;
      if (tmaTotalTag) tmaTotalTag.textContent = tmaState.entries.length;
      showStatus(`已加载全国 2613 期进近/终端管制扇区 ${tmaState.entries.length} 个`);
      return true;
    } catch (err) {
      showStatus(`加载进近扇区失败: ${err.message}`, true);
      return false;
    }
  }

  function highlightSector(idx, fly = true) {
    if (tmaState.activeIdx >= 0 && tmaState.entries[tmaState.activeIdx]) {
      tmaState.entries[tmaState.activeIdx].poly.setStyle({ weight: 2, fillOpacity: 0.12 });
    }
    tmaState.activeIdx = idx;
    const cur = tmaState.entries[idx];
    if (!cur) return;
    cur.poly.setStyle({ weight: 3.5, fillOpacity: 0.28 });
    if (fly) {
      map.fitBounds(cur.poly.getBounds().pad(0.25));
      openOverlappingPopupAt(cur.poly.getBounds().getCenter(), cur);
    }
  }

  function renderTmaSectors() {
    tmaLayer.clearLayers();
    tmaLabelLayer.clearLayers();
    if (!tmaState.visible) return;
    const q = (tmaSearchInput?.value || '').trim().toLowerCase();
    const onlyMatched = Boolean(chkTmaOnlyMatched?.checked);
    const showLbl = Boolean(chkTmaLabels?.checked) && map.getZoom() >= 6;

    const matched = tmaState.entries.filter(({ p }) => {
      if (!q) return true;
      return `${p.area} ${p.name} ${p.code} ${p.fir} ${p.mainFreq} ${p.callsign} ${p.remark}`.toLowerCase().includes(q);
    });
    const matchedSet = new Set(matched.map((m) => m.idx));

    // Draw largest outer sectors FIRST and smaller inner overlapping sectors ON TOP so none are hidden
    const toDraw = tmaState.entries
      .filter((e) => !onlyMatched || matchedSet.has(e.idx))
      .sort((a, b) => b.ringArea - a.ringArea);
    tmaState.visibleEntries = toDraw;

    for (const e of toDraw) {
      e.poly.addTo(tmaLayer);
      if (showLbl) e.lbl.addTo(tmaLabelLayer);
    }

    if (tmaSearchResults) {
      if (!q) {
        tmaSearchResults.classList.add('hidden');
        tmaSearchResults.innerHTML = '';
      } else if (!matched.length) {
        tmaSearchResults.innerHTML = `<div class="empty-state" style="padding:8px;">无匹配管制扇区</div>`;
        tmaSearchResults.classList.remove('hidden');
      } else {
        tmaSearchResults.innerHTML = matched
          .slice(0, 40)
          .map(
            ({ idx, p }) => `<div class="airway-res-item" data-tmaidx="${idx}">
              <span class="airway-res-code">${p.code || p.name}</span>
              <span class="airway-res-path">${p.area} · ${p.mainFreq || '—'} · ${p.vertical || ''}</span>
            </div>`
          )
          .join('');
        tmaSearchResults.classList.remove('hidden');
        tmaSearchResults.querySelectorAll('.airway-res-item').forEach((el) => {
          el.addEventListener('click', () => highlightSector(Number(el.dataset.tmaidx), true));
        });
      }
    }
  }

  btnTmaSectors.addEventListener('click', async () => {
    if (!tmaState.visible) {
      const ok = await ensureTmaLoaded();
      if (!ok) return;
      // Also turn on nationwide airports automatically so sectors & airport points show together
      if (!airportsState.visible) {
        const apOk = await ensureChinaAirportsLoaded();
        if (apOk) {
          airportsState.visible = true;
          btnChinaAirports.classList.add('active');
          renderChinaAirports();
        }
      }
      tmaState.visible = true;
      btnTmaSectors.classList.add('active');
      airwaysPanel.classList.add('hidden');
      airportsPanel.classList.add('hidden');
      tmaPanel.classList.remove('hidden');
      renderTmaSectors();
    } else if (tmaPanel.classList.contains('hidden')) {
      airwaysPanel.classList.add('hidden');
      airportsPanel.classList.add('hidden');
      tmaPanel.classList.remove('hidden');
    } else {
      tmaState.visible = false;
      btnTmaSectors.classList.remove('active');
      tmaPanel.classList.add('hidden');
      tmaLayer.clearLayers();
      tmaLabelLayer.clearLayers();
    }
  });

  if (btnCloseTma) btnCloseTma.addEventListener('click', () => tmaPanel.classList.add('hidden'));
  if (chkTmaLabels) chkTmaLabels.addEventListener('change', renderTmaSectors);
  if (chkTmaOnlyMatched) chkTmaOnlyMatched.addEventListener('change', renderTmaSectors);
  if (tmaSearchInput) tmaSearchInput.addEventListener('input', renderTmaSectors);
  map.on('zoomend', () => { if (tmaState.visible) renderTmaSectors(); });

  if (tmaQuickChips) {
    tmaQuickChips.querySelectorAll('.pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        tmaQuickChips.querySelectorAll('.pill').forEach((x) => x.classList.remove('active'));
        pill.classList.add('active');
        const q = pill.dataset.tmaq || '';
        if (tmaSearchInput) tmaSearchInput.value = q;
        if (chkTmaOnlyMatched) chkTmaOnlyMatched.checked = Boolean(q);
        renderTmaSectors();
        if (q) {
          const hits = tmaState.entries.filter(({ p }) => `${p.area} ${p.name} ${p.code}`.toLowerCase().includes(q.toLowerCase()));
          if (hits.length) {
            const grp = L.featureGroup(hits.map((h) => h.poly));
            map.fitBounds(grp.getBounds().pad(0.25));
          }
        } else {
          map.fitBounds([[17.5, 74.0], [52.5, 134.5]], { padding: [20, 20] });
        }
      });
    });
  }
})();

// Shared Android Native One-Click Hugging Face Pack Downloader & Extractor
let androidPackSyncRunning = false;
let refreshAndroidLocalChartsStatus = null;

async function startAndroidPackAutoInstall(packName, packLabel, cycle = getChartCycle()) {
  if (!isAndroidNativeApp()) return;
  if (androidPackSyncRunning) {
    showStatus('当前已有航图资料包正在下载或解压，请稍候...', true);
    return;
  }
  androidPackSyncRunning = true;

  const sideWrap = document.getElementById('androidPackProgressWrap');
  const sideText = document.getElementById('androidPackProgressText');
  const sideBar = document.getElementById('androidPackProgressBar');
  const sideBtn = document.getElementById('btnAndroidAutoSyncHf');
  const modalWrap = document.getElementById('dlModalAndroidProgress');
  const modalText = document.getElementById('dlModalAndroidProgressText');
  const modalBar = document.getElementById('dlModalAndroidProgressBar');

  const setProgressUi = (text, pct, show = true) => {
    if (sideWrap) sideWrap.classList.toggle('hidden', !show);
    if (modalWrap) modalWrap.classList.toggle('hidden', !show);
    if (sideText && text) sideText.textContent = text;
    if (modalText && text) modalText.textContent = text;
    if (typeof pct === 'number') {
      const clamped = Math.max(0, Math.min(100, pct));
      if (sideBar) sideBar.style.width = `${clamped}%`;
      if (modalBar) modalBar.style.width = `${clamped}%`;
    }
  };

  if (sideBtn) sideBtn.disabled = true;
  setProgressUi(`正在连接 Hugging Face 下载 ${cycle} 期 ${packLabel}...`, 2, true);
  showStatus(`开始一键下载并安装 ${cycle} 期 ${packLabel}...`);

  try {
    const res = await downloadAndInstallAndroidPack({
      packName,
      packLabel,
      cycle,
      onProgress: (ev) => {
        const stage = ev.stage || '';
        const msg = ev.message || '处理中...';
        let pct = Number(ev.percent || 0);
        if (stage === 'connecting') pct = 3;
        else if (stage === 'downloading') pct = Math.max(5, Math.min(82, Math.round(pct * 0.82)));
        else if (stage === 'extracting') pct = Math.min(98, 84 + Math.min(14, Math.floor((ev.extractedFiles || 0) / 100)));
        else if (stage === 'done') pct = 100;
        setProgressUi(msg, pct, true);
      },
    });
    renderedOverlayCache.clear();
    if (typeof refreshAndroidLocalChartsStatus === 'function') {
      await refreshAndroidLocalChartsStatus();
    }
    const doneMsg = `✅ 已完成！${cycle} 期 ${packLabel} 已解压 ${res?.extractedFiles || 0} 个文件并自动关联（本周期共 ${res?.totalInCycle || 0} 张离线航图）`;
    setProgressUi(doneMsg, 100, true);
    showStatus(doneMsg);
    if (state.activeOverlayId && state.activeOverlayId !== 'none') {
      applyChartOverlay(state.activeOverlayId, false);
    }
  } catch (err) {
    const msg = err?.message || String(err);
    if (msg.includes('CANCELLED')) {
      setProgressUi('已取消下载', 0, false);
      showStatus('已取消航图包下载');
    } else {
      setProgressUi(`❌ ${msg}`, 0, true);
      showStatus(`❌ 自动下载解压失败: ${msg}`, true);
    }
  } finally {
    androidPackSyncRunning = false;
    if (sideBtn) sideBtn.disabled = false;
  }
}

// Android Native Local Charts Directory Picker (SAF) + One-Click HF Auto-Install
async function initAndroidLocalChartsUi() {
  if (!isAndroidNativeApp()) return;
  const box = document.getElementById('androidChartDirBox');
  const statusEl = document.getElementById('androidChartDirStatus');
  const btn = document.getElementById('btnPickAndroidChartDir');
  const autoBtn = document.getElementById('btnAndroidAutoSyncHf');
  const cancelBtn = document.getElementById('btnCancelAndroidPack');
  const cancelModalBtn = document.getElementById('btnCancelModalPack');
  if (!box || !statusEl || !btn) return;

  box.classList.remove('hidden');

  const refreshStatus = async () => {
    const st = await getLocalChartsFolderStatus();
    const cycle = getChartCycle();
    if (autoBtn) {
      autoBtn.textContent = `⬇ 一键下载解压 (${cycle}全包)`;
    }
    if (st.configured) {
      const spaceHint = st.freeSpaceMB > 0 ? ` · 剩余 ${(st.freeSpaceMB / 1024).toFixed(1)} GB` : '';
      statusEl.textContent = `✓ 已关联：${st.folderName}${spaceHint}`;
      statusEl.style.color = '#34d399';
      btn.textContent = '📂 手动目录';
    } else {
      const spaceHint = st.freeSpaceMB > 0 ? `（可用 ${(st.freeSpaceMB / 1024).toFixed(1)} GB）` : '';
      statusEl.textContent = `尚未下载离线航图包${spaceHint}`;
      statusEl.style.color = '#fbbf24';
      btn.textContent = '📂 手动目录';
    }
  };
  refreshAndroidLocalChartsStatus = refreshStatus;

  if (autoBtn) {
    autoBtn.addEventListener('click', () => {
      const cycle = getChartCycle();
      startAndroidPackAutoInstall('CHINA_NAIP_ALL', '全国完整航图包', cycle);
    });
  }

  const onCancelClick = async () => {
    try {
      await cancelAndroidPackDownload();
    } catch {}
  };
  if (cancelBtn) cancelBtn.addEventListener('click', onCancelClick);
  if (cancelModalBtn) cancelModalBtn.addEventListener('click', onCancelClick);

  btn.addEventListener('click', async () => {
    try {
      const res = await pickLocalChartsFolder();
      if (res.configured) {
        renderedOverlayCache.clear();
        await refreshStatus();
        showStatus(`已关联手机航图目录「${res.folderName}」，现在可离线预览全套 PDF 航图并叠加机场底图！`);
        if (state.activeOverlayId && state.activeOverlayId !== 'none') {
          applyChartOverlay(state.activeOverlayId, false);
        }
      }
    } catch (err) {
      showStatus(`关联目录失败: ${err.message || err}`, true);
    }
  });

  await refreshStatus();
}

function initChartDownloadCenterUi() {
  const modal = document.getElementById('chartDownloadModal');
  const btnToolbar = document.getElementById('btnToolbarDownloadCenter');
  const btnSidebar = document.getElementById('btnOpenDownloadCenter');
  const btnSidebarAirport = document.getElementById('btnHfCurrentAirport');
  const btnClose = document.getElementById('btnCloseDownloadModal');
  const curLabel = document.getElementById('dlCurrentAirportLabel');
  const curBtn = document.getElementById('dlCurrentAirportBtn');
  const progressEl = document.getElementById('dlAirportProgress');
  const regionsGrid = document.getElementById('dlRegionsGrid');
  const fullLink = document.getElementById('dlFullDatasetLink');
  const btnMirror = document.getElementById('btnHfModeMirror');
  const btnOfficial = document.getElementById('btnHfModeOfficial');
  const btnCycle2613 = document.getElementById('btnCycle2613');
  const btnCycle2606 = document.getElementById('btnCycle2606');
  const btnModalCycle2613 = document.getElementById('btnModalCycle2613');
  const btnModalCycle2606 = document.getElementById('btnModalCycle2606');
  const btnImportCloud = document.getElementById('btnImportCloudCharts');
  if (!modal) return;

  const refreshCycleButtons = () => {
    const cycle = getChartCycle();
    const is2613 = cycle === '2613';
    if (btnCycle2613) btnCycle2613.className = is2613 ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
    if (btnCycle2606) btnCycle2606.className = !is2613 ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
    if (btnModalCycle2613) btnModalCycle2613.className = is2613 ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
    if (btnModalCycle2606) btnModalCycle2606.className = !is2613 ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
  };

  const refreshDownloadUrls = () => {
    const mode = getHfMirrorMode();
    const cycle = getChartCycle();
    refreshCycleButtons();
    if (btnMirror) {
      btnMirror.className = mode === 'mirror' ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
    }
    if (btnOfficial) {
      btnOfficial.className = mode === 'official' ? 'btn btn-primary btn-xs' : 'btn btn-secondary btn-xs';
    }
    const fullTitle = document.getElementById('dlFullSectionTitle');
    const isAndroid = isAndroidNativeApp();
    if (fullTitle) {
      fullTitle.textContent = cycle === '2613'
        ? '3. 完整全国航图包（2613 期 · 9,291 张原版 PDF / 约 3.0 GB）'
        : '3. 完整全国航图包（2606 期 · 8,955 张原版 PDF / 约 3.14 GB）';
    }
    if (fullLink) {
      fullLink.href = getHfFullZipUrl(mode, cycle);
      fullLink.setAttribute('download', `CHINA_NAIP_${cycle}_ALL.zip`);
      fullLink.removeAttribute('target');
      fullLink.textContent = isAndroid
        ? `⬇ 一键自动下载解压并关联 (${cycle} 期全国完整包)`
        : `⬇ 一键下载完整全国航图 (${cycle} 期 · CHINA_NAIP_ALL.zip)`;
    }
    if (regionsGrid) {
      regionsGrid.innerHTML = HF_REGIONS.map(
        (r) => `<a class="dl-region-link" data-region="${r.code}" data-region-name="${r.name}" href="${getHfRegionUrl(r.code, mode, cycle)}" download="${r.code}_NAIP_${cycle}_Charts.zip">
          <span class="dl-region-code">${r.code}</span>
          <span>${isAndroid ? `${r.name} · 自动解压关联` : r.name}</span>
        </a>`
      ).join('');
    }
    if (typeof refreshAndroidLocalChartsStatus === 'function') {
      refreshAndroidLocalChartsStatus();
    }
  };

  if (isAndroidNativeApp()) {
    if (fullLink) {
      fullLink.addEventListener('click', (e) => {
        e.preventDefault();
        startAndroidPackAutoInstall('CHINA_NAIP_ALL', '全国完整航图包', getChartCycle());
      });
    }
    if (regionsGrid) {
      regionsGrid.addEventListener('click', (e) => {
        const link = e.target.closest('a.dl-region-link');
        if (!link) return;
        e.preventDefault();
        const code = link.dataset.region;
        const name = link.dataset.regionName || code;
        if (code) {
          startAndroidPackAutoInstall(code, `${code} ${name}`, getChartCycle());
        }
      });
    }
  }

  const switchCycle = async (targetCycle) => {
    setChartCycle(targetCycle);
    refreshDownloadUrls();
    const curIcao = (state.currentIcao || getCurrentAirportIcao() || '').toUpperCase();
    const cycleOverride = CYCLE_AIRPORT_OVERRIDES[curIcao]?.[targetCycle];
    let procSwitched = false;
    if (cycleOverride) {
      await loadAirportDataset(cycleOverride.url, cycleOverride.label);
      procSwitched = true;
    } else {
      await applyActiveChartCycleDirectory(true);
      procSwitched = await applyActiveCycleProcedures(curIcao, targetCycle);
      if (procSwitched) {
        state.selectedProcIds.clear();
        procLegDrawer.classList.add('hidden');
        renderAll(false);
      }
    }
    const count = (state.chartDirectory || []).length;
    const procCount = (state.procedures || []).length;
    if (curLabel) {
      curLabel.textContent = curIcao ? `当前机场：${curIcao} · ${targetCycle} 期（共 ${count} 张原版 PDF / ${procCount} 条程序）` : '当前未选择机场';
    }
    const siteTag = cycleOverride ? ` — 已切换至 ${cycleOverride.label}` : (procSwitched ? ` · 程序已切换为 ${targetCycle} 期（${procCount} 条）` : '');
    showStatus(`已切换至 NAIP ${targetCycle} 期航图（当前机场 ${count} 张）${siteTag}`);
  };

  if (btnCycle2613) btnCycle2613.addEventListener('click', () => switchCycle('2613'));
  if (btnCycle2606) btnCycle2606.addEventListener('click', () => switchCycle('2606'));
  if (btnModalCycle2613) btnModalCycle2613.addEventListener('click', () => switchCycle('2613'));
  if (btnModalCycle2606) btnModalCycle2606.addEventListener('click', () => switchCycle('2606'));

  if (btnImportCloud) {
    btnImportCloud.addEventListener('click', async () => {
      if (btnImportCloud.disabled) return;
      const curIcao = getCurrentAirportIcao();
      const cycle = getChartCycle();
      const dir = state.chartDirectory || [];
      if (!curIcao || !dir.length) {
        showStatus('当前机场暂无可导入的航图', true);
        return;
      }
      // Select key parseable charts: 0W, 0P, 0C, 2A, 2P, AD 2
      const targets = dir.filter((c) => {
        const fn = c.fileName || '';
        return c.pageNo === 'AD 2' || /[-_](0W|0P|0C|2A|2P)/i.test(fn);
      });
      if (!targets.length) {
        showStatus(`未在 ${curIcao} (${cycle}期) 找到可解析的 0W/0P/0C/2A/2P/AD2 航图`, true);
        return;
      }
      btnImportCloud.disabled = true;
      const orig = btnImportCloud.textContent;
      try {
        const files = [];
        for (let i = 0; i < targets.length; i++) {
          const item = targets[i];
          btnImportCloud.textContent = `拉取 ${i + 1}/${targets.length}...`;
          showStatus(`正在从 ${cycle} 期拉取 ${item.fileName} (${i + 1}/${targets.length})...`);
          try {
            const bytes = await fetchChartPdfBytes({ icao: curIcao, file: item.fileName, cycle });
            files.push(new File([bytes], item.fileName, { type: 'application/pdf' }));
          } catch (e) {
            console.warn('Skip chart:', item.fileName, e);
          }
        }
        if (!files.length) throw new Error('未能成功拉取任何航图 PDF');
        btnImportCloud.textContent = '解析中...';
        await handlePdfFiles(files);
        showStatus(`✅ 已从 ${cycle} 期导入并解析 ${curIcao} 的 ${files.length} 份核心航图！`);
      } catch (err) {
        showStatus(`❌ 导入失败: ${err.message || err}`, true);
      } finally {
        btnImportCloud.textContent = orig;
        btnImportCloud.disabled = false;
      }
    });
  }
  if (btnMirror) {
    btnMirror.addEventListener('click', () => {
      setHfMirrorMode('mirror');
      refreshDownloadUrls();
      showStatus('已切换为国内镜像 (hf-mirror.com，免翻墙直下)');
    });
  }
  if (btnOfficial) {
    btnOfficial.addEventListener('click', () => {
      setHfMirrorMode('official');
      refreshDownloadUrls();
      showStatus('已切换为 Hugging Face 官方源');
    });
  }
  refreshDownloadUrls();

  let airportDownloading = false;
  const runAirportZipDownload = async (triggerBtn) => {
    if (airportDownloading) return;
    const curIcao = getCurrentAirportIcao();
    const files = (state.chartDirectory || []).map((c) => c.fileName).filter(Boolean);
    if (!curIcao || !files.length) {
      showStatus('当前机场暂无可下载的航图', true);
      return;
    }
    airportDownloading = true;
    const origText = triggerBtn?.textContent || '';
    if (btnSidebarAirport) btnSidebarAirport.disabled = true;
    if (curBtn) curBtn.disabled = true;
    if (triggerBtn) triggerBtn.textContent = `打包 ${curIcao} (0/${files.length})...`;
    if (progressEl) progressEl.textContent = `⏳ 正在拉取并打包 ${curIcao} 全部原版航图：0 / ${files.length}...`;

    try {
      const res = await downloadAirportZipDirect(curIcao, files, (done, total) => {
        if (triggerBtn) triggerBtn.textContent = `打包 ${curIcao} (${done}/${total})...`;
        if (progressEl) progressEl.textContent = `⏳ 正在拉取并打包 ${curIcao} 全部原版航图：${done} / ${total}...`;
      });
      const msg = `✅ ${curIcao}_NAIP_Charts.zip 打包完成（${res.ok}/${res.total} 张原版 PDF），已开始保存！`;
      if (progressEl) progressEl.textContent = msg;
      showStatus(msg);
    } catch (err) {
      const msg = `❌ 本场打包失败: ${err.message || err}`;
      if (progressEl) progressEl.textContent = msg;
      showStatus(msg, true);
    } finally {
      airportDownloading = false;
      if (btnSidebarAirport) {
        btnSidebarAirport.disabled = false;
        btnSidebarAirport.textContent = `⬇ 下载 ${curIcao} ZIP`;
      }
      if (curBtn) {
        curBtn.disabled = false;
        curBtn.textContent = `⬇ 一键下载 ${curIcao} 全部航图 (ZIP)`;
      }
      if (triggerBtn && triggerBtn !== btnSidebarAirport && triggerBtn !== curBtn) {
        triggerBtn.textContent = origText;
      }
    }
  };

  if (btnSidebarAirport) {
    btnSidebarAirport.addEventListener('click', () => runAirportZipDownload(btnSidebarAirport));
  }
  if (curBtn) {
    curBtn.addEventListener('click', () => runAirportZipDownload(curBtn));
  }

  const openModal = () => {
    const curIcao = getCurrentAirportIcao();
    const cycle = getChartCycle();
    const count = (state.chartDirectory || []).length;
    refreshDownloadUrls();
    if (curLabel) {
      curLabel.textContent = curIcao ? `当前机场：${curIcao} · ${cycle} 期（共 ${count} 张原版 PDF）` : '当前未选择机场';
    }
    if (curBtn && !airportDownloading) {
      curBtn.textContent = curIcao ? `⬇ 一键下载 ${curIcao} (${cycle}期) ZIP` : '请先选择机场';
      curBtn.disabled = !curIcao || !count;
    }
    modal.classList.remove('hidden');
  };

  const closeModal = () => modal.classList.add('hidden');

  if (btnToolbar) btnToolbar.addEventListener('click', openModal);
  if (btnSidebar) btnSidebar.addEventListener('click', openModal);
  if (btnClose) btnClose.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });
}

function initAirportQuickJump() {
  const inp = document.getElementById('airportJumpInput');
  const btn = document.getElementById('btnAirportJump');
  if (!inp) return;

  const doJump = () => {
    const raw = inp.value.trim();
    if (!raw || !airportsIndex.length) return;
    const upper = raw.toUpperCase();
    const m4 = upper.match(/\b(Z[A-Z]{3})\b/);
    let target =
      (m4 && airportsIndex.find((a) => a.icao.toUpperCase() === m4[1])) ||
      airportsIndex.find((a) => a.icao.toUpperCase() === upper) ||
      airportsIndex.find((a) => a.icao.toUpperCase().startsWith(upper)) ||
      airportsIndex.find((a) => String(a.label || '').toUpperCase().includes(upper));

    if (!target) {
      showStatus(`未找到匹配机场：${raw}`, true);
      return;
    }
    airportSelect.value = target.url;
    loadAirportDataset(target.url, target.label);
    inp.value = '';
    inp.blur();
  };

  if (btn) btn.addEventListener('click', doJump);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doJump();
    }
  });
  inp.addEventListener('change', () => {
    const v = inp.value.trim().toUpperCase();
    if (/^Z[A-Z]{3}$/.test(v) && airportsIndex.some((a) => a.icao.toUpperCase() === v)) {
      doJump();
    }
  });
}

// ======================= PDF DARK MODE, PINCH-TO-ZOOM & STYLUS ANNOTATION =======================
const PDF_ANNOT_STORAGE_KEY = 'navdataphaser_pdf_annots_v1';
const PDF_DARK_STORAGE_KEY = 'navdataphaser_pdf_dark';

let pdfAnnotTool = 'pan'; // 'pan' | 'pen' | 'highlight' | 'eraser'
let pdfAnnotColor = '#ef4444';
let pdfAnnotAll = {};
try {
  pdfAnnotAll = JSON.parse(localStorage.getItem(PDF_ANNOT_STORAGE_KEY) || '{}') || {};
} catch {
  pdfAnnotAll = {};
}

function getCurrentPdfAnnotKey() {
  const icao = getCurrentAirportIcao() || 'UNKNOWN';
  const file = state.activePreviewFile || 'none';
  return `${icao}::${file}::p${previewPageNum || 1}`;
}

function getCurrentPageStrokes() {
  const key = getCurrentPdfAnnotKey();
  if (!Array.isArray(pdfAnnotAll[key])) pdfAnnotAll[key] = [];
  return pdfAnnotAll[key];
}

function savePdfAnnotations() {
  try {
    localStorage.setItem(PDF_ANNOT_STORAGE_KEY, JSON.stringify(pdfAnnotAll));
  } catch {}
}

function syncAndRedrawPdfAnnotations() {
  const ac = document.getElementById('pdfAnnotCanvas');
  if (!ac || !pdfPreviewCanvas) return;
  if (ac.width !== pdfPreviewCanvas.width || ac.height !== pdfPreviewCanvas.height) {
    ac.width = pdfPreviewCanvas.width;
    ac.height = pdfPreviewCanvas.height;
  }
  ac.style.width = pdfPreviewCanvas.style.width;
  ac.style.height = pdfPreviewCanvas.style.height;

  const ctx = ac.getContext('2d');
  ctx.clearRect(0, 0, ac.width, ac.height);
  const w = ac.width;
  const h = ac.height;
  const strokes = getCurrentPageStrokes();
  if (!strokes.length || w <= 0 || h <= 0) return;

  for (const s of strokes) {
    if (!s?.pts?.length) continue;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (s.tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = Math.max(18, w * 0.022);
    } else if (s.tool === 'highlight') {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 0.34;
      ctx.strokeStyle = s.color || '#facc15';
      ctx.lineWidth = Math.max(14, w * 0.018);
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.strokeStyle = s.color || '#ef4444';
      const baseW = Math.max(2.2, w * 0.0028);
      ctx.lineWidth = baseW * (s.pw || 1);
    }
    ctx.beginPath();
    ctx.moveTo(s.pts[0][0] * w, s.pts[0][1] * h);
    for (let i = 1; i < s.pts.length; i++) {
      ctx.lineTo(s.pts[i][0] * w, s.pts[i][1] * h);
    }
    if (s.pts.length === 1) {
      ctx.lineTo(s.pts[0][0] * w + 0.5, s.pts[0][1] * h + 0.5);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function initPdfEnhancements() {
  const btnDark = document.getElementById('btnPdfDarkMode');
  const ac = document.getElementById('pdfAnnotCanvas');
  const stage = document.getElementById('pdfStage');
  const btnUndo = document.getElementById('btnPdfUndo');
  const btnClear = document.getElementById('btnPdfClearAnnot');

  // 1. Dark Mode PDF toggle
  const applyDark = (on) => {
    pdfCanvasWrap?.classList.toggle('pdf-dark', on);
    if (btnDark) {
      btnDark.classList.toggle('active', on);
      btnDark.textContent = on ? '☀ 亮色' : '🌙 暗色';
    }
  };
  let isDark = false;
  try { isDark = localStorage.getItem(PDF_DARK_STORAGE_KEY) === '1'; } catch {}
  applyDark(isDark);
  if (btnDark) {
    btnDark.addEventListener('click', () => {
      isDark = !isDark;
      try { localStorage.setItem(PDF_DARK_STORAGE_KEY, isDark ? '1' : '0'); } catch {}
      applyDark(isDark);
    });
  }

  // 2. Stylus / Touch Annotation toolbar
  const toolBtns = document.querySelectorAll('.pdf-tool-btn');
  const colorDots = document.querySelectorAll('.pdf-color-dot');
  const updateCanvasTouchMode = () => {
    if (!ac) return;
    ac.classList.toggle('draw-mode', pdfAnnotTool !== 'pan');
  };
  toolBtns.forEach((b) => {
    b.addEventListener('click', () => {
      pdfAnnotTool = b.dataset.pdftool || 'pan';
      toolBtns.forEach((x) => x.classList.toggle('active', x === b));
      updateCanvasTouchMode();
    });
  });
  colorDots.forEach((d) => {
    d.addEventListener('click', () => {
      pdfAnnotColor = d.dataset.pdfcolor || '#ef4444';
      colorDots.forEach((x) => x.classList.toggle('active', x === d));
      // Auto-switch to pen if currently in pan mode so picking a color feels natural
      if (pdfAnnotTool === 'pan') {
        pdfAnnotTool = 'pen';
        toolBtns.forEach((x) => x.classList.toggle('active', x.dataset.pdftool === 'pen'));
        updateCanvasTouchMode();
      }
    });
  });
  if (btnUndo) {
    btnUndo.addEventListener('click', () => {
      const arr = getCurrentPageStrokes();
      if (arr.length) {
        arr.pop();
        savePdfAnnotations();
        syncAndRedrawPdfAnnotations();
      }
    });
  }
  if (btnClear) {
    btnClear.addEventListener('click', () => {
      const arr = getCurrentPageStrokes();
      if (arr.length && confirm('确定清空当前航图页面的所有手写标注？')) {
        pdfAnnotAll[getCurrentPdfAnnotKey()] = [];
        savePdfAnnotations();
        syncAndRedrawPdfAnnotations();
      }
    });
  }

  // 3. Pointer Events Drawing (active stylus always draws continuously even in pan mode!)
  if (ac) {
    let drawing = false;
    let activePointerId = null;
    let activeIsStylus = false;
    let curStroke = null;
    const normPt = (ev) => {
      const r = ac.getBoundingClientRect();
      return [
        Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
        Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height))),
      ];
    };

    // Block native scroll recognizer on Android WebView while an active stylus stroke is in progress
    if (pdfCanvasWrap) {
      pdfCanvasWrap.addEventListener('touchmove', (ev) => {
        if (drawing && activeIsStylus && ev.touches.length === 1) {
          ev.preventDefault();
        }
      }, { passive: false });
    }

    ac.addEventListener('pointerdown', (ev) => {
      if (!previewPdfDoc) return;
      const isStylus = ev.pointerType === 'pen';
      const effectiveTool = isStylus && pdfAnnotTool === 'pan' ? 'pen' : pdfAnnotTool;
      if (effectiveTool === 'pan') return;
      if (ev.button && ev.button !== 0) return;

      ev.preventDefault();
      ev.stopPropagation();
      drawing = true;
      activePointerId = ev.pointerId;
      activeIsStylus = isStylus;
      if (isStylus) {
        ac.style.touchAction = 'none';
        if (pdfCanvasWrap) pdfCanvasWrap.style.touchAction = 'none';
      }
      try { ac.setPointerCapture(ev.pointerId); } catch {}
      const pressure = ev.pressure && ev.pressure > 0 ? ev.pressure : 0.5;
      const pw = Math.max(0.6, Math.min(2.2, 0.5 + pressure * 1.4));
      curStroke = {
        tool: effectiveTool,
        color: pdfAnnotColor,
        pw: Number(pw.toFixed(2)),
        pts: [normPt(ev)],
      };
      getCurrentPageStrokes().push(curStroke);
      syncAndRedrawPdfAnnotations();
    });

    ac.addEventListener('pointermove', (ev) => {
      if (!drawing || ev.pointerId !== activePointerId || !curStroke) return;
      ev.preventDefault();
      ev.stopPropagation();
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [ev];
      const list = events && events.length ? events : [ev];
      let changed = false;
      for (const cev of list) {
        const pt = normPt(cev);
        const last = curStroke.pts[curStroke.pts.length - 1];
        if (!last || Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= 0.001) {
          curStroke.pts.push(pt);
          changed = true;
        }
      }
      if (changed) syncAndRedrawPdfAnnotations();
    });

    const finishStroke = (ev) => {
      if (!drawing || (ev && ev.pointerId !== activePointerId)) return;
      drawing = false;
      activePointerId = null;
      if (activeIsStylus) {
        ac.style.touchAction = '';
        if (pdfCanvasWrap) pdfCanvasWrap.style.touchAction = '';
        activeIsStylus = false;
      }
      curStroke = null;
      savePdfAnnotations();
    };
    ac.addEventListener('pointerup', finishStroke);
    ac.addEventListener('pointercancel', finishStroke);
  }

  // 4. Smooth Two-Finger Pinch-to-Zoom on PDF viewer
  if (pdfCanvasWrap && stage) {
    let pinching = false;
    let pinchStartDist = 0;
    let pinchRatio = 1;
    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    pdfCanvasWrap.addEventListener('touchstart', (ev) => {
      if (ev.touches.length === 2 && previewPdfDoc) {
        pinching = true;
        pinchStartDist = Math.max(10, touchDist(ev.touches[0], ev.touches[1]));
        pinchRatio = 1;
      }
    }, { passive: true });

    pdfCanvasWrap.addEventListener('touchmove', (ev) => {
      if (pinching && ev.touches.length === 2) {
        ev.preventDefault();
        const d = touchDist(ev.touches[0], ev.touches[1]);
        pinchRatio = Math.max(0.4, Math.min(3.5, d / pinchStartDist));
        stage.style.transform = `scale(${pinchRatio.toFixed(3)})`;
      }
    }, { passive: false });

    const endPinch = () => {
      if (!pinching) return;
      pinching = false;
      const finalRatio = pinchRatio;
      stage.style.transform = '';
      if (Math.abs(finalRatio - 1) > 0.05 && previewPdfDoc) {
        previewScale = Math.max(0.4, Math.min(4.0, Number((previewScale * finalRatio).toFixed(2))));
        renderPreviewPage();
      }
    };
    pdfCanvasWrap.addEventListener('touchend', endPinch, { passive: true });
    pdfCanvasWrap.addEventListener('touchcancel', endPinch, { passive: true });
  }
}

// Boot
initPdfEnhancements();
initAirportQuickJump();
initChartDownloadCenterUi();
initAndroidLocalChartsUi();
initLiveTracker(map, 'btnLiveTrack');
initAirports();
