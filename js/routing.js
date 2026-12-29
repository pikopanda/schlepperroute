// Routenberechnung: BRouter rechnet, restrictions.js prüft, bei Verstoß wird die Stelle gesperrt und neu gerechnet.
import { buildProfile } from './profile.js';
import { LineIndex, dist } from './geo.js';
import { loadRestrictions, checkRoute, blockPoints, conflicts, dedupe } from './restrictions.js';

const BROUTER = 'https://brouter.de/brouter';
const MAX_ROUNDS = 25;
const MAX_NOGOS = 220; // darüber wird die Anfrage-URL zu lang
const MAX_SPAN = 150000;

const profileIds = new Map();
const splitForestry = false; // auf true setzen, sobald brouter.de lookups.dat 11.3 oder neuer nutzt

async function uploadProfile(options) {
  const text = buildProfile(options);
  if (profileIds.has(text)) return profileIds.get(text);
  const post = async (body) => (await fetch(BROUTER + '/profile', { method: 'POST', body, signal: AbortSignal.timeout(30000) })).json();
  // Je nach Serverstand ist "forestry" ein eigener Wert oder steckt schon in "agricultural".
  // Neue Server trennen die Werte, der aktuelle nicht. Die Variante für den aktuellen Serverstand zuerst versuchen.
  const merged = text.replaceAll('|forestry', '');
  const order = splitForestry ? [text, merged] : [merged, text];
  let json = await post(order[0]);
  if (/unknown lookup value/.test(json.error || '')) json = await post(order[1]);
  if (json.error || !json.profileid) throw new Error('Routing-Profil abgelehnt: ' + (json.error || 'unbekannter Fehler'));
  profileIds.set(text, json.profileid);
  return json.profileid;
}

class NoRouteError extends Error {}

async function requestRoute(points, profile, nogos) {
  const q = new URLSearchParams({
    lonlats: points.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join('|'),
    profile, alternativeidx: '0', format: 'geojson', timode: '2',
  });
  if (nogos.length) q.set('nogos', nogos.map(({ p, r = 3 }) => p[0].toFixed(6) + ',' + p[1].toFixed(6) + ',' + r).join('|'));
  let text = '', busy = true;
  // Der öffentliche Server bricht unter Last Anfragen ab: kurz warten und wiederholen.
  for (let attempt = 0; busy && attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    const res = await fetch(BROUTER + '?' + q, { signal: AbortSignal.timeout(60000) });
    text = await res.text();
    busy = /watchdog|timeout|too many/i.test(text.slice(0, 300)) || [429, 502, 503, 504].includes(res.status);
  }
  if (busy) throw new Error('Der Routing-Server ist gerade überlastet. Bitte in einer Minute erneut versuchen.');
  if (!text.trimStart().startsWith('{')) {
    if (/island|no track|not mapped|not found|no route/i.test(text)) throw new NoRouteError(text.trim());
    throw new Error('Routing-Server: ' + (text.trim().slice(0, 160) || 'keine Antwort'));
  }
  return JSON.parse(text).features[0];
}

const parseTags = (s) => Object.fromEntries((s || '').split(' ').filter(Boolean).map((kv) => {
  const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)];
}));

export function category(t) {
  const h = (t.highway || '').replace('_link', '');
  if (h === 'track' || h === 'path' || h === 'bridleway' || h === 'cycleway' || h === 'footway') return 'feld';
  if (h === 'trunk' || h === 'primary') return 'bund';
  if (h === 'secondary' || h === 'tertiary') return 'land';
  return 'neben';
}

function speed(t, vmax) {
  let v = vmax;
  if (category(t) === 'feld') v = { grade1: 25, grade2: 20, grade3: 14, grade4: 8, grade5: 6 }[t.tracktype] || 14;
  else if (/residential/.test(t.highway)) v = 28;
  else if (/living_street|service/.test(t.highway)) v = 12;
  else v = vmax * 0.88;
  const signed = parseInt(t.maxspeed, 10);
  return Math.max(4, Math.min(v, vmax, signed || 999));
}

/** BRouter-Antwort in ein handliches Routenobjekt umwandeln. */
export function toRoute(feature, vmax) {
  const coords = feature.geometry.coordinates.map((c) => [c[0], c[1]]);
  const index = new LineIndex(coords);
  const { cum } = index;
  const rows = feature.properties.messages || [];
  const head = rows[0] || [];
  const col = (n) => head.indexOf(n);
  const sections = [];
  const nodes = [];
  let i = 0, time = 0;
  for (const row of rows.slice(1)) {
    const end = [row[col('Longitude')] / 1e6, row[col('Latitude')] / 1e6];
    let j = i;
    while (j < coords.length - 1 && dist(coords[j], end) > 0.5) j++;
    if (dist(coords[j], end) > 0.5) continue; // Zeile nicht zuordenbar: Reststück deckt der letzte Abschnitt ab
    const tags = parseTags(row[col('WayTags')]);
    if (j > i) sections.push({ from: i, to: j, tags, cat: category(tags) });
    const nt = parseTags(row[col('NodeTags')]);
    if (Object.keys(nt).length) nodes.push({ at: coords[j], s: cum[j], tags: nt });
    i = j;
  }
  if (i < coords.length - 1 && sections.length) sections[sections.length - 1].to = coords.length - 1;
  const stats = { feld: 0, neben: 0, land: 0, bund: 0 };
  for (const s of sections) {
    s.length = cum[s.to] - cum[s.from];
    stats[s.cat] += s.length;
    s.speed = speed(s.tags, vmax);
    time += s.length / (s.speed / 3.6);
  }
  const hints = (feature.properties.voicehints || []).map(([idx, cmd, exit, , angle]) => ({ s: cum[idx], at: coords[idx], cmd, exit, angle }));
  return { coords, cum, index, sections, nodes, stats, hints, length: cum[cum.length - 1], time };
}

