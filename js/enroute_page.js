const CYCLE_FILES = {
  '2606': {
    airways: './data/china_airways.json',
    accSectors: './data/china_sectors.json',
    appSectors: './data/china_tma_app_sectors_2606.geojson',
    airports: './data/china_airports_2613.json', // includes mainland + HMT so HMT is always accessible
    waypoints: './data/china_waypoints.json',
    airspace: './data/china_airspace.json',
  },
  '2613': {
    airways: './data/china_airways_2613.json',
    accSectors: './data/china_sectors_2613.json',
    appSectors: './data/china_tma_app_sectors_2613.geojson',
    airports: './data/china_airports_2613.json',
    waypoints: './data/china_waypoints_2613.json',
    airspace: './data/china_airspace_2613.json',
  },
};

const CYCLE_STORAGE_KEY = 'navdataphaser_chart_cycle';
let currentCycle = (() => {
  try {
    const q = new URLSearchParams(window.location.search).get('cycle');
    if (q === '2606' || q === '2613') return q;
    const s = localStorage.getItem(CYCLE_STORAGE_KEY);
    return s === '2606' || s === '2613' ? s : '2613';
  } catch {
    return '2613';
  }
})();

// Map setup
const WhiteGridLayer = L.GridLayer.extend({
  createTile() {
    const t = document.createElement('canvas');
    t.width = 256; t.height = 256;
    const ctx = t.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#e2e8f0'; ctx.lineWidth = 1; ctx.strokeRect(0, 0, 256, 256);
    ctx.strokeStyle = '#f1f5f9'; ctx.beginPath();
    ctx.moveTo(128, 0); ctx.lineTo(128, 256);
    ctx.moveTo(0, 128); ctx.lineTo(256, 128); ctx.stroke();
    return t;
  },
});
const BingSat = L.TileLayer.extend({
  getTileUrl(coords) {
    let q = '';
    for (let i = coords.z; i > 0; i--) {
      let d = 0; const m = 1 << (i - 1);
      if (coords.x & m) d += 1;
      if (coords.y & m) d += 2;
      q += d;
    }
    return `https://ecn.t${(coords.x + coords.y) & 3}.tiles.virtualearth.net/tiles/a${q}.jpeg?g=1`;
  },
});

const basemaps = {
  whiteGrid: new WhiteGridLayer(),
  cartoLight: L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', { maxZoom: 18 }),
  cartoDark: L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', { maxZoom: 18 }),
  osm: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }),
  bingSat: new BingSat('', { maxZoom: 19 }),
};

const map = L.map('map', { center: [33.5, 111.5], zoom: 5, preferCanvas: true, layers: [basemaps.whiteGrid] });
let activeBasemap = basemaps.whiteGrid;

// Dedicated panes so airways / navaids / waypoints / airports sit ABOVE sector polygons and receive clicks first!
map.createPane('sectorsPane').style.zIndex = 350;
map.createPane('airspacePane').style.zIndex = 410;
map.createPane('airwaysPane').style.zIndex = 460;
map.createPane('pointsPane').style.zIndex = 510;
map.createPane('airportsPane').style.zIndex = 560;

const sectorRenderer = L.canvas({ pane: 'sectorsPane', padding: 0.4 });
const airwayRenderer = L.canvas({ pane: 'airwaysPane', padding: 0.4, tolerance: 14 });
const pointRenderer = L.canvas({ pane: 'pointsPane', padding: 0.4, tolerance: 14 });
const renderer = sectorRenderer;

const layers = {
  accSectors: L.layerGroup().addTo(map),
  appSectors: L.layerGroup().addTo(map),
  airspace: L.layerGroup().addTo(map),
  airways: L.layerGroup().addTo(map),
  navaids: L.layerGroup().addTo(map),
  waypoints: L.layerGroup(),
  airports: L.layerGroup().addTo(map),
  labels: L.layerGroup().addTo(map),
};

