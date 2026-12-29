// Deutsche Verkehrsverbote (StVO Anlage 2) aus OSM-Tags ableiten, aus Sicht einer Zugmaschine.
//
// Zeichen 250 vehicle=no         alle Fahrzeuge
// Zeichen 251 motorcar=no        Kraftwagen und sonstige mehrspurige Kfz, also auch Schlepper
// Zeichen 253 hgv=no             Kfz über 3,5 t UND Zugmaschinen, diese unabhängig vom Gewicht
//             maxweightrating:hgv / maxweight:hgv = Zeichen 253 mit Massenangabe (zulässige Gesamtmasse samt Anhänger)
// Zeichen 260 motor_vehicle=no   alle Kraftfahrzeuge
// Zeichen 244.1 bicycle_road=yes Fahrradstraße: andere Fahrzeuge nur, wenn ein Zusatzzeichen sie zulässt
// Zeichen 257-58 agricultural=no Kfz und Züge bis 25 km/h
// "Landwirtschaftlicher Verkehr frei" (1026-36/-38) hebt das Verbot auf, "Anlieger frei" nur mit Anliegen.

const DAYS = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function ringSet(token, names) {
  const out = new Set();
  for (const part of token.split(',')) {
    const [a, b = a] = part.split('-').map((x) => names.indexOf(x));
    if (a < 0 || b < 0) return null;
    for (let i = a; ; i = (i + 1) % names.length) { out.add(i); if (i === b) break; }
  }
  return out;
}

/** "Mo-Fr 07:00-16:00" -> Regel, null wenn nicht verstanden. */
function parseTime(text) {
  const rule = {};
  for (const tok of text.toLowerCase().replace(/,\s+/g, ',').trim().split(/\s+/)) {
    if (tok === '24/7') continue;
    if (/^\d{1,2}:\d{2}-\d{1,2}:\d{2}(,\d{1,2}:\d{2}-\d{1,2}:\d{2})*$/.test(tok)) {
      rule.times = tok.split(',').map((r) => r.split('-').map((t) => { const [h, m] = t.split(':'); return +h * 60 + +m; }));
    } else if (ringSet(tok, DAYS)) rule.days = ringSet(tok, DAYS);
    else if (ringSet(tok, MONTHS)) rule.months = ringSet(tok, MONTHS);
    else return null;
  }
  return rule;
}

function timeHit(rule, date) {
  if (rule.months && !rule.months.has(date.getMonth())) return false;
  const day = date.getDay(), t = date.getHours() * 60 + date.getMinutes();
  const on = (d) => !rule.days || rule.days.has((d + 7) % 7);
  if (!rule.times) return on(day);
  return rule.times.some(([a, b]) => (a < b ? on(day) && t >= a && t < b : (on(day) && t >= a) || (on(day - 1) && t < b)));
}

const grossOf = (v) => v.gross ?? v.weight;

/** Einzelbedingung: true, false, 'destination' oder null (nicht verstanden). every: muss über die ganze Fahrt gelten. */
function atom(text, vehicle, every) {
  const s = text.trim().toLowerCase();
  if (/^(agricultural|agriculture)$/.test(s)) return true;
  if (/^(destination|delivery|residents|customers)$/.test(s)) return 'destination';
  if (/^(forestry|bus|psv|emergency|hazmat|motorcar|disabled|coach|tourist_bus)$/.test(s)) return false;
  if (s === 'trailer') return vehicle.weight > vehicle.single;
  const m = s.match(/^(weight|weightrating|maxweight|maxweightrating|height|width|length|axleload)\s*(<=|>=|<|>|=)\s*(\d+(?:[.,]\d+)?)\s*(t|m)?$/);
  if (m) {
    const own = { height: vehicle.height, width: vehicle.width, length: vehicle.length, axleload: vehicle.axle }[m[1]] ?? grossOf(vehicle);
    const lim = +m[3].replace(',', '.');
    return { '<': own < lim, '<=': own <= lim, '>': own > lim, '>=': own >= lim, '=': own === lim }[m[2]];
  }
  const rule = parseTime(s);
  if (!rule) return null;
  const [from, to] = vehicle.time || [Date.now(), Date.now()];
  for (let t = from; ; t += 300000) {
    const hit = timeHit(rule, new Date(Math.min(t, to)));
    if (hit !== every) return hit;
    if (t >= to) return every;
  }
}

