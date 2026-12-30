// Lädt Gewichts-, Achslast- und Maßbeschränkungen aus OpenStreetMap (Overpass)
// und vergleicht sie mit dem Gespann.
import { dist, bearing, lerp, pointAt } from './geo.js';
import { drivingBan, limitLevel, forDirection } from './rules.js';
import { loadSevas } from './sevas.js';
import { CORRECTIONS } from './corrections.js';

const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const RULES = [
  // [Tag, Fahrzeugfeld, Einheit, Text]
  ['maxweight', 'weight', 't', 'Gewicht'],
  // Zeichen 253 mit Massenangabe: Es zählt die zulässige Gesamtmasse samt Anhänger, auch bei leerer Fahrt.
  ['maxweightrating', 'gross', 't', 'Zulässige Gesamtmasse'],
  ['maxweightrating:hgv', 'gross', 't', 'Zeichen 253: zulässige Gesamtmasse'],
  ['maxweight:hgv', 'gross', 't', 'Zeichen 253: zulässige Gesamtmasse'],
  ['maxaxleload', 'axle', 't', 'Achslast'],
  ['maxheight', 'height', 'm', 'Höhe'],
  ['maxheight:physical', 'height', 'm', 'Höhe'],
  ['maxwidth', 'width', 'm', 'Breite'],
  ['maxwidth:physical', 'width', 'm', 'Breite'],
  ['maxlength', 'length', 'm', 'Länge'],
];

/** "7,5 t" -> 7.5, "7500 kg" -> 7.5, "3.8 m" -> 3.8, "12'6\"" -> 3.81, "none" -> null */
export function parseValue(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase().replace(',', '.');
  const ft = s.match(/^(\d+)'\s*(?:(\d+)")?$/);
  if (ft) return (+ft[1] * 12 + +(ft[2] || 0)) * 0.0254;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(t|kg|m|cm|st|lbs)?$/);
  if (!m) return null;
  const v = +m[1];
  return { kg: v / 1000, cm: v / 100, st: v * 0.90718, lbs: v * 0.00045359 }[m[2]] ?? v;
}

const NO_ROAD = '^(footway|steps|corridor|pedestrian|construction|proposed|platform)$';
const fmt = (n) => String(Math.round(n * 100) / 100).replace('.', ',');

const day = (iso) => new Date(iso).toLocaleDateString('de-DE', { day: 'numeric', month: 'numeric', year: 'numeric' });
/** Straßensperrung: Sie zählt nur, wenn sie in die Fahrzeit fällt. */
function closed(tags, vehicle) {
  const [begin, finish] = vehicle.time || [Date.now(), Date.now()];
  const from = Date.parse(tags.closure_from || ''), to = Date.parse(tags.closure_to || '');
  if (from > finish || to < begin) return [];
  const live = tags.closure === 'yes', opened = Date.parse(tags.opening_date || '') < begin;
  const until = to ? ` bis ${day(to)}` : !live && tags.opening_date && !opened ? ` bis etwa ${tags.opening_date}` : '';
  return [{
    kind: 'closure', sign: '', level: opened ? 'warn' : 'block',
    text: live ? `Straße gesperrt${until} (Meldung: ${tags.source_name})` : opened ? 'Laut OpenStreetMap Baustelle, sollte inzwischen fertig sein' : `Straße wegen Bauarbeiten gesperrt${until} (OpenStreetMap)`,
  }];
}

/** Baustelle mit Durchfahrt: ein Hinweis, oder ein Hindernis, wenn das Gespann nicht durch die Restbreite, -höhe oder Traglast passt. */
function narrowed(tags, vehicle) {
  if (!closed(tags, vehicle).length) return [];
  const tight = [['rest_width', 'width', 'm', 'Restbreite'], ['rest_height', 'height', 'm', 'Höhe'], ['rest_weight', 'weight', 't', 'Gewicht']]
    .find(([key, field]) => tags[key] && vehicle[field] > tags[key]);
  const until = tags.closure_to ? ` bis ${day(tags.closure_to)}` : '', from = `(Meldung: ${tags.source_name})`;
  if (!tight) return [{ kind: 'closure', sign: '', level: 'warn', text: tags.at_times ? `Zeitweise gesperrt${until}, Uhrzeiten vor Ort beachten ${from}` : `Baustelle${until}, Fahrbahn eingeschränkt${tags.rest_width ? `, Restbreite ${fmt(tags.rest_width)} m` : ''} ${from}` }];
  const [key, field, unit, label] = tight;
  return [{ kind: 'closure', sign: `${fmt(tags[key])} ${unit}`, unit, level: 'block', text: `Baustelle${until}: ${label} ${fmt(tags[key])} ${unit}, Gespann ${fmt(vehicle[field])} ${unit} ${from}` }];
}

