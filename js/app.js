import { planRoute, planDetour } from './routing.js';
import { conflicts, checkRoute } from './restrictions.js';
import { loadClosures, covers } from './closures.js';
import { toGPX, toKML, download, planGoogle, nextStage } from './exports.js';
import { Navigator, describe, roundDist } from './nav.js';
import { dist, LineIndex, pointAt } from './geo.js';
import { coverage } from './coverage.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k != null));
  return n;
};
const de = (n, d = 1) => n.toLocaleString('de-DE', { maximumFractionDigits: d });
const COLORS = { feld: '#8a5524', neben: '#2e7d4f', land: '#d9a400', bund: '#7b4fa3' };
const LABELS = { feld: 'Feldweg', neben: 'Nebenstraße', land: 'Land- und Kreisstraße', bund: 'Bundesstraße' };
const ICONS = {
  gps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

/* ---------- Gespeicherter Zustand ---------- */
const PRESETS = [
  { name: 'Schlepper mit Kipper', height: 3.6, width: 2.55, length: 15, weight: 28, gross: 28, single: 18, axle: 9, vmax: 40 },
  { name: 'Schlepper mit Güllefass', height: 3.7, width: 2.9, length: 14, weight: 36, gross: 36, single: 24, axle: 10, vmax: 40 },
  { name: 'Schlepper solo', height: 3.2, width: 2.55, length: 6, weight: 10, gross: 10, single: 10, axle: 6.5, vmax: 40 },
  { name: 'Mähdrescher', height: 4, width: 3.5, length: 10, weight: 18, gross: 18, single: 18, axle: 12, vmax: 25 },
];
const FIELDS = { height: [1, 6], width: [1, 6], length: [2, 30], weight: [0.5, 100], gross: [0.5, 100], single: [0.5, 100], axle: [0.2, 20], vmax: [6, 80] };
// Gespanne aus älteren Versionen kennen die zulässige Gesamtmasse noch nicht.
const upgrade = (v) => { if (v && v.gross === undefined) v.gross = v.weight; return v; };
const validVehicle = (v) => v && typeof v.name === 'string' && Object.entries(FIELDS).every(([k, [lo, hi]]) => Number.isFinite(v[k]) && v[k] >= lo && v[k] <= hi);
const validPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 85;

const state = {
  vehicles: structuredClone(PRESETS), current: 0,
  options: { preference: 1, maxGrade: 3, allowDestination: false, allowPrivate: false },
  stops: [{ p: null, label: '' }, { p: null, label: '' }], recent: [],
  blocks: [], // eigene Sperren: Verbote, die in keiner Datenquelle stehen
};
function restore(data) {
  if (Array.isArray(data.vehicles) && data.vehicles.length && data.vehicles.map(upgrade).every(validVehicle)) state.vehicles = data.vehicles;
  if (state.vehicles[data.current]) state.current = data.current;
  const o = data.options || {};
  if ([0, 1, 2].includes(o.preference)) state.options.preference = o.preference;
  if ([1, 2, 3, 4, 5].includes(o.maxGrade)) state.options.maxGrade = o.maxGrade;
  state.options.allowDestination = o.allowDestination === true;
  state.options.allowPrivate = o.allowPrivate === true;
  const clean = (list) => list.filter((s) => s && (s.p === null || validPoint(s.p))).map((s) => ({ p: s.p, label: String(s.label || '').slice(0, 120) }));
  if (Array.isArray(data.stops) && clean(data.stops).length >= 2) state.stops = clean(data.stops);
  if (Array.isArray(data.blocks)) state.blocks = data.blocks.filter(validPoint).slice(0, 60);
  if (Array.isArray(data.recent)) state.recent = clean(data.recent).filter((s) => s.p);
}
try { restore(JSON.parse(localStorage.getItem('schlepperroute') || '{}')); } catch { /* unlesbar: Standardwerte */ }
const save = () => { try { localStorage.setItem('schlepperroute', JSON.stringify(state)); } catch { /* privater Modus */ } };

// Der TomTom-Schlüssel bleibt nur auf diesem Gerät und kommt bewusst nicht in geteilte Links.
const KEY = 'schlepperroute-tomtom';
let trafficKey = '';
try { trafficKey = localStorage.getItem(KEY) || ''; } catch { /* privater Modus */ }

const b64 = {
  enc: (o) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))),
};
// Geteilter Link: Strecke und Gespann stehen hinter dem # und werden nicht an den Webserver übertragen.
let shared = false;
if (location.hash.startsWith('#r=')) {
  try {
    const d = b64.dec(location.hash.slice(3));
    restore({ stops: d.s, options: d.o });
    if (validVehicle(upgrade(d.v))) {
      const i = state.vehicles.findIndex((v) => JSON.stringify(v) === JSON.stringify(d.v));
      if (i >= 0) state.current = i; else { state.vehicles.push(d.v); state.current = state.vehicles.length - 1; }
    }
    shared = true; save();
  } catch { /* beschädigter Link */ }
  history.replaceState(null, '', location.pathname);
}

let route = null, navigator_ = null;
const vehicle = () => state.vehicles[state.current];

let toastTimer;
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

/* ---------- Karte ---------- */
const map = new maplibregl.Map({
  container: 'map', style: 'https://tiles.openfreemap.org/styles/liberty', center: state.stops[0].p || [8.1, 51.57], zoom: state.stops[0].p ? 11 : 9,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.ScaleControl(), 'bottom-right');
// Eigener Standort: Punkt auf der Karte, der laufend mitwandert.
const live = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true, maximumAge: 2000 }, trackUserLocation: true, showUserHeading: true, fitBoundsOptions: { maxZoom: 15 } });
map.addControl(live, 'top-right');
live.on('error', (e) => { if (!navigator_) toast(e.code === 1 ? 'Standortfreigabe fehlt. Bitte im Browser erlauben.' : 'Standort nicht verfügbar.'); });
window.schlepper = { map, state, get route() { return route; }, get nav() { return navigator_; }, checkAhead: () => checkAhead() }; // für Fehlersuche

const fc = (features = []) => ({ type: 'FeatureCollection', features });
const line = (coordinates, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates } });
const point = (coordinates, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates } });

