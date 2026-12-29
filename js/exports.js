// GPX, KML und Google-Maps-Links.
import { LineIndex, pointAt } from './geo.js';

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const ll = (p) => p[1].toFixed(6) + ',' + p[0].toFixed(6);

export function toGPX(route, name) {
  const pt = (tag, p, extra = '') => `<${tag} lat="${p[1].toFixed(6)}" lon="${p[0].toFixed(6)}">${extra}</${tag}>`;
  // Nur der Track wird exportiert: Eine GPX-"Route" würden viele Navis neu berechnen und dabei verfälschen.
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Schlepperroute" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${esc(name)}</name></metadata>
${route.warnings.map((w) => pt('wpt', w.at, `<name>${esc(w.title)}</name><desc>${esc(w.text)}</desc>`)).join('\n')}
<trk><name>${esc(name)}</name><trkseg>
${route.coords.map((p) => pt('trkpt', p)).join('\n')}
</trkseg></trk>
</gpx>`;
}

export function toKML(route, name) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${esc(name)}</name>
<Style id="r"><LineStyle><color>ff2a7a1f</color><width>6</width></LineStyle></Style>
<Placemark><name>${esc(name)}</name><styleUrl>#r</styleUrl><LineString><tessellate>1</tessellate><coordinates>
${route.coords.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(' ')}
</coordinates></LineString></Placemark>
${route.warnings.map((w) => `<Placemark><name>${esc(w.title)}</name><description>${esc(w.text)}</description><Point><coordinates>${w.at[0].toFixed(6)},${w.at[1].toFixed(6)}</coordinates></Point></Placemark>`).join('\n')}
</Document></kml>`;
}

export function download(text, filename, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/** Ohne from startet Google am aktuellen Standort. */
function googleUrl(points, from) {
  const q = new URLSearchParams({ api: '1', ...(from ? { origin: ll(from) } : {}), destination: ll(points[points.length - 1]), travelmode: 'driving' });
  if (points.length > 1) q.set('waypoints', points.slice(0, -1).map(ll).join('|'));
  return 'https://www.google.com/maps/dir/?' + q;
}

/** Nächste Etappe ab Streckenmeter s: höchstens 9 Zwischenpunkte und ein Ziel. points = [{ p, s }] entlang der Route. */
export function nextStage(points, s, from) {
  const ahead = points.filter((v) => v.s > s + 150), rest = ahead.length ? ahead : points.slice(-1);
  const count = Math.ceil(rest.length / LEGS), part = rest.slice(0, Math.ceil(rest.length / count));
  return { url: googleUrl(part.map((v) => v.p), from), from: s, to: part[part.length - 1].s, left: count - 1 };
}
let lastCall = 0;
async function carRoute(points) {
  // Fairer Umgang mit dem öffentlichen Server: höchstens eine Anfrage pro Sekunde.
  const wait = lastCall + 1050 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const res = await fetch('https://routing.openstreetmap.de/routed-car/route/v1/driving/' +
    points.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';') + '?overview=full&geometries=geojson',
  { signal: AbortSignal.timeout(25000) });
  const json = await res.json();
  if (json.code !== 'Ok') throw new Error(json.message || json.code);
  return json.routes[0].geometry.coordinates;
}

/** Vergleicht zwei Linien: Übereinstimmung 0..1 und die abweichenden Stücke unserer Route. */
export function compare(route, other) {
  const oi = new LineIndex(other), total = route.length;
  const cover = (from, idx, len) => {
    const step = 40, runs = [];
    let ok = 0, n = 0, start = null;
    for (let s = step / 2; s < len; s += step) {
      const hit = idx.nearest(pointAt(from.coords, from.cum, s));
      const good = hit && hit.d < 25;
      n++;
      if (good) { ok++; if (start !== null) { runs.push([start, s]); start = null; } } else if (start === null) start = s;
    }
    if (start !== null) runs.push([start, len]);
    return { share: n ? ok / n : 1, runs };
  };
  const a = cover(route, oi, total);
  const b = cover(oi, route.index, oi.cum[oi.cum.length - 1]); // Umwege der anderen Route zählen ebenfalls
  return { match: Math.min(a.share, b.share), runs: a.runs, index: oi };
}