function evaluate(cond, vehicle, every) {
  const alternatives = cond.split(';').filter((x) => x.trim()).map((alt) => {
    const parts = alt.split(/\s+and\s+/i).map((p) => atom(p, vehicle, every));
    if (parts.includes(false)) return false;
    if (parts.includes(null)) return null;
    return parts.includes('destination') ? 'destination' : true;
  });
  for (const r of [true, 'destination', null]) if (alternatives.includes(r)) return r;
  return false;
}

/** "no @ (22:00-06:00); none @ destination" -> [{ value, cond }] */
export function clauses(text) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of (text || '') + ';') {
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (ch === ';' && depth <= 0) {
      if (cur.includes('@')) {
        const i = cur.indexOf('@');
        out.push({ value: cur.slice(0, i).trim().toLowerCase(), cond: cur.slice(i + 1).trim().replace(/^\((.*)\)$/, '$1') });
      } else if (cur.trim() && out.length) out[out.length - 1].cond += ';' + cur.trim();
      cur = '';
    } else cur += ch;
  }
  return out;
}

/** Tags für eine Fahrtrichtung zusammenfassen. dir: 'forward', 'backward' oder null (beide betrachten). */
export function forDirection(tags, dir) {
  if (!Object.keys(tags).some((k) => /:(forward|backward)(:|$)/.test(k))) return tags;
  const out = {}, special = {};
  for (const [k, v] of Object.entries(tags)) {
    const m = k.match(/:(forward|backward)(?=:|$)/);
    if (!m) out[k] = v; else if (!dir || m[1] === dir) special[k.replace(m[0], '')] = v;
  }
  return { ...out, ...special };
}

function classify(raw) {
  if (raw == null) return undefined;
  const t = String(raw).toLowerCase().split(/[;,|]/).map((x) => x.trim());
  const has = (...v) => v.some((x) => t.includes(x));
  if (has('agricultural')) return 'agri';
  if (has('yes', 'designated', 'permissive', 'official')) return 'yes';
  if (has('destination', 'delivery', 'customers', 'residents', 'local')) return 'destination';
  if (has('forestry')) return 'forestry';
  if (has('no', 'permit', 'psv', 'bus', 'hov', 'military', 'emergency')) return 'no';
  return 'yes'; // private meldet routing.js gesondert
}
const RANK = { no: 3, forestry: 2, destination: 1 };

function access(tags, key, vehicle) {
  let value = classify(tags[key]), timed = false;
  for (const { value: v, cond } of clauses(tags[key + ':conditional'])) {
    const c = classify(v);
    if (RANK[c]) {
      // Unverstandene Bedingungen gelten vorsichtshalber als erfüllt.
      const r = evaluate(cond, vehicle, false);
      if (r !== false && r !== 'destination') { value = c; timed = /\d:\d/.test(cond); }
    } else {
      const r = evaluate(cond, vehicle, true);
      if (r === true) value = c; else if (r === 'destination' && RANK[value]) value = 'destination';
    }
  }
  return value && { value, timed };
}

const SIGN_TEXT = {
  244.1: 'Zeichen 244.1: Fahrradstraße, für andere Fahrzeuge gesperrt',
  250: 'Zeichen 250: Verbot für Fahrzeuge aller Art',
  251: 'Zeichen 251: Verbot für mehrspurige Kraftfahrzeuge',
  253: 'Zeichen 253: gilt für Zugmaschinen unabhängig vom Gewicht',
  260: 'Zeichen 260: Verbot für Kraftfahrzeuge',
  '257-58': 'Für langsame oder landwirtschaftliche Fahrzeuge gesperrt',
};