const mapReady = new Promise((resolve) => map.on('load', () => {
  for (const id of ['limits', 'route', 'google', 'signs']) map.addSource(id, { type: 'geojson', data: fc() });
  const round = { 'line-cap': 'round', 'line-join': 'round' };
  map.addLayer({ id: 'limits', type: 'line', source: 'limits', minzoom: 11.5, layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': 3, 'line-dasharray': [1, 2], 'line-opacity': 0.85 } });
  map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#173b2a', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 6, 16, 16] } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3.5, 16, 10] } });
  map.addLayer({ id: 'google', type: 'line', source: 'google', layout: round, paint: { 'line-color': '#1a73e8', 'line-width': 4, 'line-dasharray': [1.5, 1.5] } });
  map.addLayer({ id: 'signs', type: 'symbol', source: 'signs', minzoom: 9, filter: ['>=', ['zoom'], ['get', 'from']], layout: { 'icon-image': ['get', 'img'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 9, 0.32, 14, 0.55], 'symbol-sort-key': ['get', 'rank'], 'icon-padding': 4 } });
  resolve();
}));

/** Verkehrszeichen als Kartensymbol zeichnen. */
function signImage(kind, text) {
  const id = `sign:${kind}:${text}`;
  if (map.hasImage(id)) return id;
  const c = el('canvas', { width: 84, height: 84 }), g = c.getContext('2d');
  g.textAlign = 'center'; g.textBaseline = 'middle';
  if (kind === 'warn' || kind === 'motorroad') {
    g.fillStyle = kind === 'warn' ? '#f6c522' : '#0b5cad'; g.strokeStyle = kind === 'warn' ? '#1c1700' : '#fff'; g.lineWidth = 4;
    g.beginPath(); g.roundRect(6, 6, 72, 72, 12); g.fill(); g.stroke();
    g.fillStyle = kind === 'warn' ? '#1c1700' : '#fff';
  } else {
    g.beginPath(); g.arc(42, 42, 36, 0, 7); g.fillStyle = '#fff'; g.fill(); g.lineWidth = 9; g.strokeStyle = '#c1121f'; g.stroke();
    g.fillStyle = '#111';
  }
  let size = kind === 'warn' ? 54 : 30;
  do { g.font = `700 ${size}px Bahnschrift, "DIN Alternate", "Roboto Condensed", sans-serif`; size--; } while (g.measureText(text).width > 54);
  g.fillText(text, 42, 44);
  map.addImage(id, g.getImageData(0, 0, 84, 84), { pixelRatio: 1 });
  return id;
}

let blockMarkers = [];
function drawBlocks() {
  blockMarkers.forEach((m) => m.remove());
  blockMarkers = state.blocks.map((p) => {
    const b = el('button', { type: 'button', className: 'ownblock', title: 'Eigene Sperre entfernen', onclick: (e) => { e.stopPropagation(); if (navigator_ || !confirm('Diese eigene Sperre entfernen?')) return; state.blocks = state.blocks.filter((x) => x !== p); save(); drawBlocks(); invalidate(); } });
    b.setAttribute('aria-label', 'Eigene Sperre entfernen');
    return new maplibregl.Marker({ element: b }).setLngLat(p).addTo(map);
  });
}

let markers = [];
function drawStops() {
  markers.forEach((m) => m.remove());
  markers = state.stops.flatMap((s, i) => (s.p ? [new maplibregl.Marker({ element: el('div', { className: 'pin' + (i === state.stops.length - 1 ? ' end' : ''), textContent: letter(i) }), draggable: true })
    .setLngLat(s.p).addTo(map).on('dragend', (e) => { const { lng, lat } = e.target.getLngLat(); setStop(i, [lng, lat]); })] : []));
}

async function drawRoute() {
  await mapReady;
  const r = route;
  map.getSource('route').setData(fc(r ? r.sections.map((s) => line(r.coords.slice(s.from, s.to + 1), { color: COLORS[s.cat] })) : []));
  map.getSource('google').setData(fc());
  const signs = [], limits = [];
  for (const it of r?.restrictions || []) {
    if (/^(path|cycleway|bridleway)$/.test(it.tags.highway || '')) continue; // keine Fahrwege, nur verwirrend
    const c = conflicts(it.tags, r.vehicle).find((x) => x.level !== 'warn');
    if (!c) continue;
    if (it.coords.length > 1) limits.push(line(it.coords, { color: c.kind === 'motorroad' ? '#0b5cad' : '#c1121f' }));
    signs.push(point(it.coords[Math.floor(it.coords.length / 2)], { img: signImage(c.kind === 'motorroad' ? 'motorroad' : 'limit', c.sign), rank: c.bridge ? 1 : 3, from: c.kind === 'width' || it.tags.highway === 'track' ? 13.5 : 12 }));
  }
  for (const w of r?.warnings || []) signs.push(point(w.at, { img: signImage('warn', '!'), rank: 0, from: 0 }));
  map.getSource('limits').setData(fc(limits));
  map.getSource('signs').setData(fc(signs));
}

function fit(coords) {
  const b = coords.reduce((x, c) => x.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
  const phone = innerWidth < 700;
  map.fitBounds(b, { padding: { top: 50, left: 50, right: 60, bottom: phone ? $('panel').offsetHeight + 30 : 50 }, maxZoom: 15, pitch: 0, bearing: 0 });
}

let popup;
map.on('click', (e) => {
  if (navigator_) return;
  popup?.remove();
  const p = [e.lngLat.lng, e.lngLat.lat], last = state.stops.length - 1;
  const pick = (label, fn) => el('button', { type: 'button', textContent: label, onclick: () => { popup.remove(); fn(); } });
  popup = new maplibregl.Popup({ closeButton: false, maxWidth: 'none' }).setLngLat(p).setDOMContent(el('div', { className: 'pick' },
    pick('Start hier', () => setStop(0, p)), pick('Ziel hier', () => setStop(last, p)),
    pick('Zwischenziel hier', () => { state.stops.splice(last, 0, { p: null, label: '' }); setStop(last, p); }),
    pick('Straße hier für mich sperren', () => {
      if (state.blocks.length >= 60) return toast('Mehr als 60 eigene Sperren sind nicht möglich.');
      const again = !!route;
      state.blocks.push(p); save(); drawBlocks(); invalidate();
      if (again) plan(); else toast('Gesperrt. Zum Entfernen auf das Zeichen tippen.');
    }))).addTo(map);
});

/* ---------- Strecke ---------- */
const letter = (i) => (i === 0 ? 'A' : i === state.stops.length - 1 ? 'B' : String(i));
const coordLabel = (p) => `${p[1].toFixed(5)}, ${p[0].toFixed(5)}`;

function invalidate() {
  planId++;
  route = null; $('result').hidden = true; $('share').hidden = true; $('progress').hidden = true; $('go').disabled = false;
  drawRoute();
}

function setStop(i, p, label) {
  state.stops[i] = { p, label: label || coordLabel(p) };
  if (label) state.recent = [{ p, label }, ...state.recent.filter((r) => r.label !== label)].slice(0, 6);
  save(); renderStops(); invalidate();
}

async function geocode(q, signal) {
  const c = map.getCenter();
  const params = new URLSearchParams({ q, limit: '6', lang: 'de', lat: c.lat.toFixed(2), lon: c.lng.toFixed(2) });
  const json = await (await fetch('https://photon.komoot.io/api/?' + params, { signal })).json();
  return json.features.map(({ properties: a, geometry }) => {
    const street = [a.street, a.housenumber].filter(Boolean).join(' ');
    const main = a.name || street || a.city;
    const sub = [a.name && street, [a.postcode, a.city].filter(Boolean).join(' '), a.county || a.state].filter((x) => x && x !== main).join(', ');
    return { p: geometry.coordinates, label: main + (a.city && a.city !== main ? ', ' + a.city : ''), main, sub };
  });
}

function renderStops() {
  $('stops').replaceChildren(...state.stops.map((s, i) => {
    const end = i === state.stops.length - 1;
    const input = el('input', { value: s.label, type: 'search', autocomplete: 'off', placeholder: i === 0 ? 'Start: Adresse, Ort oder Koordinaten' : end ? 'Ziel: Adresse, Ort oder Koordinaten' : 'Zwischenziel' });
    input.setAttribute('aria-label', i === 0 ? 'Start' : end ? 'Ziel' : 'Zwischenziel ' + i);
    const li = el('li', {}, el('span', { className: 'pin' + (end ? ' end' : ''), textContent: letter(i) }), input);
    let box, timer, ctl, first;
    const close = () => { box?.remove(); box = null; };
    const show = (items) => {
      close(); first = items[0];
      if (!items.length) return;
      box = el('div', { className: 'suggest' }, ...items.map((it) => el('button', { type: 'button', onpointerdown: (e) => e.preventDefault(), onclick: () => { setStop(i, it.p, it.label); map.flyTo({ center: it.p, zoom: Math.max(map.getZoom(), 12) }); } }, it.main || it.label, it.sub ? el('small', { textContent: it.sub }) : null)));
      li.append(box);
    };
    input.onfocus = () => { input.select(); if (!s.p) show(state.recent); };
    input.onblur = (e) => { if (!li.contains(e.relatedTarget)) { ctl?.abort(); clearTimeout(timer); close(); if (s.p) input.value = s.label; } };
    input.oninput = () => {
      clearTimeout(timer); ctl?.abort(); first = null;
      const q = input.value.trim();
      const m = q.match(/^(-?\d{1,2}[.,]\d+)\s*[,; ]\s*(-?\d{1,3}[.,]\d+)$/);
      if (m) { const p = [+m[2].replace(',', '.'), +m[1].replace(',', '.')]; return validPoint(p) ? show([{ p, label: coordLabel(p), sub: 'Koordinaten' }]) : close(); }
      if (q.length < 3) return close();
      timer = setTimeout(async () => {
        ctl = new AbortController();
        try { const hits = await geocode(q, ctl.signal); show(hits); if (!hits.length) toast('Kein Ort gefunden. Du kannst auch auf die Karte tippen.'); } catch (e) { if (e.name !== 'AbortError') toast('Die Ortssuche antwortet nicht. Tippe stattdessen auf die Karte.'); }
      }, 350);
    };
    input.onkeydown = (e) => { if (e.key === 'Enter' && first) setStop(i, first.p, first.label); if (e.key === 'Escape') close(); };
    if (i === 0) li.append(iconButton('gps', 'Meinen Standort als Start nehmen', () => locate(0)));
    else if (state.stops.length > 2 && !end) li.append(iconButton('close', 'Zwischenziel entfernen', () => { state.stops.splice(i, 1); save(); renderStops(); invalidate(); }));
    return li;
  }));
  drawStops();
}
function iconButton(icon, label, onclick) {
  const b = el('button', { type: 'button', className: 'icon', innerHTML: ICONS[icon], onclick, title: label });
  b.setAttribute('aria-label', label);
  return b;
}
function locate(i) {
  if (!navigator.geolocation) return toast('Dieses Gerät stellt keinen Standort bereit.');
  navigator.geolocation.getCurrentPosition(({ coords }) => { const p = [coords.longitude, coords.latitude]; setStop(i, p); map.flyTo({ center: p, zoom: 14 }); },
    (e) => toast(e.code === 1 ? 'Standortfreigabe fehlt. Bitte im Browser erlauben.' : 'Standort nicht verfügbar.'), { enableHighAccuracy: true, timeout: 15000 });
}
$('addStop').onclick = () => { state.stops.splice(state.stops.length - 1, 0, { p: null, label: '' }); renderStops(); $('stops').children[state.stops.length - 2].querySelector('input').focus(); };
$('reverse').onclick = () => { state.stops.reverse(); save(); renderStops(); invalidate(); };

/* ---------- Gespann ---------- */
function renderVehicle() {
  const v = vehicle();
  $('vehicle').replaceChildren(...state.vehicles.map((x, i) => el('option', { value: i, textContent: x.name, selected: i === state.current })), el('option', { value: 'new', textContent: '+ Neues Gespann' }));
  $('plate').replaceChildren(...[['H', de(v.height, 2) + ' m'], ['B', de(v.width, 2) + ' m'], ['L', de(v.length, 2) + ' m'], ['Gewicht', de(v.weight, 2) + ' t'], ['Achse', de(v.axle, 2) + ' t'], ['', de(v.vmax) + ' km/h']]
    .map(([k, t]) => el('span', {}, k ? el('b', { textContent: k }) : null, t)));
  const over = [v.width > 3 && 'Breite über 3,00 m', v.height > 4 && 'Höhe über 4,00 m', v.length > 18.75 && 'Länge über 18,75 m', v.weight > 40 && 'Gewicht über 40 t', v.axle > 11.5 && 'Achslast über 11,5 t'].filter(Boolean);
  $('legal').hidden = !over.length;
  $('legal').textContent = over.join(', ') + '. Dafür brauchst du in der Regel eine Ausnahmegenehmigung, eventuell mit vorgeschriebener Strecke.';
}
let editing = null;
// Nicht form.elements.length verwenden: Das ist die Anzahl der Felder, nicht das Feld 'length'.
const fields = () => Object.fromEntries([...$('vehicleForm').querySelectorAll('input')].map((i) => [i.name, i]));
function openVehicle(index) {
  editing = index;
  const v = index === null ? { ...vehicle(), name: '' } : state.vehicles[index], f = fields();
  f.name.value = v.name;
  for (const k of Object.keys(FIELDS)) f[k].value = String(v[k]).replace('.', ',');
  f.perVehicle.checked = !!v.perVehicle;
  $('deleteVehicle').hidden = index === null || state.vehicles.length < 2;
  $('vehicleError').hidden = true;
  $('vehicleDialog').showModal();
}
$('vehicle').onchange = (e) => {
  if (e.target.value === 'new') { renderVehicle(); return openVehicle(null); }
  state.current = +e.target.value; save(); renderVehicle(); invalidate();
};
$('editVehicle').onclick = () => openVehicle(state.current);
$('cancelVehicle').onclick = () => $('vehicleDialog').close();
$('vehicleForm').onsubmit = (e) => { e.preventDefault(); $('saveVehicle').click(); };
$('saveVehicle').onclick = () => {
  const f = fields(), v = { name: f.name.value.trim(), perVehicle: f.perVehicle.checked };
  let error = v.name ? '' : 'Bitte eine Bezeichnung eintragen.';
  for (const [k, [lo, hi]] of Object.entries(FIELDS)) {
    v[k] = parseFloat(f[k].value.replace(',', '.'));
    if (!error && !(v[k] >= lo && v[k] <= hi)) { error = `${f[k].parentElement.firstChild.textContent.trim()}: Bitte einen Wert zwischen ${de(lo)} und ${de(hi)} eintragen.`; f[k].focus(); }
  }
  if (!error && v.single > v.weight) error = 'Das schwerste Einzelfahrzeug kann nicht schwerer sein als das ganze Gespann.';
  $('vehicleError').textContent = error; $('vehicleError').hidden = !error;
  if (error) return;
  if (editing === null) { state.vehicles.push(v); state.current = state.vehicles.length - 1; } else state.vehicles[editing] = v;
  save(); renderVehicle(); invalidate(); $('vehicleDialog').close();
};
$('deleteVehicle').onclick = () => {
  state.vehicles.splice(editing, 1); state.current = 0; save(); renderVehicle(); invalidate(); $('vehicleDialog').close();
};

/* ---------- Vorgaben ---------- */
document.querySelector(`[name=pref][value="${state.options.preference}"]`).checked = true;
$('grade').value = state.options.maxGrade; $('dest').checked = state.options.allowDestination; $('priv').checked = state.options.allowPrivate;
const option = (key, val) => { state.options[key] = val; save(); const had = route; invalidate(); if (had) plan(); };
$('pref').onchange = (e) => option('preference', +e.target.value);
$('grade').onchange = (e) => option('maxGrade', +e.target.value);
$('depart').onchange = () => { const had = route; invalidate(); if (had) plan(); };
$('trafficKey').value = trafficKey;
$('trafficKey').onchange = (e) => {
  trafficKey = e.target.value.trim();
  if (trafficKey && !/^[\w-]{16,64}$/.test(trafficKey)) { // falsch kopierten Text gar nicht erst an TomTom schicken
    trafficKey = ''; e.target.value = '';
    toast('Das ist kein TomTom-Schlüssel. Bitte noch einmal kopieren und einfügen.');
  }
  try { if (trafficKey) localStorage.setItem(KEY, trafficKey); else localStorage.removeItem(KEY); } catch { /* privater Modus */ }
  const had = route; invalidate(); if (had) plan();
};
$('dest').onchange = (e) => option('allowDestination', e.target.checked);
$('priv').onchange = (e) => option('allowPrivate', e.target.checked);

/* ---------- Planen ---------- */
let planId = 0;
async function plan() {
  const stops = state.stops.filter((s) => s.p);
  if (!state.stops[0].p || !state.stops[state.stops.length - 1].p) return toast('Bitte Start und Ziel festlegen: suchen oder auf die Karte tippen.');
  invalidate();
  const id = planId;
  $('go').disabled = true; $('progress').hidden = false;
  try {
    const r = await planRoute({ points: stops.map((s) => s.p), vehicle: { ...vehicle() }, options: { ...state.options, blocks: state.blocks, departure: $('depart').value, trafficKey }, onProgress: (t) => { if (id === planId) $('progress').textContent = t; } });
    if (id !== planId) return; // Eingaben wurden inzwischen geändert
    route = r;
    renderResult(); await drawRoute();
    $('panel').className = 'half';
    fit(r.coords);
    $('result').scrollIntoView({ block: 'start' });
  } catch (e) {
    if (id === planId) { console.error(e); toast(/fetch|network|timed? ?out/i.test(e.message) ? 'Der Routing-Server ist nicht erreichbar. Internetverbindung prüfen und erneut versuchen.' : e.message); }
  } finally {
    if (id === planId) { $('go').disabled = false; $('progress').hidden = true; }
  }
}
$('go').onclick = plan;

const duration = (s) => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const routeName = () => {
  const clean = (s) => s.label.split(',')[0];
  return (route.status === 'unchecked' ? 'UNGEPRÜFT ' : '') + (/^\d/.test(state.stops[0].label) ? 'Start' : clean(state.stops[0])) + ' - ' + (/^\d/.test(state.stops.at(-1).label) ? 'Ziel' : clean(state.stops.at(-1)));
};
const fileName = (ext) => routeName().normalize('NFC').replace(/[^\p{L}\p{N} -]/gu, '').replace(/\s+/g, '_') + '.' + ext;

/** Nachträglich ergänzen, für welche Gemeinden es keine amtlichen Meldungen gibt. */
async function showCoverage(r) {
  let text = '';
  try {
    r.coverage ??= await coverage(r);
    const names = (list) => list.sort((a, b) => b.length - a.length).map((t) => `${t.name} (${de(Math.max(0.1, t.length / 1000))} km)`).join(', ');
    const missing = r.coverage.filter((t) => t.name && !t.reported), present = r.coverage.filter((t) => t.reported), outside = r.coverage.find((t) => t.name === null);
    if (present.length) text += `Amtliche Meldungen vorhanden: ${names(present)}. `;
    if (missing.length) text += `Keine amtlichen Meldungen: ${names(missing)}. Dort zählt nur OpenStreetMap, achte besonders auf Schilder. `;
    if (outside) text += `Außerhalb von NRW (${de(outside.length / 1000)} km) gibt es keine amtliche Prüfung.`;
  } catch (e) { console.warn('Abdeckung', e); text = 'Welche Gemeinden amtliche Daten melden, ließ sich gerade nicht abfragen.'; }
  const box = $('coverage');
  if (r !== route || !box || !text) return;
  box.textContent = text; box.hidden = false;
}

/** Ehrlich sagen, woher die Sperrungen stammen und wo es keine Meldungen gibt. */
function closureNote(r) {
  const c = r.closures, clock = (t) => new Date(t).toLocaleString('de-DE', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' Uhr';
  if (!c) return 'Straßensperrungen konnten nicht geprüft werden.';
  const here = c.open.sources.filter((q) => r.coords.some((p) => covers(q, p))), parts = here.filter((q) => !q.failed).map((q) => `${q.name} (${clock(q.stand)})`);
  if (c.state === 'ok') parts.push(`TomTom (${clock(c.at)})`);
  let text = parts.length ? `Straßensperrungen geprüft: ${parts.join(', ')} und Baustellen aus OpenStreetMap. Nicht jede Sperrung ist gemeldet.`
    : c.open.state === 'ok' ? 'Straßensperrungen: Für diese Gegend gibt es noch keine offenen Meldungen, nur Baustellen aus OpenStreetMap. Achte auf Umleitungsschilder.'
      : 'Aktuelle Straßensperrungen sind gerade nicht abrufbar, nur Baustellen aus OpenStreetMap sind geprüft.';
  const issue = { badkey: 'TomTom hat den Schlüssel abgelehnt.', limit: 'Das TomTom-Kontingent ist aufgebraucht.', failed: 'TomTom antwortet nicht.' }[c.state];
  if (issue) text += ' ' + issue;
  const down = here.filter((q) => q.failed).map((q) => q.name);
  if (down.length) text += ' Gerade nicht abrufbar: ' + down.join(', ') + '.';
  return text;
}
function renderResult() {
  const r = route;
  const show = (at) => { if (innerWidth < 700) $('panel').className = 'peek'; map.flyTo({ center: at, zoom: 16 }); };
  const item = (cls, sign, title, text, s, at) => el('li', {}, el('button', { type: 'button', onclick: () => show(at) }, el('span', { className: 'sign ' + cls, textContent: sign }), el('span', {}, title, text ? el('small', { textContent: text }) : null), s == null ? null : el('span', { className: 'km', textContent: 'km ' + de(s / 1000) })));
  const finding = (v, withKm) => item(v.kind === 'motorroad' ? 'kfs' : '', v.sign, v.name || (v.bridge ? 'Brücke' : 'Beschränkung'), v.text, withKm ? v.s : null, v.at);
  const unique = [...new Map(r.avoided.map((a) => [a.name + a.sign, a])).values()];
  const source = { ok: 'OpenStreetMap und SEVAS (amtliche Daten für NRW, aber nicht jede Gemeinde meldet dort ihre Verbote)', failed: 'OpenStreetMap. Die amtlichen SEVAS-Daten waren nicht erreichbar, einzelne Verbote können fehlen' }[r.sevas] || 'OpenStreetMap';
  const status = {
    ok: ['Kein bekannter Konflikt', `Verbote für Zugmaschinen, Gewicht, Achslast und Maße sind abgeglichen mit ${source}.`],
    unchecked: ['Beschränkungen nicht geprüft', 'Der Datenserver antwortet nicht. Kraftfahrstraßen sind ausgeschlossen, Verbote für Zugmaschinen, Gewichte und Maße aber nicht vollständig geprüft.'],
    check: [r.violations.length === 1 ? 'Route mit 1 fraglichen Stelle' : `Route mit ${r.violations.length} fraglichen Stellen`,
      (r.partial ? 'Die Suche wurde vorzeitig beendet, vielleicht gibt es noch eine bessere Route. ' : 'Einen Weg ohne diese Stellen habe ich nicht gefunden. ') + 'Laut Kartendaten passt dein Gespann dort nicht. Die Daten können falsch oder veraltet sein, vor Ort gilt das Schild.' + (r.violations.some((v) => v.bridge) ? ' Über eine Brücke nur fahren, wenn dort kein kleineres Gewicht steht als deines.' : '') + (r.violations.some((v) => v.kind === 'closure') ? ' Eine gesperrte Straße ließ sich nicht umfahren, erkundige dich vorher.' : '')],
  }[r.status];
  const roads = closureNote(r);
  const doubt = r.status === 'check', notes = r.warnings.filter((w) => !w.check);
  const act = (label, fn, cls = '') => el('button', { type: 'button', className: cls, textContent: label, onclick: fn });
  $('result').replaceChildren(
    el('p', { className: 'totals' }, de(r.length / 1000) + ' km', el('small', { textContent: 'ca. ' + duration(r.time) })),
    el('div', { className: 'status ' + (doubt ? 'doubt' : r.status) }, el('b', { textContent: status[0] }), status[1]),
    el('p', { className: 'note', textContent: roads }),
    el('p', { className: 'note', id: 'coverage', hidden: true }),
    ...(r.status === 'unchecked' || r.partial || r.sevas === 'failed' ? [el('button', { type: 'button', textContent: r.partial ? 'Noch einmal suchen' : 'Erneut prüfen', onclick: plan })] : []),
    ...(doubt ? [el('ul', { className: 'finds' }, ...r.violations.map((v) => finding(v, true)))] : []),
    el('div', {}, el('div', { className: 'mix' }, ...Object.entries(r.stats).filter(([, m]) => m > 0).map(([k, m]) => { const i = el('i'); i.style.cssText = `flex:${m};background:${COLORS[k]}`; return i; })),
      el('p', { className: 'legend' }, ...Object.entries(r.stats).filter(([, m]) => m >= 50).map(([k, m]) => { const i = el('i'); i.style.background = COLORS[k]; return el('span', {}, i, `${LABELS[k]} ${de(m / 1000)} km`); }))),
    el('div', { className: 'actions' },
      act('Navigation starten', () => startNav(false), 'primary big'),
      act('Google Maps', openGoogle), act('Probefahrt', () => startNav(true)),
      act('GPX speichern', () => download(toGPX(r, routeName()), fileName('gpx'), 'application/gpx+xml')),
      act('KML speichern', () => download(toKML(r, routeName()), fileName('kml'), 'application/vnd.google-earth.kml+xml'))),
    ...(notes.length ? [el('h3', { textContent: `Unterwegs beachten (${notes.length})` }), el('ul', { className: 'finds' }, ...notes.map((w) => item('warn', '!', w.title, w.text, w.s, w.at)))] : []),
    ...(unique.length ? [el('h3', { textContent: `Umfahren (${unique.length})` }), el('ul', { className: 'finds' }, ...unique.map((v) => finding(v, false)))] : []),
  );
  $('result').hidden = false; $('share').hidden = false;
  showCoverage(r);
}

$('share').onclick = async () => {
  const url = location.origin + location.pathname + '#r=' + b64.enc({ s: state.stops.filter((s) => s.p), v: vehicle(), o: state.options });
  try {
    if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ title: 'GrünSpur', url });
    else { await navigator.clipboard.writeText(url); toast('Link kopiert. Auf dem Handy öffnen, dann ist die Route dort geladen.'); }
  } catch (e) { if (e.name !== 'AbortError') toast('Teilen hat nicht funktioniert.'); }
};

/* ---------- Google Maps ---------- */
async function openGoogle() {
  const body = $('googleBody'), r = route;
  body.replaceChildren(el('p', { textContent: 'Setze Zwischenpunkte …' }));
  $('googleDialog').showModal();
  try {
    const g = await planGoogle(r, (t) => { body.firstChild.textContent = t; });
    if (r !== route) return;
    const stages = 1 + nextStage(g.points, 0).left;
    const link = (url, text, cls = 'plain') => el('a', { className: 'button ' + cls, href: url, target: '_blank', rel: 'noopener', textContent: text });
    body.replaceChildren(
      el('div', { className: 'status unchecked' }, el('b', { textContent: 'Google Maps übernimmt die Route nicht genau' }),
        'Ein Link kann nur Punkte weitergeben. Dazwischen rechnet Google selbst, auch nach Verkehrslage, und kennt weder dein Gespann noch die Verbote für Zugmaschinen.'),
      el('h3', { textContent: 'Genau diese Route fahren' }),
      el('button', { type: 'button', className: 'primary', textContent: 'Navigation hier starten', onclick: () => { $('googleDialog').close(); startNav(false); } }),
      el('button', { type: 'button', textContent: 'GPX für OsmAnd speichern', onclick: () => download(toGPX(r, routeName()), fileName('gpx'), 'application/gpx+xml') }),
      el('p', { className: 'note', textContent: 'In OsmAnd die Datei öffnen, dann Navigation → Einstellungen → „Track folgen“. Einzelne Ansagen können dort ungenau sein. Wer die Linie verlässt, wird von OsmAnd neu geführt, ohne die Prüfungen dieser App.' }),
      el('h3', { textContent: 'Trotzdem Google Maps' }),
      link(g.url, `Ganze Strecke (${g.waypoints} Zwischenpunkte)`),
      ...(stages > 1 ? [
        el('button', { type: 'button', textContent: `In ${stages} Etappen mit Prüfhalt fahren`, onclick: () => startTrip(r, g.points) }),
        el('p', { className: 'note', textContent: 'Jede Etappe hat eigene, dichtere Zwischenpunkte. Dazwischen hältst du an, prüfst Ladung und Verriegelung und öffnest die nächste. Umwege von Google sind trotzdem möglich.' }),
      ] : []),
      el('p', { className: 'note', textContent: 'Vergleiche vor der Abfahrt Linie und Kilometer mit deiner Route: ' + de(r.length / 1000) + ' km. Meldet Google eine Sperrung, die hier fehlt, prüfe sie vor der Abfahrt.' }),
    );
  } catch (e) {
    console.error(e);
    body.replaceChildren(el('p', { textContent: 'Der Link konnte nicht erstellt werden. Nutze die Navigation in dieser App oder die GPX-Datei.' }));
  }
}
$('closeGoogle').onclick = () => $('googleDialog').close();

/* ---------- Google Maps in Etappen mit Prüfhalt ---------- */
// Wird gespeichert, weil das Handy die App schließen kann, während Google Maps vorne läuft.
const TRIP = 'schlepperroute-fahrt';
let trip = null;
const saveTrip = () => { try { if (trip) localStorage.setItem(TRIP, JSON.stringify(trip)); else localStorage.removeItem(TRIP); } catch { /* privater Modus */ } };
try {
  const t = JSON.parse(localStorage.getItem(TRIP));
  if (t && Date.now() - t.time < 864e5 && t.coords.length > 1 && t.coords.every(validPoint) && t.points.length && t.points.every((v) => validPoint(v.p) && Number.isFinite(v.s)) && [t.no, t.from, t.to].every(Number.isFinite)) trip = t;
} catch { /* keine laufende Fahrt */ }

function startTrip(r, points) {
  trip = { time: Date.now(), no: 0, from: 0, to: 0, points, coords: r.coords.map((p) => [+p[0].toFixed(5), +p[1].toFixed(5)]) };
  $('googleDialog').close();
  showHalt();
}
function endTrip() { trip = null; saveTrip(); $('haltDialog').close(); }

/** Streckenmeter des Standorts. Ohne brauchbaren Standort gilt das geplante Ende der letzten Etappe. */
function tripPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      const hit = new LineIndex(trip.coords).nearest([coords.longitude, coords.latitude]);
      resolve(hit && hit.d < 300 && hit.s > trip.from - 500 && hit.s < trip.to + 5000 ? hit.s : null);
    }, () => resolve(null), { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 });
  });
}

