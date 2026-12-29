// Offene Quellen für Straßensperrungen, alle ohne Anmeldung und mit freier Lizenz.
// Übernommen werden nur Straße, Art, Zeitraum und Lage. Ansprechpartner und Telefonnummern bleiben draußen.
const SH = 'https://dienste.gdi-sh.de/WFS_SH_Baustelleninformationen?Service=WFS&Version=2.0.0&Request=GetFeature&outputFormat=GEOJSON&srsName=EPSG:4326&typeNames=Baustelleninformationen:';
const DO = 'https://open-data.dortmund.de/api/explore/v2.1/catalog/datasets/fb66-baustellen-';

/** "2026-11-30", "2026-11-30 05:00:00", "30.11.2026 05:00 Uhr" -> ISO ohne Zeitzone. Ein Enddatum ohne Uhrzeit gilt bis Tagesende. */
export function datum(raw, ende = false) {
  const s = String(raw ?? '').trim();
  let m = s.match(/^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d))?/);
  if (!m) { const d = s.match(/^(\d\d)\.(\d\d)\.(\d{4})(?:\s+(\d\d):(\d\d))?/); if (d) m = [0, d[3], d[2], d[1], d[4], d[5]]; }
  if (!m) return '';
  const zeit = m[4] && !(ende && m[4] === '00' && m[5] === '00') ? `${m[4]}:${m[5]}` : ende ? '23:59' : '00:00';
  return `${m[1]}-${m[2]}-${m[3]}T${zeit}`;
}

/** 'yes' = Straße voll gesperrt, 'part' = eingeschränkt, null = für Fahrzeuge unwichtig oder unklar. */
export function art(text) {
  const s = String(text || '').toLowerCase().replace(/(vollsperrung|teilsperrung|sperrung)\s+(des\s+)?(gehweg|fu(ß|ss)weg|radweg)\S*/g, '');
  if (/halb(seitige|s\.)|teilsperrung|einengung|richtungsfahrbahn|fahrtrichtung|einbahn|wanderbaustelle|verkehrsbeschränkung|verkehrsraumeinschränkung|lkw/.test(s)) return 'part';
  return /vollsperrung|\bvsp\b/.test(s) ? 'yes' : null;
}

/** ETRS89 / UTM (EPSG:258xx) nach Länge/Breite. */
export function utm(x, y, zone) {
  const a = 6378137, f = 1 / 298.257222101, k = 0.9996, e2 = f * (2 - f), ep = e2 / (1 - e2), e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const mu = y / k / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256));
  const p = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) + ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu);
  const s = Math.sin(p), c = Math.cos(p), t = Math.tan(p) ** 2, C = ep * c * c, n = a / Math.sqrt(1 - e2 * s * s), r = (a * (1 - e2)) / (1 - e2 * s * s) ** 1.5, d = (x - 500000) / (n * k);
  const lat = p - ((n * Math.tan(p)) / r) * (d ** 2 / 2 - ((5 + 3 * t + 10 * C - 4 * C * C - 9 * ep) * d ** 4) / 24 + ((61 + 90 * t + 298 * C + 45 * t * t) * d ** 6) / 720);
  const lon = (d - ((1 + 2 * t + C) * d ** 3) / 6 + ((5 - 2 * C + 28 * t - 3 * C * C + 8 * ep + 24 * t * t) * d ** 5) / 120) / c;
  return [(lon * 180) / Math.PI + zone * 6 - 183, (lat * 180) / Math.PI];
}