/** Wenn nur das Schild, aber kein Zufahrts-Tag eingetragen ist. */
function fromSigns(tags) {
  const any = (re) => Object.keys(tags).some((k) => re.test(k));
  for (const group of (tags.traffic_sign || '').split(';')) {
    const codes = group.match(/\d{3,4}(?:\.\d)?(?:-\d+)?/g) || [];
    const main = codes.find((c) => /^(250|251|253|260|257-58)$/.test(c));
    if (!main) continue;
    if (main === '253' ? any(/^(hgv|maxweight(rating)?:hgv)(:|$)/) : any(/^(access|vehicle|motor_vehicle|motorcar|agricultural)(:|$)/)) continue;
    if (codes.some((c) => /^(1026-3[68]|1024-12)$/.test(c))) continue;
    if (main === '257-58') return { sign: main, value: 'no', slowOnly: true };
    // Unbekannte Massenangabe oder Uhrzeit: nicht als generelles Verbot werten, sondern melden.
    return { sign: main, value: codes.some((c) => /^(1020-(30|12)|1026-35)$/.test(c)) ? 'destination' : 'no', unsure: codes.some((c) => /^(104\d|1052|1053)/.test(c)) };
  }
  return null;
}

/** Fahrverbot für landwirtschaftliche Zugmaschinen oder null. */
export function drivingBan(tags, vehicle) {
  const make = (sign, value, extra = {}) => {
    if (!RANK[value]) return null;
    const suffix = value === 'destination' ? ', nur Anlieger oder Lieferverkehr frei' : value === 'forestry' ? ', nur Forstverkehr frei' : '';
    return {
      kind: 'ban', sign: 'Z ' + sign, level: extra.warn ? 'warn' : value === 'destination' ? 'destination' : 'block',
      text: SIGN_TEXT[sign] + suffix + (extra.timed ? ' (gilt zur geplanten Fahrzeit)' : ''),
    };
  };
  const agri = access(tags, 'agricultural', vehicle);
  if (agri) return RANK[agri.value] ? make('257-58', agri.value, agri) : null;

  const vehicleSign = tags.sign || (tags.bicycle_road === 'yes' ? '244.1' : '250');
  let sign = '260', generic = access(tags, 'motor_vehicle', vehicle);
  if (!generic) { sign = vehicleSign; generic = access(tags, 'vehicle', vehicle); }
  const all = access(tags, 'access', vehicle);
  if (!generic) {
    const car = access(tags, 'motorcar', vehicle);
    // Auf Feldwegen fehlt der Zusatz "Landwirtschaft frei" oft in der Karte: dort nur warnen.
    if (car && RANK[car.value] && all?.value !== 'agri') { sign = '251'; generic = { ...car, warn: tags.highway === 'track' }; } else generic = all;
  }
  const hgv = access(tags, 'hgv', vehicle) || (tags['maxweight:hgv'] === 'destination' ? { value: 'destination' } : null);
  if (generic?.value === 'agri' || hgv?.value === 'agri') return null;
  const a = RANK[generic?.value] || 0, b = RANK[hgv?.value] || 0;
  if (a || b) return b > a || (a === b && generic.warn) ? make('253', hgv.value, hgv) : make(sign, generic.value, generic);

  // Eine ausdrückliche Freigabe (z. B. motor_vehicle=yes) geht vor, access=yes allein genügt nicht.
  const freed = ['motor_vehicle', 'vehicle', 'motorcar', 'hgv'].some((k) => classify(tags[k]) === 'yes');
  if (tags.bicycle_road === 'yes' && !freed) return make('244.1', 'no');

  const s = fromSigns(tags);
  if (s && !(s.slowOnly && vehicle.vmax > 25)) return make(s.sign, s.value, { warn: s.unsure });
  return null;
}

/**
 * Grenzwert samt Bedingungen auswerten.
 * Ergebnis: null (kein Konflikt), 'block' oder 'destination'.
 */
export function limitLevel(limit, own, conditional, parse, vehicle) {
  let level = limit !== null && limit > 0 && own > limit + 1e-6 ? 'block' : null, value = limit;
  for (const { value: v, cond } of clauses(conditional)) {
    const n = /^(none|no|unlimited)$/.test(v) ? Infinity : parse(v);
    if (n === null) continue;
    if (own > n + 1e-6) {
      const r = evaluate(cond, vehicle, false);
      if (r !== false && r !== 'destination') { level = 'block'; value = n; }
    } else {
      const r = evaluate(cond, vehicle, true);
      if (r === true) level = null; else if (r === 'destination' && level) level = 'destination';
    }
  }
  return level && { level, limit: value };
}