function showHalt() {
  const total = trip.points[trip.points.length - 1].s, first = trip.no === 0, last = !first && trip.to >= total;
  const km = (s) => de(s / 1000), out = el('div', { className: 'haltNext' }), box = $('haltDialog');
  const stageLink = (st, text, cls) => el('a', { className: 'button ' + cls, href: st.url, target: '_blank', rel: 'noopener', textContent: text, onclick: () => {
    Object.assign(trip, { no: trip.no + 1, from: st.from, to: st.to, url: st.url, time: Date.now() }); saveTrip();
    setTimeout(showHalt, 400); // erst den Link öffnen lassen
  } });
  const checks = ['Ich stehe sicher und nicht auf der Fahrbahn', 'Ladung ist gesichert', 'Anhängung und Verriegelungen sind zu'].map((text) => {
    const c = el('input', { type: 'checkbox', onchange: ready });
    return el('label', { className: 'check' }, c, text);
  });
  async function ready() {
    if (!checks.every((l) => l.firstChild.checked)) return out.replaceChildren();
    const now = trip;
    out.replaceChildren(el('p', { className: 'note', textContent: 'Bestimme deinen Standort …' }));
    const s = first ? 0 : await tripPosition();
    if (trip !== now || !checks.every((l) => l.firstChild.checked)) return;
    const st = nextStage(trip.points, s ?? trip.to, first ? trip.points[0].p : null);
    out.replaceChildren(
      s === null ? el('p', { className: 'note', textContent: 'Dein Standort auf der Route ließ sich nicht bestimmen. Die Etappe beginnt mit dem nächsten geplanten Punkt.' }) : '',
      stageLink(st, `Etappe ${trip.no + 1} öffnen: km ${km(st.from)} bis ${km(st.to)}`, 'primary'));
  }
  $('haltTitle').textContent = first ? 'Vor der Abfahrt' : last ? 'Letzte Etappe läuft' : `Prüfhalt nach Etappe ${trip.no}`;
  $('haltBody').replaceChildren(...(last ? [
    el('p', { textContent: 'Google Maps führt dich jetzt bis zum Ziel. Danach kannst du die Fahrt hier beenden.' }),
  ] : [
    el('p', { textContent: first ? 'Alles prüfen, dann öffnet sich die erste Etappe in Google Maps.'
      : `Diese Etappe endet bei km ${km(trip.to)} von ${km(total)}. Fahre am Ende bis zur nächsten sicheren Haltemöglichkeit weiter und komme dann hierher zurück.` }),
    ...checks, out,
  ]), ...(first ? [] : [el('a', { className: 'button plain', href: trip.url, target: '_blank', rel: 'noopener', textContent: `Etappe ${trip.no} noch einmal öffnen` })]));
  if (!box.open) box.showModal();
}
$('endTrip').onclick = () => { if (trip?.no === 0 || confirm('Fahrt in Etappen beenden?')) endTrip(); };
$('haltDialog').oncancel = (e) => e.preventDefault(); // nicht versehentlich wegwischen
if (trip) showHalt();

