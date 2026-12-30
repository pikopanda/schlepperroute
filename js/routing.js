// Routenberechnung: BRouter rechnet, restrictions.js prüft, bei Verstoß wird die Stelle gesperrt und neu gerechnet.
import { buildProfile } from './profile.js';
import { LineIndex, dist, bearing, pointAt } from './geo.js';
import { loadRestrictions, checkRoute, blockPoints, conflicts, dedupe } from './restrictions.js';
import { loadClosures } from './closures.js';

const BROUTER = 'https://brouter.de/brouter';
const MAX_ROUNDS = 25;
const MAX_NOGOS = 220; // darüber wird die Anfrage-URL zu lang
const MAX_SPAN = 150000;
const MAX_TIME = 75000; // danach wird die beste bisher gefundene Route genommen

const profileIds = new Map();
const splitForestry = false; // auf true setzen, sobald brouter.de lookups.dat 11.3 oder neuer nutzt

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Der öffentliche Server bricht unter Last Anfragen ab oder bittet um Geduld: kurz warten und wiederholen. */
async function patient(url, init, timeout) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let res, text;
    try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) }); text = await res.text(); } catch (e) {
      if (attempt >= 1) break; // zweimal keine Antwort: aufgeben
      await pause(1500);
      continue;
    }
    const head = text.slice(0, 300);
    const later = /retry later|too many/i.test(head) || res.status === 429;
    if (!later && !/watchdog|timeout/i.test(head) && ![502, 503, 504].includes(res.status)) return text;
    if (attempt < 3) await pause((later ? 5000 : 1500) * (attempt + 1));
  }
  throw new Error('Der Routing-Server ist gerade überlastet. Bitte in einer Minute erneut versuchen.');
}

