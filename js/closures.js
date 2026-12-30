// Aktuelle Straßensperrungen aus zwei Quellen:
// 1. Offene Daten von Ländern und Städten, mehrmals täglich gesammelt (sammler/). Das geht für alle, ohne Anmeldung.
// 2. Auf Wunsch zusätzlich TomTom mit eigenem Schlüssel.
// Baustellen mit Sperrung aus OpenStreetMap lädt restrictions.js, das geht ohne Schlüssel.
import { QUELLEN, sieben } from '../sammler/quellen.js';

const URL_ = 'https://api.tomtom.com/traffic/services/5/incidentDetails';
const FIELDS = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,startTime,endTime,from,to,roadNumbers}}}';
const MAX_AREA = 9000; // km², erlaubt sind 10.000 je Abfrage
const FRESH = 4 * 60e3;

let cache = null;
const contains = (o, i) => o[0] <= i[0] && o[1] <= i[1] && o[2] >= i[2] && o[3] >= i[3];
const area = ([w, s, e, n]) => (e - w) * 111.3 * Math.cos(((s + n) / 2) * Math.PI / 180) * (n - s) * 111.3;
const split = (b) => {
  if (area(b) <= MAX_AREA) return [b];
  const [w, s, e, n] = b, x = (w + e) / 2;
  return [...split([w, s, x, n]), ...split([x, s, e, n])];
};

async function ask(bbox, key) {
  const q = new URLSearchParams({ key, bbox: bbox.map((v) => v.toFixed(5)).join(','), fields: FIELDS, language: 'de-DE', categoryFilter: '8', timeValidityFilter: 'present,future' });
  const res = await fetch(URL_ + '?' + q, { signal: AbortSignal.timeout(12000) });
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error('Schlüssel abgelehnt'), { state: 'badkey' });
  if (res.status === 429) throw Object.assign(new Error('Kontingent verbraucht'), { state: 'limit' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return (await res.json()).incidents || [];
}

const coord = (c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]);
export function toItem(f) {
  const p = f.properties || {}, line = f.geometry?.type === 'LineString' ? f.geometry.coordinates.filter(coord) : [];
  if (p.iconCategory !== 8 || line.length < 2) return null;
  const where = [(p.roadNumbers || []).join('/'), [p.from, p.to].filter(Boolean).join(' bis ')].filter(Boolean).join(', ');
  return {
    id: 'tomtom/' + (p.id || line[0].join()), coords: line.map((c) => [c[0], c[1]]), tol: 12, // Linien stammen aus einer anderen Karte
    tags: { source: 'tomtom', source_name: 'TomTom', closure: 'yes', name: 'Sperrung' + (where ? ' ' + where : ''), closure_from: p.startTime || '', closure_to: p.endTime || '' },
  };
}

