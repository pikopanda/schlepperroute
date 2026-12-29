// Zeigt, in welchen Gemeinden an der Strecke es amtliche SEVAS-Meldungen gibt und wo nicht.
// Gemeindegrenzen: Geobasis NRW, Digitale Verwaltungsgrenzen (vereinfacht), Datenlizenz Deutschland - Zero - Version 2.0.
import { pointAt } from './geo.js';
import { inNRW, SEVAS_URL } from './sevas.js';

const GEMEINDEN = 'https://www.wfs.nrw.de/geobasis/wfs_nw_dvg?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=dvg:nw_dvg2_gem&SRSNAME=urn:ogc:def:crs:EPSG::4326'
  + '&OUTPUTFORMAT=' + encodeURIComponent('application/json; subtype=geojson');

const getJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
};

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
const inGeometry = (p, g) => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).some((poly) => poly.filter((ring) => inRing(p, ring)).length % 2 === 1);

async function hasEntries(name) {
  const safe = name.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const filter = `<Filter><PropertyIsEqualTo><PropertyName>gemeinde</PropertyName><Literal>${safe}</Literal></PropertyIsEqualTo></Filter>`;
  return (await getJson(`${SEVAS_URL}&COUNT=1&FILTER=${encodeURIComponent(filter)}`)).features.length > 0;
}

/** [{ name, length, reported }] in Fahrtreihenfolge; name null = außerhalb von NRW. */
export async function coverage(route) {
  const xs = route.coords.map((c) => c[0]), ys = route.coords.map((c) => c[1]);
  const box = [Math.min(...xs) - 0.005, Math.min(...ys) - 0.005, Math.max(...xs) + 0.005, Math.max(...ys) + 0.005];
  if (!inNRW(box)) return [];
  const { features } = await getJson(`${GEMEINDEN}&BBOX=${box[1].toFixed(4)},${box[0].toFixed(4)},${box[3].toFixed(4)},${box[2].toFixed(4)},urn:ogc:def:crs:EPSG::4326`);
  const towns = new Map(), step = 100;
  let last = null;
  for (let s = step / 2; s < route.length; s += step) {
    const p = pointAt(route.coords, route.cum, s);
    if (!last || !inGeometry(p, last.geometry)) last = features.find((f) => inGeometry(p, f.geometry)) || null;
    const name = last?.properties.GN ?? null;
    towns.set(name, (towns.get(name) || 0) + step);
  }
  return Promise.all([...towns].map(async ([name, length]) => ({ name, length, reported: name !== null && await hasEntries(name) })));
}