/** Liefert alle Konflikte eines Objekts mit dem Fahrzeug. dir: Fahrtrichtung relativ zur Linie, null = beide betrachten. */
export function conflicts(raw, vehicle, dir = null) {
  if (raw.closure === 'part') return narrowed(raw, vehicle);
  if (raw.closure === 'yes' || raw.highway === 'construction') return closed(raw, vehicle);
  const out = [], tags = forDirection(raw, dir), official = tags.source === 'sevas';
  if (tags.motorroad === 'yes') {
    out.push({ kind: 'motorroad', sign: 'KFS', level: 'block', text: 'Kraftfahrstraße' });
  }
  if (tags.through === 'yes') {
    out.push({ kind: 'ban', sign: 'Z 253', level: 'warn', text: 'Zeichen 253 für Durchgangsverkehr: land- und forstwirtschaftliche Fahrten sind in der Regel ausgenommen' });
  }
  const ban = drivingBan(tags, vehicle);
  if (ban) out.push(ban);
  for (const [key, field, unit, label] of RULES) {
    if (tags[key] == null && tags[key + ':conditional'] == null) continue;
    if (tags[key + ':agricultural'] === 'none') continue;
    // Zeichen 262 gilt bei Zügen je Einzelfahrzeug. Standard ist trotzdem der ganze Zug (sicherer bei Brücken).
    const own = key === 'maxweight' && vehicle.perVehicle ? vehicle.single : vehicle[field] ?? vehicle.weight;
    const hit = limitLevel(parseValue(tags[key]), own, tags[key + ':conditional'], parseValue, vehicle);
    if (!hit) continue;
    const bridge = tags.bridge && tags.bridge !== 'no';
    out.push({
      kind: key, sign: `${fmt(hit.limit)} ${unit}`, unit, level: hit.level === 'destination' && !bridge ? 'destination' : 'block', bridge: !!bridge,
      text: `${bridge ? 'Brücke: ' : tags.route === 'ferry' ? 'Fähre: ' : ''}${label} max. ${fmt(hit.limit)} ${unit}, Gespann ${fmt(own)} ${unit}`,
    });
  }
  if (official) for (const c of out) c.text += ' (amtlich, SEVAS)';
  if (tags.source === 'local') for (const c of out) c.text += ' (von einem Fahrer gemeldet)';
  // Fahrbahnbreite ist in OSM oft geschätzt und hat meist Bankett: erst bei deutlicher Unterschreitung sperren.
  const w = parseValue(tags.width);
  if (tags.highway && w !== null && w >= 1 && w < vehicle.width) {
    out.push({
      kind: 'width', sign: `${fmt(w)} m`, unit: 'm', level: w + 0.3 < vehicle.width ? 'block' : 'warn',
      text: `Fahrbahn laut Karte ${fmt(w)} m breit, Gespann ${fmt(vehicle.width)} m`,
    });
  }
  return out;
}

export function buildQuery([w, s, e, n]) {
  const bb = [s, w, n, e].map((v) => v.toFixed(5)).join(',');
  return `[out:json][timeout:50][bbox:${bb}];
(way[highway][highway!~"${NO_ROAD}"][~"^(maxweight|maxweightrating|maxweightrating:hgv|maxaxleload|maxheight|maxheight:physical|maxwidth|maxwidth:physical|maxlength|width)$"~"^[0-9]"];
way[highway][highway!~"${NO_ROAD}"][~"^(access|vehicle|motor_vehicle|motorcar|hgv|agricultural)$"~"(^|;)(no|destination|delivery|customers|permit|forestry)(;|$)"];
way[highway][highway!~"${NO_ROAD}"][~"^(access|vehicle|motor_vehicle|motorcar|hgv|agricultural|maxweight|maxweightrating|maxaxleload|maxheight|maxwidth|maxlength)(:(hgv|forward|backward|conditional))+$"~"."];
way[highway][highway!~"${NO_ROAD}"][~"^traffic_sign(:forward|:backward)?$"~"(250|251|253|260|257-58)"];
way[highway][motorroad=yes];
way[highway=construction][construction!~"^(footway|cycleway|path|steps|pedestrian|platform|motorway|motorway_link)$"];
way[highway][bicycle_road=yes];
way[route=ferry][~"^(maxweight|maxweightrating|maxweightrating:hgv|maxaxleload|maxheight|maxwidth|maxlength)$"~"^[0-9]"];
node[highway!=elevator][~"^(maxweight|maxaxleload|maxheight|maxheight:physical|maxwidth|maxwidth:physical|maxlength)$"~"^[0-9]"];);
out tags geom;`;
}

