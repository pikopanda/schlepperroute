// SEVAS: amtliche Verbote und Beschränkungen der Kommunen in Nordrhein-Westfalen.
// Herausgeber NRW.Mobidrom GmbH, Datenlizenz Deutschland - Zero - Version 2.0.
// Felder: https://sevas.nrw.de/hilfe/export/daten-format/restriktionen
export const SEVAS_URL = 'https://sevas.nrw.de/osm/sevas?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=restriktionen_segmente'
  + '&OUTPUTFORMAT=' + encodeURIComponent('application/json; subtype=geojson; charset=utf-8');
const NRW = [5.86, 50.32, 9.47, 52.54];

export const inNRW = ([w, s, e, n]) => w < NRW[2] && e > NRW[0] && s < NRW[3] && n > NRW[1];

const LIMITS = { 262: 'maxweight', 263: 'maxaxleload', 264: 'maxwidth', 265: 'maxheight', 266: 'maxlength' };
const DAY = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** Amtlichen Eintrag in OSM-Schreibweise übersetzen, damit beide Quellen dieselben Regeln durchlaufen. null: betrifft Schlepper nicht. */
export function toTags(p) {
  const on = (k) => p['vz_' + k] === 'true';
  // Nur Busse, Lkw mit Anhänger oder Sattelzüge gemeint
  if (on('1010_57') || on('1010_60') || on('1048_14') || on('1048_15')) return null;
  // Landwirtschaft bzw. Fahrzeuge über 3,5 t und Zugmaschinen frei
  if (on('1026_36') || on('1026_38') || on('1024_12')) return null;

  let key, value = 'no';
  const mass = p.vz_1053_33 && p.vz_1053_33 !== 'false' ? p.vz_1053_33 : on('1053_37') ? '12' : null;
  if (LIMITS[p.typ]) { key = LIMITS[p.typ]; value = p.wert; } else if (p.typ === '253') key = 'hgv';
  else if (p.typ === '250' || p.typ === '244.1' || p.typ === '251' || p.typ === '260') key = on('1010_51') ? 'hgv' : { 250: 'vehicle', '244.1': 'vehicle', 251: 'motorcar', 260: 'motor_vehicle' }[p.typ];
  else return null; // z. B. 261 Gefahrgut
  if (!value) return null;
  const tags = { source: 'sevas', name: p.name || '' };
  if (p.typ === '244.1') tags.sign = '244.1';
  if (p.typ === '253' && on('1053_36')) return { ...tags, through: 'yes' };
  const numeric = !!LIMITS[p.typ] || !!mass;
  if (mass && !LIMITS[p.typ]) { key = 'maxweightrating:hgv'; value = mass; }
  key += { 1: ':forward', 2: ':backward' }[p.fahrtri] || '';

  const times = [[p.zeit1_von, p.zeit1_bis], [p.zeit2_von, p.zeit2_bis]].filter(([a, b]) => a && b).map((t) => t.join('-')).join(',');
  const days = /1/.test(p.tage_einzl || '') ? DAY.filter((_, i) => p.tage_einzl[i] === '1').join(',') : { 2: 'Mo-Sa', 3: 'Su' }[p.tage_grppe] || '';
  const when = [days, times].filter(Boolean).join(' ');
  const destination = on('1020_30') || on('1020_12') || on('1026_35');
  if (destination && !numeric) value = 'destination';
  const cond = [when && `${value} @ (${when})`, destination && numeric && 'none @ (destination)'].filter(Boolean).join('; ');
  if (!when) tags[key] = value;
  if (cond) tags[key + ':conditional'] = cond;
  return tags;
}

/** Liefert { state: 'ok' | 'outside' | 'failed', items }. */
export async function loadSevas(bbox) {
  if (!inNRW(bbox)) return { state: 'outside', items: [] };
  const [w, s, e, n] = bbox.map((v) => v.toFixed(5));
  const ctl = new AbortController(), signal = ctl.signal;
  const ask = async () => {
    const res = await fetch(`${SEVAS_URL}&BBOX=${s},${w},${n},${e},urn:ogc:def:crs:EPSG::4326`, { signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return (await res.json()).features;
  };
  const later = async (ms) => { await new Promise((r) => setTimeout(r, ms)); signal.throwIfAborted(); return ask(); };
  const limit = setTimeout(() => ctl.abort(), 25000);
  try {
    // Hängt die erste Anfrage, läuft nach 6 s eine zweite daneben. Die erste gute Antwort zählt.
    const features = await Promise.any([ask(), later(6000)]);
    const items = [];
    for (const f of features) {
      const tags = toTags(f.properties);
      if (!tags || !f.geometry) continue;
      const lines = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
      lines.forEach((coords, i) => items.push({ id: `sevas/${f.properties.segment_id}/${i}`, tags, coords }));
    }
    return { state: features.length ? 'ok' : 'outside', items };
  } catch (err) { console.warn('SEVAS', err); return { state: 'failed', items: [] }; } finally { clearTimeout(limit); ctl.abort(); }
}