const dataset = {
  airways: [],
  accEntries: [],
  appEntries: [],
  airports: [],
  navaids: [],
  waypoints: [],
  zones: [],
};

const ACC_COLORS = ['#6366f1', '#4f46e5', '#7c3aed', '#8b5cf6', '#2563eb', '#0284c7'];
const APP_COLORS = ['#059669', '#0d9488', '#10b981', '#0891b2', '#d97706', '#db2777'];
const AW_COLORS = { A: '#0284c7', B: '#2563eb', G: '#059669', H: '#7c3aed', J: '#9333ea', R: '#ea580c', V: '#0d9488', W: '#0369a1', X: '#64748b' };

function calcArea(latlngs) {
  let a = 0;
  for (let i = 0, j = latlngs.length - 1; i < latlngs.length; j = i++) {
    a += (latlngs[j][1] + latlngs[i][1]) * (latlngs[j][0] - latlngs[i][0]);
  }
  return Math.abs(a / 2);
}

function pointInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i][0], xi = ring[i][1];
    const yj = ring[j][0], xj = ring[j][1];
    const hit = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function openCombinedOverlapPopup(latlng) {
  const showAcc = document.getElementById('chkAccSectors').checked;
  const showApp = document.getElementById('chkAppSectors').checked;
  const hits = [];
  if (showAcc) {
    for (const e of dataset.accEntries) {
      if (pointInRing(latlng.lat, latlng.lng, e.latlngs)) hits.push(e);
    }
  }
  if (showApp) {
    for (const e of dataset.appEntries) {
      if (pointInRing(latlng.lat, latlng.lng, e.latlngs)) hits.push(e);
    }
  }
  if (!hits.length) return;
  hits.sort((a, b) => a.kindOrder - b.kindOrder || a.area - b.area);

  const head = `<div style="font-size:12px;font-weight:700;color:#d97706;margin-bottom:6px;padding-bottom:4px;border-bottom:1px solid #cbd5e1;">📍 此处共有 ${hits.length} 个重叠管制扇区（高空 + 进近全部显示）</div>`;
  const body = hits.map((h) => `
    <div class="pop-card" style="border-left-color:${h.color};">
      <strong style="color:${h.color};">[${h.kindLabel}] ${h.title}</strong><br/>
      管制区：${h.areaName}<br/>
      垂直范围：<b>${h.vertical || '—'}</b><br/>
      主用频率：<b>${h.freq || '—'}</b>${h.backup ? ` · 备频：${h.backup}` : ''}<br/>
      服务时间：${h.hours || '—'}${h.remark ? `<br/>备注：${h.remark}` : ''}
    </div>
  `).join('');
  L.popup({ maxWidth: 360 })
    .setLatLng(latlng)
    .setContent(`<div style="max-height:340px;overflow-y:auto;min-width:250px;">${head}${body}</div>`)
    .openOn(map);
}

map.on('click', (ev) => {
  openCombinedOverlapPopup(ev.latlng);
});

function renderLabels() {
  layers.labels.clearLayers();
  if (!document.getElementById('chkLabels').checked) return;
  const z = map.getZoom();
  if (document.getElementById('chkAirports').checked && z >= 6) {
    for (const ap of dataset.airports) {
      L.tooltip({ permanent: true, direction: 'top', offset: [0, -5], className: 'enr-label' })
        .setLatLng([ap.lat, ap.lon])
        .setContent(`${ap.icao} ${ap.name}`)
        .addTo(layers.labels);
    }
  }
  if (document.getElementById('chkAppSectors').checked && z >= 7) {
    for (const e of dataset.appEntries) {
      L.tooltip({ permanent: true, direction: 'center', className: 'sector-lbl' })
        .setLatLng(e.center)
        .setContent(e.shortCode)
        .addTo(layers.labels);
    }
  } else if (document.getElementById('chkAccSectors').checked && z >= 6) {
    for (const e of dataset.accEntries) {
      L.tooltip({ permanent: true, direction: 'center', className: 'sector-lbl' })
        .setLatLng(e.center)
        .setContent(e.shortCode)
        .addTo(layers.labels);
    }
  }
}