let cache = null;
const contains = (o, i) => o[0] <= i[0] && o[1] <= i[1] && o[2] >= i[2] && o[3] >= i[3];

async function query(url, body, signal) {
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: body }), signal });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  // Overpass meldet Abbrüche mit Status 200 und "remark": dann wären die Daten unvollständig.
  if (/error|timed out/i.test(json.remark || '')) throw new Error(json.remark);
  return json.elements;
}

/** Server gestaffelt fragen: Der nächste startet bei Fehler oder nach 8 s ohne Antwort, die erste gute Antwort zählt. */
function race(body, limit = 60000) {
  return new Promise((resolve, reject) => {
    const queue = [...SERVERS, ...SERVERS], ctl = new AbortController();
    let open = 0, timer, last;
    const finish = (fn, value) => { clearTimeout(timer); clearTimeout(end); fn(value); ctl.abort(); };
    const end = setTimeout(() => finish(reject, last || new Error('Zeitüberschreitung')), limit);
    const next = () => {
      clearTimeout(timer);
      const url = queue.shift();
      if (!url) return;
      open++;
      query(url, body, ctl.signal).then((r) => finish(resolve, r), (e) => {
        if (ctl.signal.aborted) return;
        last = e; open--;
        if (queue.length) { clearTimeout(timer); timer = setTimeout(next, queue.length < SERVERS.length ? 4000 : 300); } else if (!open) finish(reject, last);
      });
      if (queue.length) timer = setTimeout(next, 8000);
    };
    next();
  });
}

/** Lädt alle Beschränkungen im Ausschnitt (OpenStreetMap und SEVAS). Wirft, wenn kein OSM-Server antwortet. */
export async function loadRestrictions(bbox) {
  if (cache && contains(cache.bbox, bbox) && Date.now() - cache.at < 3600e3) return cache.items;
  let elements;
  const official = loadSevas(bbox);
  try { elements = await race(buildQuery(bbox)); } catch (err) {
    throw new Error('Beschränkungen konnten nicht geladen werden (' + (err?.message || 'keine Antwort') + ')');
  }
  const items = elements.map((el) => ({
    id: el.type + '/' + el.id, tags: el.tags || {},
    coords: el.type === 'node' ? [[el.lon, el.lat]] : (el.geometry || []).filter(Boolean).map((p) => [p.lon, p.lat]),
  })).filter((it) => it.coords.length);
  const sevas = await official;
  items.push(...sevas.items, ...CORRECTIONS);
  items.sevas = sevas.state;
  // Fehlt die amtliche Quelle, beim nächsten Mal erneut versuchen.
  if (sevas.state !== 'failed') cache = { bbox, items, at: Date.now() };
  return items;
}
/** Wie viele Meter eines Weges werden von der Route tatsächlich befahren? Reines Kreuzen zählt nicht. */
export function overlap(coords, index, tol = 3) {
  if (coords.length === 1) {
    const hit = index.nearest(coords[0]);
    return hit && hit.d < 3 ? { length: 1, total: 1, s: hit.s, end: hit.s, dir: null, at: coords[0], segs: [] } : null;
  }
  let length = 0, total = 0, first = null, end = 0, along = 0;
  const segs = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i], b = coords[i + 1], d = dist(a, b);
    if (!d) continue;
    total += d;
    const n = Math.max(1, Math.ceil(d / 6)), dir = bearing(a, b);
    let hits = 0;
    for (let k = 0; k < n; k++) {
      const p = lerp(a, b, (k + 0.5) / n);
      const hit = index.nearest(p, dir, 25);
      // Biegt die Route an der Einmündung nur ab, liegt der Punkt vor oder hinter ihr statt neben ihr: nicht befahren.
      if (hit && hit.d > 0.5) {
        const off = bearing(pointAt(index.coords, index.cum, hit.s), p) - dir;
        if (Math.abs(Math.cos((off * Math.PI) / 180)) > 0.7) continue;
      }
      if (hit && hit.d < tol) {
        hits++; end = Math.max(end, hit.s);
        const turn = bearing(index.coords[hit.i], index.coords[hit.i + 1]) - dir;
        along += Math.cos((turn * Math.PI) / 180) > 0 ? 1 : -1;
        if (!first || hit.s < first.s) first = { s: hit.s, at: p };
      }
    }
    if (hits) { length += (d * hits) / n; segs.push(i); }
  }
  return first ? { length, total, ...first, end, dir: along === 0 ? null : along > 0 ? 'forward' : 'backward', segs } : null;
}