/** Hinweise, die nicht sperren, die der Fahrer aber kennen muss. */
export function advisories(route, restrictions, vehicle, maxGrade) {
  const out = [];
  const bridges = (restrictions || []).filter((r) => r.tags.bridge && (r.tags.maxweight || r.tags.maxweightrating));
  const add = (s, title, text) => {
    const prev = out.findLast((o) => o.title === title);
    if (prev && s.start - prev.end < 60) { prev.end = s.end; return; } // zusammenhängende Teilstücke bündeln
    out.push({ level: 'warn', s: s.start, end: s.end, at: route.coords[s.from], title, text });
  };
  for (const sec of route.sections) {
    const t = sec.tags, s = { start: route.cum[sec.from], end: route.cum[sec.to], from: sec.from };
    if (t.bridge && t.bridge !== 'no' && ['feld', 'neben'].concat(/tertiary/.test(t.highway) ? 'land' : []).includes(sec.cat)) {
      const known = bridges.some((b) => b.coords.some((c) => route.coords.slice(sec.from, sec.to + 1).some((p) => dist(p, c) < 3)));
      if (!known) add(s, 'Brücke ohne Traglastangabe', 'In OpenStreetMap ist keine Traglast eingetragen. Beschilderung vor Ort prüfen.');
    }
    const grade = +(t.tracktype || '').slice(5);
    if (grade > maxGrade) add(s, `Weg schlechter als gewünscht (Grad ${grade})`, 'Anders ist das Ziel nicht erreichbar.');
    if (/^(horrible|very_horrible|impassable)$/.test(t.smoothness || '')) add(s, 'Sehr schlechte Fahrbahn', 'Laut Karte kaum befahrbar.');
    if ([t.agricultural, t.motor_vehicle, t.vehicle, t.access].includes('private')) add(s, 'Privatweg', 'Nur mit Erlaubnis des Eigentümers.');
  }
  for (const n of route.nodes) {
    if (/gate/.test(n.tags.barrier || '')) out.push({ level: 'warn', s: n.s, end: n.s, at: n.at, title: 'Tor oder Schranke', text: 'Kann verschlossen sein.' });
    if (n.tags.railway === 'level_crossing' && vehicle.length > 12) out.push({ level: 'warn', s: n.s, end: n.s, at: n.at, title: 'Bahnübergang', text: 'Räumzeit mit langem Gespann beachten.' });
  }
  out.sort((a, b) => a.s - b.s);
  // Mehrgleisige Übergänge und Doppeltore nur einmal melden.
  return out.filter((o, i) => !out.slice(0, i).some((p) => p.title === o.title && Math.abs(o.s - p.s) < 60));
}

function bboxOf(points, padMin = 0.03) {
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  let [w, e, s, n] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const px = Math.max(padMin * 1.5, (e - w) * 0.2), py = Math.max(padMin, (n - s) * 0.2);
  return [w - px, s - py, e + px, n + py];
}

/**
 * Plant eine Route. Ergebnis: route.status
 *  'ok'        geprüft, kein bekannter Konflikt
 *  'blocked'   keine zulässige Route gefunden, Konflikte in route.violations
 *  'unchecked' Beschränkungen konnten nicht geladen werden
 */