async function uploadProfile(options) {
  const text = buildProfile(options);
  if (profileIds.has(text)) return profileIds.get(text);
  const post = async (body) => JSON.parse(await patient(BROUTER + '/profile', { method: 'POST', body }, 30000));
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
  const text = await patient(BROUTER + '?' + q, {}, 60000);
  if (!text.trimStart().startsWith('{')) {
    if (/island|no track|not mapped|not found|no route|restricted area/i.test(text)) throw new NoRouteError(text.trim());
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
    if (t.route === 'ferry') add(s, 'Fähre', 'Fährzeiten, zulässiges Gewicht und Länge vorher beim Betreiber prüfen.');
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

function bboxOf(points, padMin = 0.03, share = 0.15) {
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  let [w, e, s, n] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const px = Math.max(padMin * 1.5, (e - w) * share), py = Math.max(padMin, (n - s) * share);
  return [w - px, s - py, e + px, n + py];
}

/** Wie schwer wiegen die fraglichen Stellen? Kleiner ist besser. */
const severity = (list) => list.reduce((sum, v) => sum + (v.kind === 'motorroad' ? 100 : v.kind === 'closure' ? 40 : v.bridge ? 30 : v.soft ? 3 : 10), 0);

/**
 * Plant eine Route. Ergebnis: route.status
 *  'ok'        geprüft, kein bekannter Konflikt
 *  'check'     beste gefundene Route, fragliche Stellen in route.violations (route.partial: Suche vorzeitig beendet)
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

  onProgress('Berechne Route …');
  let profile = await uploadProfile(options), relaxed = false;
  const started = Date.now();
  // relevant: nur Einträge, die dieses Gespann überhaupt betreffen. Das spart in jeder Runde viel Rechenzeit.
  let bbox = null, items = null, relevant = [], loadError = null, closures = null;

  let nogos = (options.blocks || []).slice(0, 60).map((p) => ({ id: 'user', p, r: 12 })); // eigene Sperren des Nutzers
  const needed = new Set(); // Anliegerstraßen, ohne die ein Punkt nicht erreichbar ist
  const avoided = new Map(), forced = new Set(); // forced: Weg direkt an Start/Ziel, nicht vermeidbar
  const block = (it, segs, max) => nogos.push(...blockPoints(it, segs, max).map((p) => ({ id: it.id, p })));
  const tries = new Map(); // wie oft derselbe Verstoß trotz Sperre wieder auftauchte
  let route = null, violations = [], best = null, partial = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    onProgress(round ? `Weiche Beschränkungen aus … (Versuch ${round + 1})` : 'Berechne Route …');
    let feature;
    try {
      feature = await requestRoute(points, profile, nogos);
    } catch (e) {
      if (e instanceof NoRouteError && !route && !relaxed) {
        // Oft nur eine zu strenge Angabe in der Karte: verbotene Wege sehr teuer statt unmöglich machen und fragliche Stellen melden.
        relaxed = true;
        profile = await uploadProfile({ ...options, relaxed });
        continue;
      }
      if (e instanceof NoRouteError && route) {
        const soft = new Set([...avoided].filter(([id, v]) => v?.soft && !needed.has(id)).map(([id]) => id));
        if (soft.size) {
          soft.forEach((id) => needed.add(id));
          nogos = nogos.filter((n) => !soft.has(n.id));
          continue;
        }
        // Oft liegt der Start selbst an einem gesperrten Weg: schrittweise nur die Sperren nahe Start und Ziel
        // wieder zulassen und den Rest weiter meiden. So bleiben nur die wirklich unvermeidbaren Verstöße übrig.
        const blocked = relevant.filter((it) => !forced.has(it.id) && nogos.some((n) => n.id === it.id));
        let atEnd = [];
        for (const radius of [60, 200, 500, 1500]) {
          atEnd = blocked.filter((it) => points.some((p) => it.coords.some((c) => dist(c, p) < radius)
            || (it.coords.length > 1 && (new LineIndex(it.coords).nearest(p)?.d ?? 1e9) < radius)));
          if (atEnd.length) break;
        }
        if (!atEnd.length) break;
        atEnd.forEach((it) => forced.add(it.id));
        nogos = nogos.filter((n) => !forced.has(n.id));
        continue;
      }
      if (e instanceof NoRouteError) throw new Error(options.blocks?.length ? 'Kein Weg gefunden. Prüfe deine eigenen Sperren auf der Karte.' : 'Start oder Ziel ist in der Karte nicht mit dem Straßennetz verbunden. Setze den Punkt direkt auf eine Straße.');
      if (best) { partial = true; break; } // Server ausgefallen: lieber die beste bisherige Route als gar keine
      throw e;
    }
    route = toRoute(feature, vehicle.vmax);
    // Erst die Route, dann die Verbote: So passt der Ausschnitt gleich beim ersten Mal und muss selten nachgeladen werden.
    const need = bboxOf(route.coords, 0.002, 0);
    if (!bbox || need[0] < bbox[0] || need[1] < bbox[1] || need[2] > bbox[2] || need[3] > bbox[3]) {
      const wide = bboxOf([...points, ...route.coords]);
      onProgress(bbox ? 'Lade weitere Beschränkungen …' : 'Lade Verbote und Beschränkungen …');
      bbox = bbox ? [Math.min(wide[0], bbox[0]), Math.min(wide[1], bbox[1]), Math.max(wide[2], bbox[2]), Math.max(wide[3], bbox[3])] : wide;
      const live = loadClosures(bbox, options.trafficKey);
      try { items = await loadRestrictions(bbox); } catch (e) { items = null; loadError = e; break; }
      closures = await live;
      items = Object.assign([...items, ...closures.items], { sevas: items.sevas });
      relevant = items.filter((it) => conflicts(it.tags, vehicle).length);
    }
    route.found = checkRoute(relevant, route.index, vehicle, points, options.allowDestination, needed);
    violations = route.found.filter((f) => f.level === 'block');
    route.violations = violations;
    if (!best || severity(violations) < severity(best.violations)) best = route;
    if (violations.every((v) => forced.has(v.item.id))) break;
    if (Date.now() - started > MAX_TIME) { partial = true; break; }
    if (nogos.length >= MAX_NOGOS || round === MAX_ROUNDS - 1) break;
    let progress = false;
    for (const v of violations) {
      if (forced.has(v.item.id)) continue;
      const n = tries.get(v.item.id) || 0;
      tries.set(v.item.id, n + 1);
      // Dieselbe Sperre noch einmal zu setzen ändert nichts: einmal größer versuchen, danach aufgeben.
      if (n > (v.item.tags.closure ? 4 : 1)) continue;
      progress = true;
      if (v.item.tags.closure) {
        // Die Meldung stammt oft aus einer anderen Karte: genau dort sperren, wo die Route die Sperrung befährt.
        if (!avoided.has(v.item.id)) avoided.set(v.item.id, v);
        const len = v.end - v.s;
        for (const k of len > 600 ? [0.2, 0.5, 0.8] : [0.5]) nogos.push({ id: v.item.id, p: pointAt(route.coords, route.cum, v.s + len * k), r: 8 });
        continue;
      }
      if (n) { nogos.push(...blockPoints(v.item, v.segs).map((p) => ({ id: v.item.id, p, r: 10 }))); continue; }
      if (!avoided.has(v.item.id)) avoided.set(v.item.id, v);
      block(v.item, v.segs);
      // Benachbarte, ebenfalls unzulässige Wege gleich mitsperren, das spart Durchläufe.
      for (const it of relevant) {
        if (avoided.has(it.id) || nogos.length > MAX_NOGOS - 20) continue;
        if (!it.tags.closure && dist(it.coords[0], v.at) < 400 && conflicts(it.tags, vehicle).some((c) => c.level === 'block')) {
          avoided.set(it.id, null);
          block(it, [], 2);
        }
      }
    }
    if (!progress) break;
    nogos.length = Math.min(nogos.length, MAX_NOGOS);
  }

  if (items && best) { route = best; violations = best.violations; }
  const active = new Set(violations.map((v) => v.item.id));
  route.points = points;
  route.vehicle = vehicle;
  route.options = options;
  route.restrictions = items;
  route.status = !items ? 'unchecked' : violations.length ? 'check' : 'ok';
  route.partial = partial && violations.length > 0;
  route.loadError = loadError?.message;
  route.violations = dedupe(violations);
  route.sevas = items?.sevas;
  route.closures = closures ? { state: closures.state, at: closures.at, open: closures.open } : null;
  route.knownIds = new Set((route.found || []).map((f) => f.item.id));
  route.avoided = [...avoided.values()].filter((v) => v && !active.has(v.item.id) && !needed.has(v.item.id));
  route.warnings = [
    ...route.violations.map((v) => ({ ...v, check: true, title: v.kind === 'closure' ? 'Straßensperrung' : 'Schild prüfen: ' + (v.name || (v.bridge ? 'Brücke' : v.sign)) })),
    ...dedupe((route.found || []).filter((f) => f.level === 'warn')).map((f) => ({ ...f, title: f.name || 'Hinweis' })),
    ...advisories(route, items, vehicle, options.maxGrade),
  ].sort((a, b) => a.s - b.s);
  return route;
}

/**
 * Schnelle Umleitung unterwegs: nur bis zu einem Punkt weiter vorn neu rechnen und die schon geprüfte Reststrecke anhängen.
 * Die ganze Strecke neu zu rechnen dauert auf dem öffentlichen Server oft über 30 Sekunden.
 * Liefert null, wenn das nicht sinnvoll geht. Dann muss die ganze Strecke gerechnet werden.
 */
export async function planDetour(o) {
  return await detour(o, 4000) || await detour(o, 10000);
}
async function detour({ from, old, s, beyond = s, options }, ahead) {
  const nextStop = Math.min(old.length, ...old.points.slice(1, -1).map((p) => old.index.nearest(p)?.s ?? 0).filter((x) => x > s));
  const j = old.cum.findIndex((c) => c >= Math.max(s, beyond) + ahead);
  if (j < 1 || j > old.coords.length - 3 || old.cum[j] > nextStop - 1000 || old.cum[j] - s > 20000) return null;
  const d = await planRoute({ points: [from, old.coords[j]], vehicle: old.vehicle, options });
  const n = d.coords.length, a = bearing(pointAt(d.coords, d.cum, d.length - 25), d.coords[n - 1]);
  const turn = Math.abs(((a - bearing(old.coords[j], pointAt(old.coords, old.cum, old.cum[j] + 25)) + 540) % 360) - 180);
  // Kommt der Umweg quer oder von hinten an, müsste man dort wenden.
  if (d.status !== 'ok' || turn > 40 || dist(d.coords[n - 1], old.coords[j]) > 10 || d.length > (old.cum[j] - s) * 2 + 3000) return null;

  const coords = [...d.coords, ...old.coords.slice(j + 1)], index = new LineIndex(coords), { cum } = index;
  const ds = cum[n - 1] - old.cum[j], di = n - 1 - j;
  const later = (list) => list.filter((x) => x.s > old.cum[j]).map((x) => ({ ...x, s: x.s + ds, ...(x.end == null ? {} : { end: x.end + ds }) }));
  const sections = [...d.sections, ...old.sections.filter((x) => x.to > j).map((x) => ({ ...x, from: Math.max(x.from, j) + di, to: x.to + di }))];
  const stats = { feld: 0, neben: 0, land: 0, bund: 0 };
  let time = 0;
  for (const x of sections) { x.length = cum[x.to] - cum[x.from]; stats[x.cat] += x.length; time += x.length / (x.speed / 3.6); }
  const violations = later(old.violations);
  return {
    ...old, coords, cum, index, sections, stats, time, length: cum[cum.length - 1], options, violations,
    nodes: [...d.nodes, ...later(old.nodes)],
    hints: [...d.hints.filter((h) => h.s < d.length - 15), ...later(old.hints)],
    warnings: [...d.warnings, ...later(old.warnings)], found: [...d.found, ...later(old.found || [])],
    avoided: [...new Map([...old.avoided, ...d.avoided].map((v) => [v.item.id, v])).values()],
    knownIds: new Set([...old.knownIds, ...d.knownIds]), closures: d.closures,
    status: old.status === 'unchecked' ? 'unchecked' : violations.length ? 'check' : 'ok',
    points: [from, ...old.points.slice(1, -1).filter((p) => (old.index.nearest(p)?.s ?? 0) > s), old.points[old.points.length - 1]],
  };
}
