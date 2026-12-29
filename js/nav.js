// Zielführung: Position auf der Route verfolgen, ansagen, Abweichung erkennen.
import { pointAt, bearing, dist } from './geo.js';

const TEXT = {
  2: 'links abbiegen', 3: 'halb links abbiegen', 4: 'scharf links abbiegen',
  5: 'rechts abbiegen', 6: 'halb rechts abbiegen', 7: 'scharf rechts abbiegen',
  8: 'links halten', 9: 'rechts halten', 10: 'wenden', 11: 'wenden', 15: 'wenden',
  17: 'links abfahren', 18: 'rechts abfahren',
};
const ARROW = { 2: -90, 3: -45, 4: -135, 5: 90, 6: 45, 7: 135, 8: -25, 9: 25, 10: 180, 11: 180, 15: 180, 17: -45, 18: 45 };
const ORD = ['', 'erste', 'zweite', 'dritte', 'vierte', 'fünfte', 'sechste'];

export function describe(h) {
  if (h.cmd === 'end') return { text: 'Ziel erreicht', arrow: 0, icon: 'flag' };
  if (h.cmd === 13 || h.cmd === 14) return { text: `im Kreisverkehr die ${ORD[Math.abs(h.exit)] || Math.abs(h.exit) + '.'} Ausfahrt nehmen`, arrow: h.angle, icon: 'round', exit: Math.abs(h.exit) };
  return { text: TEXT[h.cmd] || 'dem Weg folgen', arrow: ARROW[h.cmd] ?? 0, icon: 'arrow' };
}

export const roundDist = (m) => (m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : m >= 100 ? Math.round(m / 50) * 50 + ' m' : Math.max(10, Math.round(m / 10) * 10) + ' m');
const spokenDist = (m) => (m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' Kilometern' : Math.max(10, Math.round(m / 10) * 10) + ' Metern');

export class Navigator {
  /** on: { update(state), offRoute(position), arrived(), error(message) } */
  constructor(route, on) {
    this.on = on;
    this.voice = true;
    this.setRoute(route);
  }

  setRoute(route) {
    this.route = route;
    this.s = 0;
    this.off = 0;
    this.spoken = new Set();
    this.steps = [...route.hints.filter((h) => TEXT[h.cmd] || h.cmd === 13 || h.cmd === 14), { s: route.length, cmd: 'end', at: route.coords[route.coords.length - 1] }];
  }

  say(text) {
    if (!this.voice || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'de-DE';
    speechSynthesis.speak(u);
  }

  async start({ simulate = false } = {}) {
    this.active = true;
    this.say('Zielführung gestartet. Beschilderung vor Ort geht immer vor.');
    this.lockScreen();
    this.onVisible = () => { if (document.visibilityState === 'visible') this.lockScreen(); };
    document.addEventListener('visibilitychange', this.onVisible);
    if (simulate) {
      let s = 0;
      this.timer = setInterval(() => {
        s += 22;
        const p = pointAt(this.route.coords, this.route.cum, s);
        this.position(p, 8, null, 40 / 3.6);
      }, 400);
      return;
    }
    if (!navigator.geolocation) return this.on.error('Dieses Gerät stellt keinen Standort bereit.');
    this.watch = navigator.geolocation.watchPosition(
      ({ coords: c }) => this.position([c.longitude, c.latitude], c.accuracy, c.heading, c.speed),
      (e) => this.on.error(e.code === 1 ? 'Standortfreigabe fehlt. Bitte im Browser erlauben.' : 'Kein GPS-Signal.'),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );
  }

  async lockScreen() {
    try { this.lock = await navigator.wakeLock?.request('screen'); if (!this.active) this.lock?.release(); } catch { /* nicht unterstützt */ }
  }

  stop() {
    this.active = false;
    clearInterval(this.timer);
    if (this.watch !== undefined) navigator.geolocation.clearWatch(this.watch);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.lock?.release?.();
    window.speechSynthesis?.cancel();
  }

  position(p, accuracy = 10, heading = null, speed = null) {
    if (!this.active) return;
    const { route } = this;
    // Fortschritt nur in einem Fenster um die letzte Stelle suchen, damit parallele Hin- und Rückwege nicht springen.
    const hit = this.locate(p);
    const tolerance = Math.max(35, Math.min(accuracy * 1.5, 80));
    if (!hit || hit.d > tolerance) {
      this.off++;
      this.on.update({ p, heading, speed, offRoute: true, step: this.steps.find((h) => h.s > this.s), distance: null, rest: route.length - this.s });
      if (this.off === 4 && accuracy < 100) { this.say('Route verlassen.'); this.on.offRoute(p); }
      return;
    }
    this.off = 0;
    this.s = hit.s;
    const i = this.steps.findIndex((h) => h.s > this.s + 5);
    const step = this.steps[i === -1 ? this.steps.length - 1 : i];
    const next = i >= 0 ? this.steps[i + 1] : null;
    const distance = Math.max(0, step.s - this.s);
    this.announce(step, distance);
    const snapped = pointAt(route.coords, route.cum, this.s);
    let rest = 0;
    for (const sec of route.sections) {
      const len = route.cum[sec.to] - Math.max(this.s, route.cum[sec.from]);
      if (len > 0) rest += len / (sec.speed / 3.6);
    }
    this.on.update({
      p: snapped, heading: bearing(snapped, pointAt(route.coords, route.cum, this.s + 15)), speed, step, next, distance,
      rest: route.length - this.s, time: rest, warning: route.warnings.find((w) => w.s > this.s - 10 && w.s - this.s < 600),
    });
    if (route.length - this.s < 25 || dist(p, route.coords[route.coords.length - 1]) < 20 && route.length - this.s < 100) {
      this.say('Du hast dein Ziel erreicht.');
      const arrived = this.on.arrived;
      this.active = false;
      clearInterval(this.timer);
      if (this.watch !== undefined) navigator.geolocation.clearWatch(this.watch);
      this.lock?.release?.();
      arrived();
    }
  }

  locate(p) {
    const near = this.route.index.nearest(p);
    if (!near) return null;
    if (Math.abs(near.s - this.s) < 400 || this.s === 0) return near;
    const from = this.s - 100, to = this.s + 600;
    let best = null;
    for (let s = Math.max(0, from); s <= Math.min(to, this.route.length); s += 8) {
      const d = dist(p, pointAt(this.route.coords, this.route.cum, s));
      if (!best || d < best.d) best = { d, s };
    }
    return best && best.d < 35 ? best : near;
  }

  announce(step, d) {
    const say = (level, text) => {
      const key = step.s + ':' + level;
      if (this.spoken.has(key)) return;
      this.spoken.add(key);
      this.say(text);
    };
    if (step.cmd !== 'end') {
      const { text } = describe(step);
      if (d < 60) { this.spoken.add(step.s + ':far'); say('now', 'Jetzt ' + text + '.'); } else if (d < 350) say('far', `In ${spokenDist(d)} ${text}.`);
    }
    const w = this.route.warnings.find((x) => x.s > this.s && x.s - this.s < 300 && !this.spoken.has('w' + x.s));
    if (w) { this.spoken.add('w' + w.s); this.say(`Achtung, in ${spokenDist(w.s - this.s)}: ${w.title}.`); }
  }
}