const zahl = (v) => (+v > 0 ? +v : undefined);
const kurz = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 90);
/** Geometrie als Linien oder Flächen (nur Außenringe), auf etwa 1 m gerundet. */
export function form(g, um = (c) => c) {
  if (!g) return {};
  const runde = (l) => l.map((c) => um(c)).map((c) => [+c[0].toFixed(5), +c[1].toFixed(5)]).filter((c, i, all) => !i || c[0] !== all[i - 1][0] || c[1] !== all[i - 1][1]);
  const linien = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : null;
  if (linien) return { linien: linien.map(runde).filter((l) => l.length > 1) };
  const ringe = g.type === 'Polygon' ? [g.coordinates[0]] : g.type === 'MultiPolygon' ? g.coordinates.map((p) => p[0]) : null;
  return ringe ? { flaechen: ringe.map(runde).filter((l) => l.length > 3) } : {}; // einzelne Punkte sagen nicht, welche Straße gemeint ist
}

/** Sperrzeiten wie "30.11.26-16.01.27: Mo,Di: 8:00-16:00" oder "8.1. 21:00-0:00; 9.1. 0:00-5:00" -> erster und letzter Tag. */
export function zeitweise(text, stand) {
  const basis = Date.parse(String(stand || '').replace(' ', 'T')) || Date.now(), jahr = new Date(basis).getFullYear(), tage = [];
  for (const m of String(text || '').matchAll(/(\d{1,2})\.(\d{1,2})\.(\d\d(?!:|\d))?/g)) {
    const iso = (j) => `${j}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    // Ohne Jahr ist der nächste solche Tag nach der letzten Änderung gemeint.
    tage.push(m[3] ? iso('20' + m[3]) : iso(Date.parse(iso(jahr)) < basis - 30 * 864e5 ? jahr + 1 : jahr));
  }
  tage.sort();
  return tage.length ? { von: tage[0] + 'T00:00', bis: tage[tage.length - 1] + 'T23:59' } : null;
}

const nord = (von) => (f) => {  const p = f.properties, [a, b] = String(p['Dauer_der_Bauphase'] || '').split(' bis '), e = p['Verkehrseinschränkung'];
  const voll = e === 'Vollsperrung' || (von === 'ni' && e === 'Sperrung');
  const teil = datum(b, true) ? null : zeitweise(p['Dauer_der_Bauphase'], p['Letztes_Aktualisierungsdatum']);
  if (teil && voll) return { art: 'part', zeitweise: true, name: kurz(p['Straßenname']), ...teil, ...form(f.geometry) };
  return {
    art: voll ? 'yes' : 'part', name: kurz(p['Straßenname']), von: datum(a), bis: datum(b, true), ...teil, ...form(f.geometry),
    ...(voll ? {} : { breite: zahl(p['Verbleibende_Restbreite_in_m']), hoehe: zahl(p['Höhenbeschränkung_in_m']), gewicht: zahl(p['Gewichtsbeschränkung_in_t']) }),
  };
};
const dortmund = (f) => {
  const [name, ...rest] = String(f.art_der_baumassnahme || '').split(/\s*\/\/+\s*/);
  return { art: art(rest.join(' ') || name), name: kurz(name), von: datum(f.von), bis: datum(f.bis, true), ...form(f.geo_shape?.geometry) };
};

// box: grobes Gebiet [West, Süd, Ost, Nord], damit die App sagen kann, ob es für die Strecke überhaupt Meldungen gibt. umriss: genauer, als grobes Vieleck.
// direkt: Der Server nimmt aus dem GitHub-Netz keine Verbindungen an, erlaubt aber den Abruf im Browser. Die App fragt ihn selbst.
export const QUELLEN = [
  { id: 'do', name: 'Stadt Dortmund', lizenz: 'dl-de/zero-2-0', link: 'https://open-data.dortmund.de', box: [7.302, 51.415, 7.638, 51.6], urls: [DO + 'tagesaktuell-flachen/exports/json', DO + 'geplant-flachen/exports/json'], lies: (j) => j.map(dortmund) },
  { id: 'her', name: 'Stadt Herne', lizenz: 'dl-de/zero-2-0', link: 'https://geodaten.herne.de', box: [7.12, 51.505, 7.29, 51.586], urls: ['https://geodaten.herne.de/geoserver/verkehr/baustellen?SERVICE=WFS&REQUEST=GetFeature&TYPENAME=baustelle&OUTPUTFORMAT=application/json&SRSNAME=EPSG:4326'],
    lies: (j) => j.features.map((f) => ({ art: art(f.properties.einschr), name: kurz(f.properties.strasse), von: datum(f.properties.beginn), bis: datum(f.properties.ende, true), ...form(f.geometry) })) },
  { id: 'ms', name: 'Stadt Münster', lizenz: 'dl-de/by-2-0', link: 'https://opendata.stadt-muenster.de/dataset/baustellen', box: [7.473, 51.84, 7.775, 52.06], urls: ['https://geo.stadt-muenster.de/mapserv/odbaustellen_serv?SERVICE=WFS&VERSION=1.1.0&REQUEST=GetFeature&TYPENAME=baustellen&OUTPUTFORMAT=geojson&SRSNAME=EPSG:4326'],
    lies: (j) => j.features.map((f) => ({ art: art(f.properties.typ_bez), name: kurz(f.properties.bezeichnung), von: datum(f.properties.beginntam), bis: datum(f.properties.endetam, true), ...form(f.geometry) })) },
  { id: 'sn', name: 'Freistaat Sachsen', lizenz: 'dl-de/by-2-0', link: 'https://www.list.sachsen.de', box: [11.87, 50.17, 15.05, 51.69], zip: '*Sperrungen*.geojson', urls: ['http://www.list.smwa.sachsen.de/gdi/download/baustelleninfo/Baustelleninfo_Sachsen_geojson.zip'],
    lies: (j) => j.features.map((f) => ({ art: art(f.properties.Sperrung_Art_Klartext), name: kurz(`${f.properties.Strasse || ''}, ${f.properties.Ort || ''}`), von: datum(f.properties.Sperrung_von), bis: datum(f.properties.Sperrung_bis, true), ...form(f.geometry, ([x, y]) => utm(x, y, 33)) })) },
  { id: 'sh', name: 'Schleswig-Holstein', lizenz: 'CC BY 4.0', link: 'https://dienste.gdi-sh.de', box: [8.2, 53.35, 11.35, 55.06], direkt: true, urls: [SH + 'Baustellen_SH'],
    umriss: [[8.2, 55.1], [8.2, 54], [8.9, 53.93], [9.4, 53.83], [9.7, 53.56], [10.2, 53.4], [10.65, 53.35], [11, 53.7], [11.4, 54.6], [10, 55]],
 lies: (j) => j.features.map(nord('sh')) },
  { id: 'ni', name: 'Niedersachsen (über Schleswig-Holstein)', lizenz: 'CC BY 4.0', link: 'https://dienste.gdi-sh.de', box: [6.65, 51.29, 11.6, 53.9], direkt: true, urls: [SH + 'Baustellen_Niedersachsen'],
    umriss: [[6.6, 53.8], [7.05, 52.65], [6.7, 52.55], [7.05, 52.25], [7.6, 52.47], [7.95, 52.25], [8.2, 52.08], [8.42, 52.22], [8.3, 52.45], [8.7, 52.55], [9.1, 52.48], [9.02, 52.18], [9.3, 51.97], [9.45, 51.75], [9.6, 51.33], [10.7, 51.55], [10.6, 52], [11.1, 52.2], [11, 52.9], [11.6, 53.05], [10.6, 53.38], [9.8, 53.5], [8.9, 53.93]],
 lies: (j) => j.features.map(nord('ni')) },
];

/** Nur was gerade gilt oder in den nächsten 60 Tagen beginnt, eine Lage hat und Fahrzeuge betrifft. */
export function sieben(liste, jetzt = Date.now()) {
  return liste.filter((e) => e.art && (e.linien?.length || e.flaechen?.length) && Date.parse(e.bis) >= jetzt && !(Date.parse(e.von) > jetzt + 60 * 864e5));
}