/* ---------- Zielführung ---------- */
const arrowSvg = (d) => (d.icon === 'flag' ? '<svg viewBox="0 0 72 72" fill="none" stroke="#f6c522" stroke-width="7" stroke-linejoin="round"><path d="M18 66V8h36L44 23l10 15H18"/></svg>'
  : d.icon === 'round' ? `<svg viewBox="0 0 72 72" fill="none" stroke="#f6c522" stroke-width="7"><circle cx="36" cy="36" r="25"/><text x="36" y="46" text-anchor="middle" fill="#fff" stroke="none" font-size="30" font-weight="700" font-family="Bahnschrift, sans-serif">${Number(d.exit) || ''}</text></svg>`
    : `<svg viewBox="0 0 72 72" fill="none" stroke="#f6c522" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"><path d="M36 66V38"/><g transform="rotate(${Number(d.arrow) || 0} 36 38)"><path d="M36 38V10M24 22L36 9l12 13"/></g></svg>`);

let puck, follow = true, rerouting = false, watchTimer, savedAt = 0;
// Merkt sich die laufende Fahrt, falls das Handy die App im Hintergrund schließt.
const RIDE = 'schlepperroute-navi';
function saveRide(on) {
  savedAt = Date.now();
  try {
    if (!on) return localStorage.removeItem(RIDE);
    const rest = route.points.slice(1, -1).filter((p) => (route.index.nearest(p)?.s ?? 0) > navigator_.s);
    localStorage.setItem(RIDE, JSON.stringify({ time: savedAt, goals: [...rest, route.points.at(-1)] }));
  } catch { /* privater Modus */ }
}