/** Passende Stelle für einen Zwischenpunkt nahe s: nicht an Abzweigungen und nicht auf getrennten Fahrbahnen, sonst rastet Google falsch ein. */
function goodSpot(route, s, lo, hi) {
  const range = (hi - lo) * 0.3;
  let best = s, score = Infinity;
  for (let x = Math.max(lo + 20, s - range); x <= Math.min(hi - 20, s + range); x += 25) {
    const sec = route.sections.find((c) => route.cum[c.to] >= x), t = sec?.tags || {};
    const turn = Math.min(...route.hints.map((h) => Math.abs(h.s - x)), 1e9);
    const bad = Math.abs(x - s) + (turn < 100 ? 3000 : 0) + (t.oneway === 'yes' || t.junction ? 6000 : 0) + (/_link/.test(t.highway) ? 6000 : 0);
    if (bad < score) { score = bad; best = x; }
  }
  return { p: pointAt(route.coords, route.cum, best), s: best };
}

/** Teilt immer die größte Lücke, bis enough(Punkte, größte Lücke) zufrieden ist. */
function fill(route, points, enough) {
  const list = [...points].sort((a, b) => a.s - b.s);
  for (let guard = 0; guard < 300; guard++) {
    let k = 0;
    for (let i = 1; i < list.length - 1; i++) if (list[i + 1].s - list[i].s > list[k + 1].s - list[k].s) k = i;
    const a = list[k].s, b = list[k + 1].s;
    if (enough(list.length - 2, b - a) || b - a < 200) break;
    list.splice(k + 1, 0, goodSpot(route, (a + b) / 2, a, b));
  }
  return list;
}

const LEGS = 10; // 9 Zwischenpunkte je Link sind möglich
/**
 * Google-Link für die ganze Strecke und dichte Punkte für die Fahrt in Etappen. Google rechnet zwischen den Punkten immer selbst und lässt sich
 * ohne kostenpflichtigen Schlüssel nicht abfragen. Je dichter die Punkte, desto weniger Spielraum bleibt.
 * Ein freies Auto-Routing (OSRM) zeigt nur, wo ein Auto-Navi gern abkürzt: Dort werden zuerst Punkte gesetzt.
 */
export async function planGoogle(route, onProgress = () => {}, spacing = 2500) {
  const total = route.length;
  const ends = [{ p: route.points[0], s: 0 }, { p: route.points[route.points.length - 1], s: total }];
  const stops = route.points.slice(1, -1).map((p) => ({ p, s: route.index.nearest(p)?.s ?? 0 }));
  let vias = [...stops], line = null;
  const sorted = (list) => [ends[0], ...[...list].sort((a, b) => a.s - b.s), ends[1]];
  try {
    for (let round = 0; round < 3; round++) {
      onProgress(`Setze Zwischenpunkte … (${round + 1}/3)`);
      const car = compare(route, await carRoute(sorted(vias).map((v) => v.p)));
      line = car.index.coords;
      const add = car.runs.filter(([a, b]) => b - a >= 80).sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))
        .slice(0, Math.max(0, 7 - vias.length)).map(([a, b]) => goodSpot(route, (a + b) / 2, a, b));
      if (!add.length) break;
      vias.push(...add);
    }
  } catch (e) { console.warn('Vergleichsroute', e); } // ohne Vergleich gleichmäßig verteilen
  const whole = fill(route, sorted(vias), (n) => n >= LEGS - 1);
  const dense = fill(route, sorted(vias), (n, gap) => gap <= spacing);
  return { url: googleUrl(whole.slice(1).map((v) => v.p), whole[0].p), waypoints: whole.length - 2, points: dense, line };
}
