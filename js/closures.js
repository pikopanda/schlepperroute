// Aktuelle Straßensperrungen von TomTom. Der Nutzer trägt dafür seinen eigenen kostenlosen Schlüssel ein.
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
    tags: { source: 'tomtom', closure: 'yes', name: 'Sperrung' + (where ? ' ' + where : ''), closure_from: p.startTime || '', closure_to: p.endTime || '' },
  };
}

/** Liefert { state: 'ok' | 'nokey' | 'badkey' | 'limit' | 'failed', items, at }. Wirft nie: Ohne Sperrungen wird trotzdem geplant. */
export async function loadClosures(bbox, key) {
  if (!key) return { state: 'nokey', items: [] };
  if (cache && cache.key === key && contains(cache.bbox, bbox) && Date.now() - cache.at < FRESH) return cache;
  try {
    const lists = await Promise.all(split(bbox).map((b) => ask(b, key)));
    const items = [...new Map(lists.flat().map(toItem).filter(Boolean).map((it) => [it.id, it])).values()];
    cache = { state: 'ok', items, bbox, key, at: Date.now() };
    return cache;
  } catch (e) { console.warn('Sperrungen', e.message); return { state: e.state || 'failed', items: [] }; }
}