// GPX, KML und Google-Maps-Links.
import { LineIndex, pointAt } from './geo.js';
import { checkRoute } from './restrictions.js';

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

function googleUrl(points) {
  const q = new URLSearchParams({ api: '1', origin: ll(points[0]), destination: ll(points[points.length - 1]), travelmode: 'driving' });
  if (points.length > 2) q.set('waypoints', points.slice(1, -1).map(ll).join('|'));
  return 'https://www.google.com/maps/dir/?' + q;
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

/**
 * Setzt die maximal 9 Zwischenpunkte eines Google-Links dort, wo ein normales Auto-Navi abweichen würde.
 * Google selbst lässt sich ohne kostenpflichtigen Schlüssel nicht abfragen, deshalb dient ein freies
 * Auto-Routing (OSRM) als Näherung. Das Ergebnis ist eine Schätzung.
 */
export async function planGoogle(route, onProgress = () => {}, maxWaypoints = 9) {
  const total = route.length;
  const stops = route.points.slice(1, -1).map((p) => ({ p, s: route.index.nearest(p)?.s ?? 0, fixed: true }));
  const start = { p: route.points[0], s: -1 }, end = { p: route.points[route.points.length - 1], s: total + 1 };
  const evaluate = async (vias) => {
    const pts = [start, ...[...vias].sort((a, b) => a.s - b.s), end].map((v) => v.p);
    return { vias, pts, ...compare(route, await carRoute(pts)) };
  };
  let best = await evaluate(stops);
  for (let round = 0; round < 5 && best.match < 0.985; round++) {
    onProgress(`Setze Zwischenpunkte … (${round + 1}/5)`);
    const free = maxWaypoints - best.vias.length;
    if (free <= 0) break;
    const add = best.runs.filter((r) => r[1] - r[0] >= 80).sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, free)
      .map(([a, b]) => { const s = a + (b - a) * [0.5, 0.3, 0.7, 0.2, 0.8][round]; return { p: pointAt(route.coords, route.cum, s), s }; });
    if (!add.length) break;
    let next = await evaluate([...best.vias, ...add]);
    if (next.match <= best.match && add.length > 1) next = await evaluate([...best.vias, add[0]]);
    if (next.match > best.match) best = next;
  }
  const conflicts = route.restrictions
    ? checkRoute(route.restrictions, best.index, route.vehicle, route.points, route.options.allowDestination).filter((v) => v.level === 'block')
    : null;
  return { url: googleUrl(best.pts), match: best.match, waypoints: best.pts.length - 2, line: best.index.coords, conflicts };
}
