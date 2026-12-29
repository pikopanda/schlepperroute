// Kleine Geometrie-Helfer. Punkte sind immer [lon, lat]; Distanzen in Metern.
const R = 6371008.8;
const rad = Math.PI / 180;

export function dist(a, b) {
  const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad);
  const y = (b[1] - a[1]) * rad;
  return Math.hypot(x, y) * R;
}

export function bearing(a, b) {
  const x = (b[0] - a[0]) * Math.cos(((a[1] + b[1]) / 2) * rad);
  return (Math.atan2(x, b[1] - a[1]) / rad + 360) % 360;
}

export const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

export function cumulative(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dist(coords[i - 1], coords[i]));
  return cum;
}

/** Lot von p auf Strecke a-b: { d: Abstand, t: 0..1 } */
export function project(p, a, b) {
  const k = Math.cos(p[1] * rad) * rad * R, m = rad * R;
  const ax = (a[0] - p[0]) * k, ay = (a[1] - p[1]) * m;
  const dx = (b[0] - a[0]) * k, dy = (b[1] - a[1]) * m;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return { d: Math.hypot(ax + dx * t, ay + dy * t), t };
}

/** Punkt in Entfernung s (m) vom Anfang der Linie. */
export function pointAt(coords, cum, s) {
  if (s <= 0) return coords[0];
  if (s >= cum[cum.length - 1]) return coords[coords.length - 1];
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
  return lerp(coords[lo], coords[hi], (s - cum[lo]) / (cum[hi] - cum[lo] || 1));
}

/** Rasterindex, damit Abgleiche auch bei langen Routen schnell bleiben. */
export class LineIndex {
  constructor(coords, cell = 0.003) {
    this.coords = coords;
    this.cell = cell;
    this.cum = cumulative(coords);
    this.grid = new Map();
    for (let i = 0; i < coords.length - 1; i++) {
      const [a, b] = [coords[i], coords[i + 1]];
      const x0 = Math.floor(Math.min(a[0], b[0]) / cell), x1 = Math.floor(Math.max(a[0], b[0]) / cell);
      const y0 = Math.floor(Math.min(a[1], b[1]) / cell), y1 = Math.floor(Math.max(a[1], b[1]) / cell);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const key = x + ':' + y;
        if (!this.grid.has(key)) this.grid.set(key, []);
        this.grid.get(key).push(i);
      }
    }
  }

  /** Nächster Punkt auf der Linie, optional nur Segmente mit ähnlicher Richtung. */
  nearest(p, dir = null, maxAngle = 30) {
    const cx = Math.floor(p[0] / this.cell), cy = Math.floor(p[1] / this.cell);
    let best = null;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      for (const i of this.grid.get(x + ':' + y) || []) {
        const a = this.coords[i], b = this.coords[i + 1];
        if (dir !== null) {
          let diff = Math.abs(bearing(a, b) - dir) % 180;
          if (diff > 90) diff = 180 - diff;
          if (diff > maxAngle) continue;
        }
        const pr = project(p, a, b);
        if (!best || pr.d < best.d) best = { d: pr.d, i, s: this.cum[i] + pr.t * (this.cum[i + 1] - this.cum[i]) };
      }
    }
    return best;
  }
}