async function loadCycle(cycle) {
  currentCycle = cycle;
  try { localStorage.setItem(CYCLE_STORAGE_KEY, cycle); } catch {}
  document.querySelectorAll('.cyc-btn').forEach((b) => b.classList.toggle('active', b.dataset.cycle === cycle));
  document.getElementById('cycleBadge').textContent = `AIRAC ${cycle}`;
  document.getElementById('navAirportLink').href = `./index.html?cycle=${cycle}`;
  document.getElementById('navPlannerLink').href = `./planner.html?cycle=${cycle}`;
  document.getElementById('statusBox').textContent = `正在加载 AIRAC ${cycle} 期全国高空数据...`;

  const cfg = CYCLE_FILES[cycle] || CYCLE_FILES['2613'];
  const [awRes, accRes, appRes, apRes, wpRes, spRes] = await Promise.all([
    fetch(cfg.airways).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch(cfg.accSectors).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch(cfg.appSectors).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch(cfg.airports).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch(cfg.waypoints).then((r) => r.ok ? r.json() : null).catch(() => null),
    fetch(cfg.airspace).then((r) => r.ok ? r.json() : null).catch(() => null),
  ]);

  Object.values(layers).forEach((g) => g.clearLayers());
  dataset.airways = [];
  dataset.accEntries = [];
  dataset.appEntries = [];
  dataset.airports = [];
  dataset.navaids = [];
  dataset.waypoints = [];
  dataset.zones = [];

  // 1. ACC Sectors (drawn largest first)
  if (accRes?.sectors) {
    const tmp = accRes.sectors
      .filter((s) => Array.isArray(s.points) && s.points.length >= 3)
      .map((s, idx) => {
        const latlngs = s.points.map(([la, lo]) => [la, lo]);
        const area = calcArea(latlngs);
        const color = ACC_COLORS[idx % ACC_COLORS.length];
        const poly = L.polygon(latlngs, { color, weight: 1.4, fillColor: color, fillOpacity: 0.06, renderer });
        poly.on('click', (ev) => { L.DomEvent.stopPropagation(ev); openCombinedOverlapPopup(ev.latlng); });
        return {
          kindLabel: '高空 ACC', kindOrder: 2, color, area, latlngs,
          center: poly.getBounds().getCenter(),
          shortCode: s.code || s.name,
          title: `${s.name || ''} (${s.code || ''})`,
          areaName: s.acc || '',
          vertical: s.vertical || '',
          freq: (s.freqs || []).join(' / '),
          backup: (s.backupFreqs || []).join(' / '),
          hours: s.hours || '',
          remark: s.remarks || '',
          poly,
        };
      })
      .sort((a, b) => b.area - a.area);
    tmp.forEach((e) => e.poly.addTo(layers.accSectors));
    dataset.accEntries = tmp;
  }

  // 2. APP/TMA Sectors (drawn largest first, dashed border to distinguish from ACC)
  if (appRes?.features) {
    const tmp = appRes.features
      .map((f, idx) => {
        const p = f.properties || {};
        const latlngs = (f.geometry?.coordinates?.[0] || []).map(([lon, lat]) => [lat, lon]);
        if (latlngs.length < 3) return null;
        const area = calcArea(latlngs);
        const color = APP_COLORS[idx % APP_COLORS.length];
        const poly = L.polygon(latlngs, { color, weight: 1.8, dashArray: '4,3', fillColor: color, fillOpacity: 0.11, renderer });
        poly.on('click', (ev) => { L.DomEvent.stopPropagation(ev); openCombinedOverlapPopup(ev.latlng); });
        return {
          kindLabel: '进近 APP', kindOrder: 1, color, area, latlngs,
          center: poly.getBounds().getCenter(),
          shortCode: p.code || p.name,
          title: `${p.name || ''} (${p.code || ''})`,
          areaName: p.area || '',
          vertical: p.vertical || '',
          freq: p.mainFreq || '',
          backup: p.stbyFreq || '',
          hours: p.hours || '',
          remark: p.remark || '',
          poly,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.area - a.area);
    tmp.forEach((e) => e.poly.addTo(layers.appSectors));
    dataset.appEntries = tmp;
  }

  // 3. Prohibited / Restricted / Danger Airspace
  const airspaceRenderer = L.canvas({ pane: 'airspacePane', padding: 0.4, tolerance: 8 });
  if (spRes?.zones) {
    const colorMap = { P: '#dc2626', R: '#ea580c', D: '#9333ea' };
    for (const z of spRes.zones) {
      const col = colorMap[z.kind] || '#dc2626';
      let shp = null;
      if (z.shape === 'polygon' && z.points?.length >= 3) {
        shp = L.polygon(z.points, { color: col, weight: 2, fillColor: col, fillOpacity: 0.24, pane: 'airspacePane', renderer: airspaceRenderer });
      } else if (z.shape === 'circle' && z.center && z.radiusKm) {
        shp = L.circle(z.center, { radius: z.radiusKm * 1000, color: col, weight: 2, fillColor: col, fillOpacity: 0.24, pane: 'airspacePane', renderer: airspaceRenderer });
      }
      if (shp) {
        shp.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          L.popup({ maxWidth: 340 })
            .setLatLng(ev.latlng)
            .setContent(
              `<div style="font-size:12px;line-height:1.55;min-width:220px;">
                <b style="color:${col};font-size:13px;">${z.id}（${z.label}）</b><br/>
                <b>高度范围：</b>${z.lower || 'GND'} ~ ${z.upper || 'UNL'}<br/>
                <b>类型：</b>${z.kind === 'P' ? '禁区 (Prohibited)' : (z.kind === 'R' ? '限制区 (Restricted)' : '危险区 (Danger)')}<br/>
                <b>说明与备注：</b>${z.remarks || '—'}
              </div>`
            )
            .openOn(map);
        });
        shp.addTo(layers.airspace);
        dataset.zones.push(z);
      }
    }
  }

  // 4. Airways
  if (awRes?.airways) {
    for (const a of awRes.airways) {
      if (!a.p || a.p.length < 2) continue;
      const latlngs = a.p.map((pt) => [pt[1], pt[2]]);
      const col = AW_COLORS[a.s?.[0]] || '#0284c7';
      const line = L.polyline(latlngs, { color: col, weight: 2.2, opacity: 0.82, pane: 'airwaysPane', renderer: airwayRenderer, interactive: false });
      const hitLine = L.polyline(latlngs, { color: col, weight: 16, opacity: 0.001, pane: 'airwaysPane', renderer: airwayRenderer, interactive: true });
      const openAw = (ev) => {
        L.DomEvent.stopPropagation(ev);
        L.popup({ maxWidth: 340 })
          .setLatLng(ev.latlng)
          .setContent(`<div style="font-size:12px;line-height:1.5;"><b>航路 ${a.c}</b>（${a.p.length} 点）<br/>${a.p.map((pt) => pt[0]).join(' → ')}</div>`)
          .openOn(map);
      };
      hitLine.on('mouseover', () => line.setStyle({ weight: 5, opacity: 1 }));
      hitLine.on('mouseout', () => line.setStyle({ weight: 2.2, opacity: 0.82 }));
      hitLine.on('click', openAw);
      line.addTo(layers.airways);
      hitLine.addTo(layers.airways);
      dataset.airways.push({ code: a.c, line, pts: a.p });
    }
  }

  // 5. Navaids & Waypoints
  if (wpRes?.waypoints) {
    for (const w of wpRes.waypoints) {
      const [id, lat, lon, cat, type, freq, name, aw] = w;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (cat === 'navaid') {
        const m = L.circleMarker([lat, lon], { radius: 4.8, color: '#065f46', weight: 1.2, fillColor: '#10b981', fillOpacity: 0.92, pane: 'pointsPane', renderer: pointRenderer, interactive: false });
        const hm = L.circleMarker([lat, lon], { radius: 12, stroke: false, fillColor: '#10b981', fillOpacity: 0.001, pane: 'pointsPane', renderer: pointRenderer, interactive: true });
        hm.on('mouseover', () => m.setStyle({ radius: 7.5, weight: 2 }));
        hm.on('mouseout', () => m.setStyle({ radius: 4.8, weight: 1.2 }));
        hm.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          L.popup({ maxWidth: 280 })
            .setLatLng([lat, lon])
            .setContent(`<div style="font-size:12px;line-height:1.5;"><b>${id} ${name || ''}</b><br/>${type || 'NAV'} · ${freq || ''}<br/>${lat.toFixed(5)}, ${lon.toFixed(5)}</div>`)
            .openOn(map);
        });
        m.addTo(layers.navaids);
        hm.addTo(layers.navaids);
        dataset.navaids.push({ id, name, type, freq, lat, lon });
      } else {
        const m = L.circleMarker([lat, lon], { radius: 3.6, color: '#b45309', weight: 1.0, fillColor: '#f59e0b', fillOpacity: 0.92, pane: 'pointsPane', renderer: pointRenderer, interactive: false });
        const hm = L.circleMarker([lat, lon], { radius: 11, stroke: false, fillColor: '#f59e0b', fillOpacity: 0.001, pane: 'pointsPane', renderer: pointRenderer, interactive: true });
        hm.on('mouseover', () => m.setStyle({ radius: 6.2, weight: 1.8 }));
        hm.on('mouseout', () => m.setStyle({ radius: 3.6, weight: 1.0 }));
        hm.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          L.popup({ maxWidth: 280 })
            .setLatLng([lat, lon])
            .setContent(`<div style="font-size:12px;line-height:1.5;"><b>${id}</b><br/>航路：${aw || '—'}<br/>${lat.toFixed(5)}, ${lon.toFixed(5)}</div>`)
            .openOn(map);
        });
        m.addTo(layers.waypoints);
        hm.addTo(layers.waypoints);
        dataset.waypoints.push({ id, lat, lon, aw });
      }
    }
  }

  // 6. Airports (Clicking jumps directly to Section 2: 机场图!)
  const apList = Array.isArray(apRes) ? apRes : (apRes?.airports || []);
  for (const ap of apList) {
    if (!Number.isFinite(ap.lat) || !Number.isFinite(ap.lon)) continue;
    const isHmt = Boolean(ap.isHmt || /^(VH|VM|RC)/.test(ap.icao));
    const m = L.circleMarker([ap.lat, ap.lon], {
      radius: isHmt ? 6.5 : 5.5,
      color: '#0f172a', weight: 1.4,
      fillColor: isHmt ? '#f59e0b' : '#e11d48',
      fillOpacity: 0.95,
      pane: 'airportsPane',
    });
    m.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      L.popup({ maxWidth: 260 })
        .setLatLng([ap.lat, ap.lon])
        .setContent(`
          <div style="font-size:12px;line-height:1.5;min-width:190px;">
            <b style="color:${isHmt ? '#b45309' : '#e11d48'};">${ap.icao} ${ap.name || ''}</b> ${ap.iata ? '(' + ap.iata + ')' : ''}<br/>
            标高：${ap.elevM ?? '—'} m · 跑道：${ap.maxRunwayM ?? '—'} m<br/>
            进近：${ap.appCallsign || '—'} ${Array.isArray(ap.appFreqs) ? ap.appFreqs.join('/') : ''}<br/>
            <a class="jump-ap-btn" href="./index.html?icao=${encodeURIComponent(ap.icao)}&cycle=${cycle}">✈ 进入②机场图 (${cycle}期)</a>
          </div>
        `)
        .openOn(map);
    });
    m.addTo(layers.airports);
    dataset.airports.push(ap);
  }

  renderLabels();
  document.getElementById('statusBox').innerHTML =
    `<b>AIRAC ${cycle} 期已就绪</b><br/>` +
    `高空航路：${dataset.airways.length} 条 · 机场：${dataset.airports.length} 座<br/>` +
    `高空扇区：${dataset.accEntries.length} 个 · 进近扇区：${dataset.appEntries.length} 个<br/>` +
    `导航台：${dataset.navaids.length} 座 · 航路点：${dataset.waypoints.length} 个 · 禁限危区：${dataset.zones.length} 个`;
}