export async function planRoute({ points, vehicle, options, onProgress = () => {} }) {
  let span = 0;
  for (let i = 1; i < points.length; i++) span += dist(points[i - 1], points[i]);
  if (span > MAX_SPAN) throw new Error('Die Strecke ist zu lang. Möglich sind bis zu 150 km Luftlinie.');
  if (points.some((p, i) => i && dist(p, points[i - 1]) < 15)) throw new Error('Zwei aufeinanderfolgende Punkte liegen an derselben Stelle.');

  // Zeitlich begrenzte Verbote werden für die geplante Fahrzeit geprüft, großzügig geschätzt.
  const from = Math.max(Date.now(), options.departure ? new Date(options.departure).getTime() : 0);
  vehicle = { ...vehicle, time: [from, from + (span * 1.6 / (vehicle.vmax / 3.6 * 0.7)) * 1000] };

  onProgress('Lade Verbote und Beschränkungen …');
  const profileP = uploadProfile(options);
  profileP.catch(() => {});
  let bbox = bboxOf(points), items = null, loadError = null;
  try { items = await loadRestrictions(bbox); } catch (e) { loadError = e; }
  const profile = await profileP;

  let nogos = (options.blocks || []).slice(0, 60).map((p) => ({ id: 'user', p, r: 12 })); // eigene Sperren des Nutzers
  const needed = new Set(); // Anliegerstraßen, ohne die ein Punkt nicht erreichbar ist
  const avoided = new Map(), forced = new Set(); // forced: Weg direkt an Start/Ziel, nicht vermeidbar
  const block = (it, segs, max) => nogos.push(...blockPoints(it, segs, max).map((p) => ({ id: it.id, p })));
  let route = null, violations = [], exhausted = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    onProgress(round ? `Weiche Beschränkungen aus … (Versuch ${round + 1})` : 'Berechne Route …');
    let feature;
    try {
      feature = await requestRoute(points, profile, nogos);
    } catch (e) {
      if (e instanceof NoRouteError && route) {
        const soft = new Set([...avoided].filter(([id, v]) => v?.soft && !needed.has(id)).map(([id]) => id));
        if (soft.size) {
          soft.forEach((id) => needed.add(id));
          nogos = nogos.filter((n) => !soft.has(n.id));
          continue;
        }
        // Oft liegt der Start selbst an einem gesperrten Weg: schrittweise nur die Sperren nahe Start und Ziel
        // wieder zulassen und den Rest weiter meiden. So bleiben nur die wirklich unvermeidbaren Verstöße übrig.
        const blocked = items.filter((it) => !forced.has(it.id) && nogos.some((n) => n.id === it.id));
        let atEnd = [];
        for (const radius of [60, 200, 500, 1500]) {
          atEnd = blocked.filter((it) => points.some((p) => it.coords.some((c) => dist(c, p) < radius)
            || (it.coords.length > 1 && (new LineIndex(it.coords).nearest(p)?.d ?? 1e9) < radius)));
          if (atEnd.length) break;
        }
        if (!atEnd.length) { exhausted = true; break; }
        atEnd.forEach((it) => forced.add(it.id));
        nogos = nogos.filter((n) => !forced.has(n.id));
        continue;
      }
      if (e instanceof NoRouteError) throw new Error(options.blocks?.length ? 'Kein zulässiger Weg gefunden. Prüfe deine eigenen Sperren auf der Karte.' : 'Für landwirtschaftliche Fahrzeuge wurde kein zulässiger Weg gefunden. Setze Start oder Ziel direkt auf eine Straße oder erlaube Anlieger- oder Privatwege.');
      throw e;
    }
    route = toRoute(feature, vehicle.vmax);
    if (!items) break;
    const need = bboxOf(route.coords, 0.002);
    if (need[0] < bbox[0] || need[1] < bbox[1] || need[2] > bbox[2] || need[3] > bbox[3]) {
      bbox = [Math.min(need[0], bbox[0]) - 0.02, Math.min(need[1], bbox[1]) - 0.02, Math.max(need[2], bbox[2]) + 0.02, Math.max(need[3], bbox[3]) + 0.02];
      onProgress('Lade weitere Beschränkungen …');
      try { items = await loadRestrictions(bbox); } catch (e) { items = null; loadError = e; break; }
    }
    route.found = checkRoute(items, route.index, vehicle, points, options.allowDestination, needed);
    violations = route.found.filter((f) => f.level === 'block');
    if (violations.every((v) => forced.has(v.item.id))) break;
    if (nogos.length >= MAX_NOGOS || round === MAX_ROUNDS - 1) { exhausted = true; break; }
    for (const v of violations) {
      if (forced.has(v.item.id)) continue;
      if (!avoided.has(v.item.id)) avoided.set(v.item.id, v);
      block(v.item, v.segs);
      // Benachbarte, ebenfalls unzulässige Wege gleich mitsperren, das spart Durchläufe.
      for (const it of items) {
        if (avoided.has(it.id) || nogos.length > MAX_NOGOS - 20) continue;
        if (dist(it.coords[0], v.at) < 400 && conflicts(it.tags, vehicle).some((c) => c.level === 'block')) {
          avoided.set(it.id, null);
          block(it, [], 2);
        }
      }
    }
    nogos.length = Math.min(nogos.length, MAX_NOGOS);
  }

  const active = new Set(violations.map((v) => v.item.id));
  route.points = points;
  route.vehicle = vehicle;
  route.options = options;
  route.restrictions = items;
  route.status = !items ? 'unchecked' : violations.length || exhausted ? 'blocked' : 'ok';
  route.loadError = loadError?.message;
  route.violations = dedupe(violations);
  route.sevas = items?.sevas;
  route.avoided = [...avoided.values()].filter((v) => v && !active.has(v.item.id) && !needed.has(v.item.id));
  route.warnings = [
    ...dedupe((route.found || []).filter((f) => f.level === 'warn')).map((f) => ({ ...f, title: f.name || 'Hinweis' })),
    ...advisories(route, items, vehicle, options.maxGrade),
  ].sort((a, b) => a.s - b.s);
  return route;
}
