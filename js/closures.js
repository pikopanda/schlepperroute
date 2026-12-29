// Aktuelle Straßensperrungen aus zwei Quellen:
// 1. Offene Daten von Ländern und Städten, stündlich gesammelt (sammler/). Das geht für alle, ohne Anmeldung.
// 2. Auf Wunsch zusätzlich TomTom mit eigenem Schlüssel.
// Baustellen mit Sperrung aus OpenStreetMap lädt restrictions.js, das geht ohne Schlüssel.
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
async function loadOpen(bbox) {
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