/** Längstes Stück der Route innerhalb gemeldeter Flächen. Eine berührte Einmündung ist zu kurz und zählt nicht. */
export function inside(rings, index) {
  const xs = rings.flat().map((p) => p[0]), ys = rings.flat().map((p) => p[1]), pad = 0.0005;
  const [w, s, e, n] = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
  const has = ([x, y]) => rings.some((r) => {
    let c = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > y) !== (r[j][1] > y) && x < ((r[j][0] - r[i][0]) * (y - r[i][1])) / (r[j][1] - r[i][1]) + r[i][0]) c = !c;
    return c;
  });
  const { coords, cum } = index;
  let best = null, run = null;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i], b = coords[i + 1], d = cum[i + 1] - cum[i];
    if (Math.max(a[0], b[0]) < w || Math.min(a[0], b[0]) > e || Math.max(a[1], b[1]) < s || Math.min(a[1], b[1]) > n) { run = null; continue; }
    const k = Math.max(1, Math.ceil(d / 3));
    for (let q = 0; q < k; q++) {
      const p = lerp(a, b, (q + 0.5) / k), at = cum[i] + (d * (q + 0.5)) / k;
      if (!has(p)) { if (run && at - run.end > 6) run = null; continue; }
      run ||= { s: at, at: p, end: at, dir: null, segs: [] };
      run.end = at; run.length = run.total = at - run.s;
      if (!best || run.length > best.length) best = run;
    }
  }
  return best;
}

/**
 * Alle Konflikte, die auf der Route liegen.
 * "Anlieger frei" gilt nur für Straßen, an denen Start, Ziel oder Zwischenziel liegt (auch über mehrere
 * zusammenhängende Anliegerstraßen) oder ohne die der Punkt nicht erreichbar ist (needed). Reine Durchfahrt ist verboten.
 */
export function checkRoute(items, index, vehicle, endpoints = [], allowDestination = false, needed = new Set()) {
  const found = [];
  for (const it of items) {
    if (!conflicts(it.tags, vehicle).length) continue;
    const ov = it.poly ? inside(it.poly, index) : overlap(it.coords, index, it.tol);
    if (!ov || ov.length < (it.poly ? 15 : Math.min(it.tol ? 25 : 10, ov.total * 0.5))) continue;
    for (const c of conflicts(it.tags, vehicle, ov.dir)) {
      found.push({ ...c, soft: c.level === 'destination', item: it, s: ov.s, end: ov.end, at: ov.at, segs: ov.segs, name: it.tags.name || it.tags.ref || (c.kind === 'closure' ? 'Baustelle' : '') });
    }
  }
  const soft = found.filter((f) => f.soft), total = index.cum[index.cum.length - 1], served = new Set();
  endpoints.forEach((p, i) => {
    const s = i === 0 ? 0 : i === endpoints.length - 1 ? total : index.nearest(p)?.s ?? 0;
    let lo = s - 60, hi = s + 60, grown = true;
    while (grown) {
      grown = false;
      for (const f of soft) {
        if (served.has(f) || f.s > hi + 30 || f.end < lo - 30) continue;
        served.add(f); lo = Math.min(lo, f.s); hi = Math.max(hi, f.end); grown = true;
      }
    }
  });
  for (const f of soft) f.level = allowDestination || served.has(f) || needed.has(f.item.id) ? 'warn' : 'block';
  return found.sort((a, b) => a.s - b.s);
}

/** Dieselbe Beschränkung steht oft in beiden Quellen und auf mehreren Teilstücken: nur einmal anzeigen. */
export function dedupe(list) {
  return list.filter((f, i) => !list.slice(0, i).some((p) => p.sign === f.sign && ((f.name && p.name === f.name) || dist(p.at, f.at) < 80)));
}
/** Sperrpunkte für BRouter: je einer in der Mitte der längsten bzw. befahrenen Teilstücke. */
export function blockPoints(item, segs = [], max = 8) {
  if (item.coords.length === 1) return [item.coords[0]];
  const all = item.coords.slice(0, -1).map((a, i) => ({ i, d: dist(a, item.coords[i + 1]), used: segs.includes(i) }));
  all.sort((a, b) => b.used - a.used || b.d - a.d);
  return all.slice(0, max).map(({ i }) => lerp(item.coords[i], item.coords[i + 1], 0.5));
}