const OPEN_URL = 'https://raw.githubusercontent.com/pikopanda/schlepperroute/daten/sperrungen.json';
let open = null;
/** Ein Eintrag der Sammeldatei als Prüfobjekte: je Linie eines, Flächen zusammen. */
export function openItems(e, sources) {
  const src = sources.get(e.q), tags = { source: 'open', source_name: src?.name || 'offene Daten', closure: e.art, name: e.name, closure_from: e.von, closure_to: e.bis, rest_width: e.breite, rest_height: e.hoehe, rest_weight: e.gewicht, at_times: e.zeitweise };
  const id = `open/${e.q}/${e.name}/${e.von}`;
  if (e.flaechen?.length) return [{ id, tags, poly: e.flaechen, coords: e.flaechen.reduce((a, b) => (b.length > a.length ? b : a)) }];
  return (e.linien || []).map((coords, i) => ({ id: `${id}/${i}/${coords[0]}`, tags, coords, tol: 12 }));
}
const within = (ring, [x, y]) => {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit;
  }
  return hit;
};
/** Liefert die Quelle Meldungen für diesen Ort? */
export const covers = (q, p) => (q.umriss ? within(q.umriss, p) : p[0] >= q.box[0] && p[0] <= q.box[2] && p[1] >= q.box[1] && p[1] <= q.box[3]);
const touches = (q, [w, s, e, n]) => {
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) if (covers(q, [w + ((e - w) * i) / 10, s + ((n - s) * j) / 10])) return true;
  return q.umriss.some((p) => p[0] >= w && p[0] <= e && p[1] >= s && p[1] <= n);
};
const direct = new Map();
/** Quellen, die nur der Browser erreicht. Gefragt wird nur nach dem Kartenausschnitt, auf 0,1 Grad vergröbert. */
async function loadDirect(q, bbox) {
  const old = direct.get(q.id);
  if (old && contains(old.bbox, bbox) && Date.now() - old.at < 10 * 60e3) return old;
  const info = { id: q.id, name: q.name, lizenz: q.lizenz, link: q.link, box: q.box, umriss: q.umriss };
  try {
    const [w, s, e, n] = bbox, wide = [Math.floor(w * 10) / 10, Math.floor(s * 10) / 10, Math.ceil(e * 10) / 10, Math.ceil(n * 10) / 10];
    const cut = `&bbox=${[wide[1], wide[0], wide[3], wide[2]].map((v) => v.toFixed(1)).join(',')},urn:ogc:def:crs:EPSG::4326`;
    const lists = await Promise.all(q.urls.map(async (u) => {
      const res = await fetch(u + cut, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return q.lies(await res.json());
    }));
    const sources = new Map([[q.id, info]]);
    const got = { bbox: wide, at: Date.now(), source: { ...info, stand: new Date().toISOString() }, items: sieben(lists.flat()).flatMap((x) => openItems({ ...x, q: q.id }, sources)) };
    direct.set(q.id, got);
    return got;
  } catch (err) { console.warn(q.name, err.message); return { source: { ...info, failed: true }, items: [] }; }
}
async function loadOpen(bbox) {
  const [all, ...own] = await Promise.all([loadCollected(bbox), ...QUELLEN.filter((q) => q.direkt && touches(q, bbox)).map((q) => loadDirect(q, bbox))]);
  const ok = all.state === 'ok' || own.some((o) => !o.source.failed);
  return { state: ok ? 'ok' : 'failed', sources: [...all.sources, ...own.map((o) => o.source)], items: [...all.items, ...own.flatMap((o) => o.items)] };
}
async function loadCollected(bbox) {
  try {
    if (!open || Date.now() - open.loaded > 10 * 60e3) {
      const res = await fetch(OPEN_URL, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json(), sources = new Map(j.quellen.map((q) => [q.id, q]));
      open = { loaded: Date.now(), quellen: j.quellen, items: j.sperrungen.flatMap((e) => openItems(e, sources)) };
    }
  } catch (e) { console.warn('Offene Sperrungen', e.message); if (!open) return { state: 'failed', items: [], sources: [] }; }
  const [w, s, e, n] = bbox, hit = (c) => c[0] >= w && c[0] <= e && c[1] >= s && c[1] <= n;
  return { state: 'ok', sources: open.quellen, items: open.items.filter((it) => it.coords.some(hit) || it.poly?.some((r) => r.some(hit))) };
}

/** Beide Quellen zusammen. Wirft nie: Ohne Sperrungen wird trotzdem geplant. */
export async function loadClosures(bbox, key) {
  const [o, t] = await Promise.all([loadOpen(bbox), loadTomTom(bbox, key)]);
  return { state: t.state, at: t.at, open: { state: o.state, sources: o.sources }, items: [...o.items, ...t.items] };
}

/** Liefert { state: 'ok' | 'nokey' | 'badkey' | 'limit' | 'failed', items, at }. Wirft nie: Ohne Sperrungen wird trotzdem geplant. */
async function loadTomTom(bbox, key) {
  if (!key) return { state: 'nokey', items: [] };
  if (cache && cache.key === key && contains(cache.bbox, bbox) && Date.now() - cache.at < FRESH) return cache;
  try {
    const lists = await Promise.all(split(bbox).map((b) => ask(b, key)));
    const items = [...new Map(lists.flat().map(toItem).filter(Boolean).map((it) => [it.id, it])).values()];
    cache = { state: 'ok', items, bbox, key, at: Date.now() };
    return cache;
  } catch (e) { console.warn('Sperrungen', e.message); return { state: e.state || 'failed', items: [] }; }
}