/** Unterwegs alle 5 Minuten: Gibt es neue Sperrungen auf der restlichen Strecke? */
async function checkAhead() {
  const nav = navigator_, r = route;
  if (!nav || rerouting || !nav.last) return;
  const ahead = r.coords.slice(Math.max(0, r.cum.findIndex((s) => s >= nav.s) - 1)), xs = ahead.map((c) => c[0]), ys = ahead.map((c) => c[1]);
  const { items } = await loadClosures([Math.min(...xs) - 0.01, Math.min(...ys) - 0.01, Math.max(...xs) + 0.01, Math.max(...ys) + 0.01], trafficKey);
  if (navigator_ !== nav || route !== r || rerouting) return;
  const fresh = checkRoute(items, r.index, { ...r.vehicle, time: [Date.now(), Date.now() + r.time * 1000] }).filter((f) => f.level === 'block' && f.end > nav.s + 50 && !r.knownIds.has(f.item.id));
  if (!fresh.length) return;
  nav.say('Neue Straßensperrung auf deiner Route. Ich suche einen anderen Weg.');
  toast('Neue Straßensperrung: ' + fresh[0].name);
  fresh.forEach((f) => r.knownIds.add(f.item.id));
  await reroute(nav.last, Math.max(...fresh.map((f) => f.end)));
}
function startNav(simulate) {
  document.body.classList.add('navigating'); $('nav').hidden = false; map.resize();
  follow = true; $('recenter').hidden = true; rerouting = false;
  puck = new maplibregl.Marker({ element: el('div', { className: 'puck', innerHTML: '<svg viewBox="0 0 44 44"><path d="M22 3l15 36-15-8-15 8z" fill="#0b5cad" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>' }), rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat(route.coords[0]).addTo(map);
  $('navDist').textContent = 'Suche GPS …'; $('navText').textContent = ''; $('navArrow').innerHTML = ''; $('navEta').textContent = duration(route.time); $('navRest').textContent = de(route.length / 1000) + ' km'; $('navWarn').hidden = true;
  navigator_ = new Navigator(route, {
    update: onNavUpdate,
    offRoute: (p) => reroute(p),
    arrived: () => { saveRide(false); clearInterval(watchTimer); $('navDist').textContent = 'Ziel erreicht'; $('navText').textContent = ''; $('navArrow').innerHTML = arrowSvg({ icon: 'flag' }); $('navWarn').hidden = true; $('navEta').textContent = 'Angekommen'; $('navRest').textContent = ''; },
    error: (m) => { $('navDist').textContent = m; },
  });
  navigator_.voice = $('navVoice').getAttribute('aria-pressed') === 'true';
  navigator_.start({ simulate });
  if (!simulate) saveRide(true);
  navigator_.simulated = simulate;
  clearInterval(watchTimer); watchTimer = setInterval(checkAhead, 5 * 60e3);
}
function onNavUpdate(u) {
  puck.setLngLat(u.p);
  $('navSpeed').hidden = u.speed == null; $('navSpeed').firstChild.textContent = Math.round((u.speed || 0) * 3.6);
  if (!navigator_.simulated && Date.now() - savedAt > 30e3) saveRide(true);
  if (u.heading != null) puck.setRotation(u.heading);
  if (follow) map.easeTo({ center: u.p, zoom: 16.2, pitch: 50, ...(u.heading != null ? { bearing: u.heading } : {}), offset: [0, innerHeight * 0.18], duration: 700, easing: (t) => t });
  if (u.offRoute) { if (!rerouting) { $('navDist').textContent = 'Abseits der Route'; $('navText').textContent = ''; $('navArrow').innerHTML = ''; } return; }
  const d = describe(u.step);
  $('navArrow').innerHTML = arrowSvg(d);
  $('navDist').textContent = roundDist(u.distance);
  $('navText').textContent = (u.step.cmd === 'end' ? 'bis zum Ziel' : d.text) + (u.next && u.next.cmd !== 'end' && u.next.s - u.step.s < 150 ? ', dann ' + describe(u.next).text : '');
  $('navEta').textContent = new Date(Date.now() + u.time * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr';
  $('navRest').textContent = `${de(u.rest / 1000)} km, ${duration(u.time)}`;
  $('navWarn').hidden = !u.warning;
  if (u.warning) $('navWarn').textContent = `${u.warning.title} ${u.warning.s > route.length - u.rest ? 'in ' + roundDist(u.warning.s - (route.length - u.rest)) : 'jetzt'}`;
}
async function reroute(p, beyond) {
  if (rerouting) return;
  rerouting = true;
  const nav = navigator_, old = route;
  $('navDist').textContent = 'Berechne neu …'; $('navText').textContent = '';
  try {
    const rest = old.points.slice(1, -1).filter((s) => (old.index.nearest(s)?.s ?? 0) > nav.s);
    const goal = old.points[old.points.length - 1];
    if (dist(p, goal) < 40) return;
    const options = { ...old.options, blocks: state.blocks, departure: null, trafficKey };
    const r = await planDetour({ from: p, old, s: nav.s, beyond, options }).catch(() => null)
      || await planRoute({ points: [p, ...rest, goal], vehicle: old.vehicle, options });
    if (navigator_ !== nav) return;
    route = r; nav.setRoute(r); drawRoute(); renderResult();
    nav.say(r.status === 'check' ? 'Neue Route mit fraglicher Stelle. Bitte auf die Schilder achten.' : r.status === 'unchecked' ? 'Neue Route. Achtung, Gewichte und Höhen sind nicht geprüft.' : 'Neue Route berechnet.');
    if (r.status === 'unchecked') toast('Ersatzroute ohne Prüfung von Gewicht und Maßen.');
  } catch (e) { console.error(e); if (navigator_ === nav) $('navText').textContent = 'Neuberechnung fehlgeschlagen. Bitte zur Route zurückkehren.'; } finally {
    rerouting = false; nav.off = -25; // nächster Versuch erst nach etwa 30 Sekunden
  }
}
map.on('dragstart', () => { if (navigator_) { follow = false; $('recenter').hidden = false; } });
$('recenter').onclick = () => { follow = true; $('recenter').hidden = true; };
$('navVoice').onclick = (e) => {
  const on = e.target.getAttribute('aria-pressed') !== 'true';
  e.target.setAttribute('aria-pressed', on); e.target.textContent = on ? 'Ton an' : 'Ton aus';
  if (navigator_) navigator_.voice = on;
  if (!on) window.speechSynthesis?.cancel();
};
let askTimer;
$('navBlocked').onclick = async (e) => {
  const b = e.currentTarget, nav = navigator_, reset = () => { clearTimeout(askTimer); b.textContent = 'Gesperrt'; b.classList.remove('sure'); };
  if (!nav?.last || rerouting) return;
  if (!b.classList.contains('sure')) { b.classList.add('sure'); b.textContent = 'Straße vor dir gesperrt?'; askTimer = setTimeout(reset, 5000); return; } // Schutz vor Versehen
  reset();
  const ahead = [70, 140].filter((d) => nav.s + d < route.length - 30).map((d) => pointAt(route.coords, route.cum, nav.s + d).map((x) => +x.toFixed(6)));
  if (!ahead.length || state.blocks.length + ahead.length > 60) return toast(ahead.length ? 'Mehr als 60 eigene Sperren sind nicht möglich.' : 'Du bist schon fast am Ziel.');
  state.blocks.push(...ahead); save(); drawBlocks();
  nav.say('Gesperrt. Ich suche einen anderen Weg. Wende nur, wo es sicher möglich ist.');
  toast('Sperre gemerkt. Später auf der Karte antippen, um sie zu entfernen.');
  await reroute(nav.last);
};
$('navStop').onclick = () => {
  saveRide(false); clearInterval(watchTimer);
  navigator_?.stop(); navigator_ = null; puck?.remove();
  document.body.classList.remove('navigating'); $('nav').hidden = true; map.resize();
  if (route) fit(route.coords);
};

/* ---------- Bedienfeld auf dem Handy ---------- */
let dragY = null;
$('handle').onpointerdown = (e) => { dragY = e.clientY; $('handle').setPointerCapture(e.pointerId); };
$('handle').onpointerup = (e) => {
  const steps = ['peek', 'half', 'full'], i = steps.indexOf($('panel').className), d = dragY - e.clientY;
  $('panel').className = steps[Math.abs(d) < 8 ? (i + 1) % 3 : Math.max(0, Math.min(2, i + Math.sign(d)))];
};
$('handle').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('panel').className = { peek: 'half', half: 'full', full: 'peek' }[$('panel').className]; } };

renderVehicle(); renderStops(); drawBlocks();
if (shared) plan();
let ride = null;
try { ride = JSON.parse(localStorage.getItem(RIDE)); if (!(ride && Date.now() - ride.time < 12 * 36e5 && ride.goals.length && ride.goals.every(validPoint))) ride = null; } catch { ride = null; }
if (ride && !shared) {
  const drop = () => { saveRide(false); $('resume').hidden = true; };
  $('resume').hidden = false;
  $('resumeNo').onclick = drop;
  $('resumeGo').onclick = () => {
    if (!navigator.geolocation) return toast('Dieses Gerät stellt keinen Standort bereit.');
    $('resumeGo').disabled = true;
    navigator.geolocation.getCurrentPosition(async ({ coords: c }) => {
      const label = (p) => state.stops.find((s) => s.p && dist(s.p, p) < 1)?.label || coordLabel(p);
      state.stops = [{ p: [c.longitude, c.latitude], label: 'Mein Standort' }, ...ride.goals.map((p) => ({ p, label: label(p) }))];
      save(); renderStops(); await plan();
      $('resumeGo').disabled = false;
      if (route) { $('resume').hidden = true; startNav(false); }
    }, (e) => { $('resumeGo').disabled = false; toast(e.code === 1 ? 'Standortfreigabe fehlt. Bitte im Browser erlauben.' : 'Standort nicht verfügbar.'); }, { enableHighAccuracy: true, timeout: 15000 });
  };
}
// Ist der Standort schon freigegeben, zeigt die Karte ihn sofort und nimmt ihn als Start, wenn noch keiner gesetzt ist.
navigator.permissions?.query({ name: 'geolocation' }).then((s) => {
  if (s.state !== 'granted' || shared) return;
  if (!state.stops[0].p) locate(0);
  mapReady.then(() => { if (!navigator_ && !route) live.trigger(); });
}).catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