// Toggle bindings
const toggleMap = [
  ['chkAirways', layers.airways],
  ['chkAirports', layers.airports],
  ['chkAccSectors', layers.accSectors],
  ['chkAppSectors', layers.appSectors],
  ['chkNavaids', layers.navaids],
  ['chkWaypoints', layers.waypoints],
  ['chkAirspace', layers.airspace],
];
for (const [id, lyr] of toggleMap) {
  document.getElementById(id).addEventListener('change', (e) => {
    if (e.target.checked) lyr.addTo(map);
    else map.removeLayer(lyr);
    renderLabels();
  });
}
document.getElementById('chkLabels').addEventListener('change', renderLabels);
map.on('zoomend', renderLabels);

document.getElementById('basemapSelect').addEventListener('change', (e) => {
  map.removeLayer(activeBasemap);
  activeBasemap = basemaps[e.target.value].addTo(map);
});

document.querySelectorAll('.cyc-btn').forEach((btn) => {
  btn.addEventListener('click', () => loadCycle(btn.dataset.cycle));
});

document.querySelectorAll('.q-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const [lat, lon, z] = btn.dataset.fly.split(',').map(Number);
    map.flyTo([lat, lon], z, { duration: 0.6 });
  });
});

document.getElementById('searchBox').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  const box = document.getElementById('searchResults');
  if (!q) { box.innerHTML = ''; return; }
  const out = [];
  for (const ap of dataset.airports) {
    if (`${ap.icao} ${ap.iata || ''} ${ap.name}`.toLowerCase().includes(q)) {
      out.push({ tag: '机场', label: `${ap.icao} ${ap.name}`, go: () => map.flyTo([ap.lat, ap.lon], 10), openAp: ap.icao });
    }
    if (out.length > 25) break;
  }
  for (const s of [...dataset.appEntries, ...dataset.accEntries]) {
    if (`${s.shortCode} ${s.title} ${s.areaName} ${s.freq}`.toLowerCase().includes(q)) {
      out.push({ tag: s.kindLabel, label: `${s.shortCode} ${s.areaName}`, go: () => { map.fitBounds(s.poly.getBounds().pad(0.2)); openCombinedOverlapPopup(s.center); } });
    }
    if (out.length > 40) break;
  }
  for (const aw of dataset.airways) {
    if (aw.code.toLowerCase().includes(q)) {
      out.push({ tag: '航路', label: aw.code, go: () => { map.fitBounds(aw.line.getBounds().pad(0.2)); aw.line.openPopup(); } });
    }
    if (out.length > 50) break;
  }
  for (const n of dataset.navaids) {
    if (`${n.id} ${n.name}`.toLowerCase().includes(q)) {
      out.push({ tag: '导航台', label: `${n.id} ${n.name} (${n.freq})`, go: () => map.flyTo([n.lat, n.lon], 9) });
    }
    if (out.length > 60) break;
  }
  box.innerHTML = out.map((o, i) => `
    <div class="sr-item" data-i="${i}">
      <span><b>${o.label}</b></span>
      <span style="color:#38bdf8;font-size:10px;white-space:nowrap;">${o.tag}</span>
    </div>
  `).join('');
  box.querySelectorAll('.sr-item').forEach((el) => {
    el.addEventListener('click', () => out[Number(el.dataset.i)].go());
  });
});

loadCycle(currentCycle);
