// engine/vision.js
// The maths behind camera scoring: where the board is in the picture, where a
// new dart's tip is, and what that scores.
//
// Board positions are millimetres from the centre of the bull, x right, y down.
// Pictures are { data, width, height } with RGBA bytes (canvas ImageData).
//
// Pure module: no DOM, no storage. Safe to import anywhere, including tests.

import { makeDart, MISS } from "./board.js";

// Clockwise from the top of a real board.
export const SECTORS = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5];

// The four points tapped to calibrate, all on the outside edge of the double ring.
export const TAPS = [
  { between: [5, 20], corner: 0 },
  { between: [13, 6], corner: 5 },
  { between: [17, 3], corner: 10 },
  { between: [8, 11], corner: 15 },
];

const OUTER = 170;
const RINGS = { trebleIn: 99, trebleOut: 107, doubleIn: 162, doubleOut: 170 };
const rad = (d) => (d * Math.PI) / 180;
const polar = (r, deg) => [r * Math.sin(rad(deg)), -r * Math.cos(rad(deg))];
export const cornerMm = (i, r = OUTER) => polar(r, i * 18 - 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : NaN;
}

// ---------------------------------------------------------------- homography

function solve(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-12) return null;
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
    x[i] = s / A[i][i];
  }
  return x;
}

const mul = (A, B) => {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[c + 3] + A[r * 3 + 2] * B[c + 6];
  return o;
};

export function invert(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map((v) => v / det);
}

export function apply(H, [x, y]) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

// Least-squares fit from board (mm) to picture (px); 4 or more pairs.
export function fitHomography(mm, px) {
  const cx = px.reduce((s, p) => s + p[0], 0) / px.length;
  const cy = px.reduce((s, p) => s + p[1], 0) / px.length;
  const k = px.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / px.length || 1;
  const A = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const b = new Array(8).fill(0);
  const add = (row, v) => {
    for (let i = 0; i < 8; i++) {
      b[i] += row[i] * v;
      for (let j = 0; j < 8; j++) A[i][j] += row[i] * row[j];
    }
  };
  mm.forEach(([X, Y], i) => {
    const x = X / OUTER, y = Y / OUTER, u = (px[i][0] - cx) / k, v = (px[i][1] - cy) / k;
    add([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    add([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  });
  const h = solve(A, b);
  if (!h) return null;
  return mul([k, 0, cx, 0, k, cy, 0, 0, 1], mul([...h, 1], [1 / OUTER, 0, 0, 0, 1 / OUTER, 0, 0, 0, 1]));
}

// ---------------------------------------------------------------- calibration

// 1 red, 2 green, 0 anything else.
function ringColour(img, [x, y]) {
  const xi = Math.round(x), yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= img.width || yi >= img.height) return 0;
  const i = (yi * img.width + xi) * 4;
  const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
  const white = img.white || 235; // how bright this board's white segments are
  if (r > white * 0.21 && r > g * 1.7 && r > b * 1.5) return 1;
  if (g > white * 0.16 && g > r * 1.3 && g > b * 1.12) return 2;
  return 0;
}

// The coloured band around radius r0 in one sector: [inner, outer] or null.
function band(img, H, deg, r0, from, to) {
  const slack = Math.max(9, (to - from) / 2 - 6);
  const hits = [];
  for (let r = from; r <= to; r += 0.25) {
    let n = 0;
    for (const da of [-3.5, 0, 3.5]) if (ringColour(img, apply(H, polar(r, deg + da)))) n++;
    hits.push(n >= 2);
  }
  // Longest run, forgiving small gaps (reflections, a worn patch).
  let best = null, start = -1, gap = 0, last = -1;
  const close = () => {
    if (start >= 0 && (!best || last - start > best[1] - best[0])) best = [start, last];
    start = -1;
  };
  hits.forEach((h, i) => {
    if (h) {
      if (start < 0) start = i;
      last = i;
      gap = 0;
    } else if (start >= 0 && ++gap > 6) close();
  });
  close();
  if (!best) return null;
  const inner = from + best[0] * 0.25, outer = from + best[1] * 0.25;
  const width = outer - inner;
  return width > 5 && width < 14 && Math.abs((inner + outer) / 2 - r0) < slack ? [inner, outer] : null;
}

// Where red turns to green near the wire between two sectors, in degrees.
function wireAngle(img, H, i, r) {
  const mid = i * 18 - 9;
  let best = null;
  const at = [];
  for (let a = -6; a <= 6; a += 0.1) at.push(ringColour(img, apply(H, polar(r, mid + a))));
  const left = i % 2 === 0 ? 2 : 1, right = 3 - left; // even sectors (20, 18...) are red
  for (let k = 10; k < at.length - 10; k++) {
    let s = 0;
    for (let j = 1; j <= 10; j++) s += (at[k - j] === left) + (at[k + j - 1] === right);
    if (!best || s > best.s) best = { s, from: k, to: k };
    else if (s === best.s) best.to = k;
  }
  return best && best.s >= 13 ? mid - 6 + ((best.from + best.to) / 2) * 0.1 : null;
}

// taps: four [x, y] picture points matching TAPS.
// Sharpens the fit against the ring colours, then measures where this board's
// own rings are, because they differ by a few mm between makes (and lenses).
// lens: { centre: [x, y], long } where the full camera picture's middle and long
// side are, when img is only a crop of it.
export function calibrate(img, taps, lens = null) {
  let H = fitHomography(TAPS.map((t) => cornerMm(t.corner)), taps);
  if (!H) return null;
  // Judge colours against the white segments, so a dim room works too.
  const whites = [];
  for (let i = 1; i < 20; i += 2) {
    for (const r of [55, 75, 125, 145]) {
      const [x, y] = apply(H, polar(r, i * 18)).map(Math.round);
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const k = (y * img.width + x) * 4;
      whites.push(Math.max(img.data[k], img.data[k + 1], img.data[k + 2]));
    }
  }
  img.white = clamp(median(whites) || 235, 60, 255);
  let sharpened = false;
  for (let pass = 0; pass < 6; pass++) {
    const reach = pass ? 18 : 30; // rough taps first, then tighter
    const ring = SECTORS.map((_, i) => band(img, H, i * 18, 166, 166 - reach, 166 + reach));
    const mm = [], px = [];
    for (let i = 0; i < 20; i++) {
      const sides = [ring[(i + 19) % 20], ring[i]].filter(Boolean);
      if (!sides.length) continue;
      const edges = sides.map((b) => b[1]);
      const ang = wireAngle(img, H, i, sides.reduce((a, b) => a + (b[0] + b[1]) / 2, 0) / sides.length);
      if (ang == null) continue;
      mm.push(cornerMm(i));
      px.push(apply(H, polar(edges.reduce((a, b) => a + b) / edges.length, ang)));
    }
    if (mm.length < 12) break;
    let next = fitHomography(mm, px);
    if (!next) break;
    // Drop corners a dart or a reflection has thrown off, and fit again.
    const off = mm.map((m, i) => Math.hypot(...apply(next, m).map((v, k) => v - px[i][k])));
    const okay = Math.max(1.2, median(off) * 2.5);
    const keep = mm.map((_, i) => i).filter((i) => off[i] <= okay);
    if (keep.length >= 10 && keep.length < mm.length) next = fitHomography(keep.map((i) => mm[i]), keep.map((i) => px[i])) || next;
    H = next;
    sharpened = true;
  }

  const smooth = (list, fallback) => {
    const all = list.filter((v) => v != null);
    if (all.length < 8) return list.map(() => fallback);
    const mid = median(all);
    return list.map((_, i) => {
      const near = [-2, -1, 0, 1, 2].map((d) => list[(i + d + 20) % 20]).filter((v) => v != null && Math.abs(v - mid) < 4);
      return near.length ? median(near) : mid;
    });
  };
  const tr = SECTORS.map((_, i) => band(img, H, i * 18, 102, 84, 120));
  const db = SECTORS.map((_, i) => band(img, H, i * 18, 166, 150, 182));
  const rings = {
    trebleIn: smooth(tr.map((b) => b?.[0] ?? null), RINGS.trebleIn),
    trebleOut: smooth(tr.map((b) => b?.[1] ?? null), RINGS.trebleOut),
    doubleIn: smooth(db.map((b) => b?.[0] ?? null), RINGS.doubleIn),
    doubleOut: smooth(db.map((b) => b?.[1] ?? null), RINGS.doubleOut),
  };
  return withPose({ H, rings, bull: 6.35, outerBull: 16, sharpened, ringsRead: tr.filter(Boolean).length + db.filter(Boolean).length, width: img.width, height: img.height, lens });
}

// Work out the camera's position from the shape of the board in the picture, so
// we know which way a dart sticks out.
function withPose(cal) {
  const { H, width, height } = cal;
  const [px, py] = cal.lens?.centre || [width / 2, height / 2];
  const C = mul([1, 0, -px, 0, 1, -py, 0, 0, 1], H);
  const h1 = [C[0], C[3], C[6]], h2 = [C[1], C[4], C[7]], h3 = [C[2], C[5], C[8]];
  const long = cal.lens?.long || Math.max(width, height);
  const den = h1[2] ** 2 - h2[2] ** 2;
  const f2 = -(h1[0] ** 2 + h1[1] ** 2 - h2[0] ** 2 - h2[1] ** 2) / den;
  let f = f2 > 0 ? Math.sqrt(f2) : NaN;
  if (!(f > long * 0.45 && f < long * 2.5)) f = long * 0.75; // typical phone main camera
  const K = (v) => [v[0] / f, v[1] / f, v[2]];
  let r1 = K(h1), r2 = K(h2), t = K(h3);
  const s = 2 / (Math.hypot(...r1) + Math.hypot(...r2)) * (t[2] < 0 ? -1 : 1);
  [r1, r2, t] = [r1, r2, t].map((v) => v.map((x) => x * s));
  const r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const cam = [r1, r2, r3].map((r) => -(r[0] * t[0] + r[1] * t[1] + r[2] * t[2]));
  const side = Math.sign(cam[2]) || 1;
  // A point `out` mm in front of the board, in the picture.
  const project = (x, y, out) => {
    const p = [0, 1, 2].map((i) => r1[i] * x + r2[i] * y + r3[i] * out * side + t[i]);
    return [(f * p[0]) / p[2] + px, (f * p[1]) / p[2] + py];
  };
  const angle = (Math.atan2(Math.hypot(cam[0], cam[1]), Math.abs(cam[2])) * 180) / Math.PI;
  const Hinv = invert(H);
  // Which way a dart sticks out at a picture point, and its size there.
  const outAt = (p) => {
    const [x, y] = apply(Hinv, p);
    const q = project(x, y, 60);
    const v = [q[0] - p[0], q[1] - p[1]], l = Math.hypot(...v) || 1;
    const e = project(x, y, 165);
    // full: how long a whole dart looks from here, stretched by perspective
    return { u: [v[0] / l, v[1] / l], perMm: l / 60, full: Math.hypot(e[0] - p[0], e[1] - p[1]) };
  };
  const pxPerMm = Math.abs(apply(H, [0, 85])[1] - apply(H, [0, -85])[1]) / 170;
  return { ...cal, Hinv, project, outAt, pxPerMm, angle, cameraMm: [cam[0], cam[1], Math.abs(cam[2])] };
}

// The phone gets nudged: by the tap that starts a visit, a dart thumping in, a
// floorboard. Find the board again from where it was a moment ago.
// Returns { cal, by, found }: by is how far it moved, in px.
export function realign(img, cal) {
  const at = TAPS.map((t) => apply(cal.H, cornerMm(t.corner)));
  const c = calibrate(img, at, cal.lens);
  if (!c || !c.sharpened || c.ringsRead < 24) return { cal, by: 0, found: false };
  const by = Math.max(...TAPS.map((t, i) => Math.hypot(...apply(c.H, cornerMm(t.corner)).map((v, k) => v - at[i][k]))));
  // The rings were measured on an empty board, so keep those sizes.
  return { cal: { ...c, rings: cal.rings, bull: cal.bull, outerBull: cal.outerBull }, by, found: true };
}

// Redraw a picture taken at calibration `from` as if it was taken at `to`.
export function shift(img, from, to) {
  const { width: w, height: h, data: a } = img;
  const out = new Uint8ClampedArray(a.length);
  const M = mul(from.H, to.Hinv);
  for (let y = 0, j = 0; y < h; y++) {
    for (let x = 0; x < w; x++, j += 4) {
      const z = M[6] * x + M[7] * y + M[8];
      const sx = clamp((M[0] * x + M[1] * y + M[2]) / z, 0, w - 1.001), sy = clamp((M[3] * x + M[4] * y + M[5]) / z, 0, h - 1.001);
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i = (y0 * w + x0) * 4, k = i + w * 4;
      for (let c = 0; c < 3; c++) out[j + c] = (a[i + c] * (1 - fx) + a[i + 4 + c] * fx) * (1 - fy) + (a[k + c] * (1 - fx) + a[k + 4 + c] * fx) * fy;
      out[j + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

// The part of the picture a dart in the board can show up in. Anything else
// (people walking past, curtains, the light) is ignored.
export function region(cal) {
  if (cal.area) return cal.area;
  const pts = [];
  for (let a = 0; a < 360; a += 12) {
    const [x, y] = polar(196, a);
    pts.push(cal.project(x, y, 0), cal.project(x * 0.94, y * 0.94, 145));
  }
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const chain = (list) => {
    const c = [];
    for (const p of list) {
      while (c.length > 1 && turn(c[c.length - 2], c[c.length - 1], p) <= 0) c.pop();
      c.push(p);
    }
    return c.slice(0, -1);
  };
  const hull = [...chain(pts), ...chain([...pts].reverse())];
  const { width: w, height: h } = cal;
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let lo = Infinity, hi = -Infinity;
    hull.forEach((p, i) => {
      const q = hull[(i + 1) % hull.length];
      if ((p[1] <= y && q[1] > y) || (q[1] <= y && p[1] > y)) {
        const x = p[0] + ((y - p[1]) / (q[1] - p[1])) * (q[0] - p[0]);
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
    });
    if (hi > lo) m.fill(1, y * w + clamp(Math.ceil(lo), 0, w), y * w + clamp(Math.floor(hi) + 1, 0, w));
  }
  return (cal.area = m);
}

// ---------------------------------------------------------------- scoring

// mm position to a dart, plus how far it is from the nearest wire that matters.
export function scoreAt(cal, [x, y]) {
  const r = Math.hypot(x, y);
  if (r <= cal.bull) return { dart: makeDart(25, 2), wire: cal.bull - r };
  if (r <= cal.outerBull) return { dart: makeDart(25, 1), wire: Math.min(r - cal.bull, cal.outerBull - r) };
  const deg = ((Math.atan2(x, -y) * 180) / Math.PI + 360 + 9) % 360;
  const i = Math.floor(deg / 18) % 20;
  const e = { ti: cal.rings.trebleIn[i], to: cal.rings.trebleOut[i], di: cal.rings.doubleIn[i], do: cal.rings.doubleOut[i] };
  const ring = Math.min(...[cal.outerBull, e.ti, e.to, e.di, e.do].map((v) => Math.abs(r - v)));
  if (r > e.do) return { dart: MISS, wire: r - e.do };
  const off = deg % 18;
  const wire = Math.min(ring, r * Math.sin(rad(Math.min(off, 18 - off))));
  const mult = r > e.ti && r <= e.to ? 3 : r > e.di ? 2 : 1;
  return { dart: makeDart(SECTORS[i], mult), wire };
}

// ---------------------------------------------------------------- finding a dart

// How much brighter each patch of the picture got, for light that changes
// unevenly (someone standing by the board, a door opening). Each patch takes the
// middle value of a wide area, so a dart can't sway it.
// Bright and dark parts are measured apart: cameras squash highlights.
const BRIGHT = 105;
function lighting(ref, cur, bright) {
  const { width: w, height: h, data: a } = ref, b = cur.data;
  const G = 40, gw = Math.ceil(w / G), gh = Math.ceil(h / G);
  const raw = [0, 1, 2].map(() => new Float32Array(gw * gh).fill(NaN));
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const q = [[], [], []];
      for (let y = gy * G + 1; y < Math.min(h, gy * G + G); y += 4) {
        for (let x = gx * G + 1; x < Math.min(w, gx * G + G); x += 4) {
          const i = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) if (bright ? a[i + c] > BRIGHT : a[i + c] > 20 && a[i + c] <= BRIGHT) q[c].push((b[i + c] + 4) / (a[i + c] + 4));
        }
      }
      for (let c = 0; c < 3; c++) if (q[c].length >= 12) raw[c][gy * gw + gx] = median(q[c]);
    }
  }
  const grid = raw.map((g) => {
    const all = median([...g].filter((v) => v === v)) || 1;
    const o = new Float32Array(g.length);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const q = [];
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const v = y + dy >= 0 && y + dy < gh && x + dx >= 0 && x + dx < gw ? g[(y + dy) * gw + x + dx] : NaN;
          if (v === v) q.push(v);
        }
        o[y * gw + x] = clamp(q.length > 4 ? median(q) : all, 0.4, 2.5);
      }
    }
    return o;
  });
  return { grid, gw, gh, G };
}

// What changed between two pictures: d is how much (0 to 255), shade marks
// pixels that only got evenly darker or lighter, as a shadow does.
function difference(ref, cur, area) {
  const { width: w, height: h, data: a } = ref, b = cur.data;
  const { grid: dim, gw, gh, G } = lighting(ref, cur, false);
  const { grid: lit } = lighting(ref, cur, true);
  const d = new Uint8Array(w * h), shade = new Uint8Array(w * h);
  const gain = [0, 0, 0], gainLit = [0, 0, 0];
  const at = (g, k, fx, fy) => (g[k] * (1 - fx) + g[k + 1] * fx) * (1 - fy) + (g[k + gw] * (1 - fx) + g[k + gw + 1] * fx) * fy;
  for (let y = 1; y < h - 1; y++) {
    const gy = clamp(y / G - 0.5, 0, gh - 1.001), y0 = gy | 0, fy = gy - y0;
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (area && !area[i]) continue;
      if ((x & 3) === 1 || !gain[0]) {
        const gx = clamp(x / G - 0.5, 0, gw - 1.001), x0 = gx | 0, fx = gx - x0, k = y0 * gw + x0;
        for (let c = 0; c < 3; c++) (gain[c] = at(dim[c], k, fx, fy)), (gainLit[c] = at(lit[c], k, fx, fy));
      }
      const j = i * 4;
      let m = 0, lo = 9, hi = 0;
      for (let c = 0; c < 3; c++) {
        const now = b[j + c], q = j + c, r = w * 4;
        const g = a[q] > BRIGHT ? gainLit[c] : gain[c];
        // Anything between a pixel's own neighbours is just an edge that moved a hair.
        const n = [a[q], a[q - 4], a[q + 4], a[q - r], a[q + r]];
        let min = n[0], max = n[0];
        for (let t = 1; t < 5; t++) {
          if (n[t] < min) min = n[t];
          if (n[t] > max) max = n[t];
        }
        const bot = Math.min(min * g, 250), top = max * g;
        const v = now < bot ? bot - now : now > top ? now - top : 0;
        if (v > m) m = v;
        const e = (now + 4) / (a[q] * g + 4);
        if (e < lo) lo = e;
        if (e > hi) hi = e;
      }
      d[i] = Math.min(255, m);
      if (hi - lo < 0.1 && ((lo > 0.38 && hi < 0.97) || (lo > 1.03 && hi < 1.5))) shade[i] = 1;
    }
  }
  return { d, shade };
}

function blur3(src, w, h) {
  const out = new Uint8Array(src.length);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      out[i] = (src[i - w - 1] + src[i - w + 1] + src[i + w - 1] + src[i + w + 1] + 2 * (src[i - w] + src[i + w] + src[i - 1] + src[i + 1]) + 4 * src[i]) >> 4;
    }
  }
  return out;
}

// The longest solid line of change that points the way a dart sticks out.
// Looking for the whole line (point, barrel, stem, flight) copes with barrels
// that nearly vanish against a black segment. Works at half size for speed.
function bestLine(ev, w, h, cal, box, before) {
  const hw = w >> 1, hh = h >> 1;
  const half = new Float32Array(hw * hh);
  for (let y = 0; y < hh; y++) {
    for (let x = 0; x < hw; x++) {
      const i = y * 2 * w + x * 2;
      const v = (ev[i] + ev[i + 1] + ev[i + w] + ev[i + w + 1]) / 4;
      // Behind a dart that's already there, seeing no change means nothing.
      half[y * hw + x] = before && before[i] ? Math.max(-0.06, v - 0.42) : v - 0.42;
    }
  }
  const [x0, y0, x1, y1] = box.map((v) => v / 2);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, reach = Math.hypot(x1 - x0, y1 - y0) / 2;
  let best = null;
  for (let deg = 0; deg < 360; deg += 3) {
    const ux = Math.cos(rad(deg)), uy = Math.sin(rad(deg));
    // Skip directions no dart in this area could point.
    const mid = cal.outAt([cx * 2, cy * 2]);
    if (reach < 60 && ux * mid.u[0] + uy * mid.u[1] < 0.2) continue;
    for (let off = -reach; off <= reach; off += 1) {
      let run = 0, from = 0;
      const ox = cx - uy * off, oy = cy + ux * off;
      for (let t = -reach; t <= reach; t += 1) {
        const x = (ox + ux * t) | 0, y = (oy + uy * t) | 0;
        const v = x >= 0 && y >= 0 && x < hw && y < hh ? half[y * hw + x] : -0.42;
        if (run <= 0) (run = 0), (from = t);
        run += v;
        if (run > 6 && (!best || run > best.run)) {
          const a = [(ox + ux * from) * 2, (oy + uy * from) * 2];
          const at = cal.outAt(a);
          if (ux * at.u[0] + uy * at.u[1] > 0.8 && (t - from) * 2 < at.full * 1.15) best = { run, a, u: [ux, uy], len: (t - from) * 2 };
        }
      }
    }
  }
  return best;
}

// Compare the picture before and after. Returns one of
//   { kind: "none" }                      nothing worth looking at
//   { kind: "big", share }                a hand, a person, or the camera moved
//   { kind: "dart", tip, mm, dart, wire, sure, why, tail }
// before: optional mask of darts already in the board (from dartMask).
// others: those darts' own readings, [{ tip, tail }].
// usual: how long these darts normally measure (the `length` of clear readings).
export function findDart(ref, cur, cal, before = null, others = [], usual = 0) {
  const w = ref.width, h = ref.height;
  const area = region(cal);
  const { d: raw, shade } = difference(ref, cur, area);
  const d = blur3(raw, w, h);
  const sample = [];
  for (let i = 0; i < d.length; i += 53) if (area[i]) sample.push(d[i]);
  const noise = clamp(median(sample), 1, 15);
  const limit = clamp(noise * 3 + 8, 14, 50);

  // How dart-like each pixel's change is, 0 to 1.
  const ev = new Float32Array(w * h);
  const box = [w, h, 0, 0];
  let changed = 0;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i++) {
      if (d[i] <= limit * 0.6) continue;
      ev[i] = Math.min(1, (d[i] - limit * 0.6) / limit) * (shade[i] ? 0.45 : 1);
      if (d[i] > limit && !shade[i]) {
        changed++;
        if (x < box[0]) box[0] = x;
        if (y < box[1]) box[1] = y;
        if (x > box[2]) box[2] = x;
        if (y > box[3]) box[3] = y;
      }
    }
  }
  const px = cal.pxPerMm;
  const boardArea = Math.PI * (170 * px) ** 2;
  if (changed > boardArea * 0.22) return { kind: "big", share: changed / boardArea };
  if (changed < 60 * px * px) return { kind: "none", area: changed };

  const line = bestLine(ev, w, h, cal, box, before);
  if (!line) return { kind: "none", area: changed };
  let o = line.a, u = line.u;
  const per = cal.outAt(o).perMm;

  // Centre the line on the slim parts (point, barrel, stem) between two
  // distances along it. The flight is wide and rarely symmetrical in the
  // picture, so it would pull the line off. Shadowed pixels count: a grey
  // barrel over a cream segment looks just like a shadow.
  const centreLine = (from, to, half) => {
    const n = [-u[1], u[0]];
    let S = 0, Sx = 0, Sy = 0, Sxx = 0, Sxy = 0, rows = 0;
    for (let s = from; s < to; s += 1.5) {
      let m = 0, mc = 0;
      for (let c = -half; c <= half; c++) {
        const x = Math.round(o[0] + u[0] * s + n[0] * c), y = Math.round(o[1] + u[1] * s + n[1] * c);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = y * w + x;
        const v = clamp((d[i] - limit * 0.6) / limit, 0, 1) * (shade[i] ? 0.75 : 1);
        m += v;
        mc += v * c;
      }
      if (m < 1 || m > half * 1.6) continue; // nothing here, or it's the flight
      const wt = Math.min(m, 3);
      const c = mc / m;
      S += wt; Sx += wt * s; Sy += wt * c; Sxx += wt * s * s; Sxy += wt * s * c;
      rows++;
    }
    const den = S * Sxx - Sx * Sx;
    if (rows < 8 || den < 1e-6) return;
    const m = clamp((S * Sxy - Sx * Sy) / den, -0.15, 0.15), q = clamp((Sy - m * Sx) / S, -half, half);
    o = [o[0] + n[0] * q, o[1] + n[1] * q];
    const l = Math.hypot(1, m);
    u = [(u[0] + n[0] * m) / l, (u[1] + n[1] * m) / l];
  };

  // Follow the line towards the board until the change stops: that's the tip.
  const follow = (side) => {
    const n = [-u[1], u[0]];
    const lit = (s) => {
      for (let k = -side; k <= side; k++) {
        const x = Math.round(o[0] + u[0] * s + n[0] * k), y = Math.round(o[1] + u[1] * s + n[1] * k);
        if (x > 0 && y > 0 && x < w && y < h && d[y * w + x] > limit * 0.85) return true;
      }
      return false;
    };
    const maxGap = Math.max(4, 3 * px);
    let end = 0, gap = 0;
    for (let s = 12 * per; s > -45 * per; s -= 0.5) {
      if (lit(s)) (end = s), (gap = 0);
      else if ((gap += 0.5) > maxGap && s < 0) break;
    }
    return end;
  };

  centreLine(0, Math.min(line.len, 105 * per), 7 * px);
  centreLine(0, Math.min(line.len, 105 * per), 7 * px);
  let tipS = follow(Math.round(2.2 * px));
  for (const half of [6, 5, 4.5]) {
    centreLine(tipS + 1, tipS + 80 * per, half * px);
    tipS = follow(Math.max(1, Math.round(1.4 * px)));
  }
  tipS = follow(Math.max(1, Math.round(0.8 * px)));
  const n = [-u[1], u[0]];

  // A steel point can all but vanish over a red or green ring. Averaged along
  // its length it still stands out from what's either side, so look past where
  // the clear part ended.
  const strip = (s, c) => {
    let v = 0, m = 0;
    for (let k = -4; k <= 4; k++) {
      const x = Math.round(o[0] + u[0] * (s + k) + n[0] * c), y = Math.round(o[1] + u[1] * (s + k) + n[1] * c);
      if (x > 0 && y > 0 && x < w && y < h) (v += d[y * w + x]), m++;
    }
    return m ? v / m : 0;
  };
  const faint = (s) => {
    let on = 0;
    for (let c = -2; c <= 2; c++) on = Math.max(on, strip(s, c));
    const off = median([-8, -7, -6, -5, 5, 6, 7, 8].map((c) => strip(s, c)));
    return on > off + Math.max(3, noise * 1.2) && on > off * 1.8;
  };
  let faintEnd = tipS, quiet = 0;
  for (let s = tipS - 4; s > tipS - 38 * per; s -= 1) {
    if (faint(s)) (faintEnd = s), (quiet = 0);
    else if (++quiet > 5 * px) break;
  }
  if (faintEnd < tipS - 5) tipS = faintEnd - 2; // the averaging window reaches 4px past the tip
  let tip = [o[0] + u[0] * (tipS + 1.6), o[1] + u[1] * (tipS + 1.6)];
  const tail = [o[0] + u[0] * line.len, o[1] + u[1] * line.len];
  const lengthAt = (p) => (((tail[0] - p[0]) * u[0] + (tail[1] - p[1]) * u[1]) / cal.outAt(p).full) * 165;

  // Does the visible part stop right where an earlier dart is?
  const covered = others.some((q) => {
    if (!q.tip) return false;
    const v = [q.tail[0] - q.tip[0], q.tail[1] - q.tip[1]], l = Math.hypot(...v) || 1;
    const p = [tip[0] - u[0] * 2 * px - q.tip[0], tip[1] - u[1] * 2 * px - q.tip[1]];
    const s = (p[0] * v[0] + p[1] * v[1]) / l;
    return s > 0 && s < l * 1.05 && Math.abs(p[0] * v[1] - p[1] * v[0]) / l < (s > l * 0.6 ? 20 : 6) * px;
  });
  // Darts in a set are all the same length, so work out where the tip must be.
  let worked = false;
  if (covered && usual && lengthAt(tip) < usual - 15) {
    for (let k = 0; k < 120 * px && lengthAt(tip) < usual; k++) tip = [tip[0] - u[0], tip[1] - u[1]];
    worked = true;
  }
  const mm = apply(cal.Hinv, tip);
  const { dart, wire } = scoreAt(cal, mm);
  if (Math.hypot(...mm) > 240) return { kind: "none", area: changed };

  // Is it really a dart? Most of the change has to sit along the line, and there
  // has to be a slim part between the tip and the flight.
  let along = 0, all = 0, slim = 0;
  for (let y = Math.max(0, box[1]); y <= box[3]; y += 2) {
    for (let x = Math.max(0, box[0]); x <= box[2]; x += 2) {
      const i = y * w + x;
      if (d[i] <= limit || shade[i] || !area[i]) continue;
      all++;
      const s = (x - o[0]) * u[0] + (y - o[1]) * u[1], c = Math.abs(-(x - o[0]) * u[1] + (y - o[1]) * u[0]);
      if (s > tipS - 6 * px && s < line.len + 25 * px && c < 26 * px) along++;
    }
  }
  const at = cal.outAt(tip);
  const mm1 = at.full / 165;
  for (let s = tipS + 4 * mm1; s < tipS + 95 * mm1; s += 1) {
    let on = 0;
    for (let c = -9 * px; c <= 9 * px; c++) {
      const x = Math.round(o[0] + u[0] * s + n[0] * c), y = Math.round(o[1] + u[1] * s + n[1] * c);
      if (x >= 0 && y >= 0 && x < w && y < h && d[y * w + x] > limit) on++;
    }
    if (on > 0 && on < 11 * px) slim++;
  }
  const share = along / Math.max(1, all);
  slim /= mm1;
  if (share < 0.42 || slim < 18) return { kind: "none", area: changed, ghost: true };

  // Anything that makes the answer doubtful.
  const why = [];
  const lean = Math.acos(clamp(u[0] * at.u[0] + u[1] * at.u[1], -1, 1)) * (180 / Math.PI);
  const length = lengthAt(tip);
  if (wire < 1.8) why.push("close to a wire");
  if (lean > 30) why.push("odd angle");
  if (length < 85) why.push("only part of the dart is visible");
  if (dart.seg === 0 && Math.hypot(...mm) < 190) why.push("just outside the doubles");
  if (worked) why.push("tip is hidden, so this is worked out from the dart's length");
  else if (covered) why.push("tip may be behind another dart");
  return { kind: "dart", tip, mm, dart, wire, length, share, slim, sure: !why.length, why, tail, worked, area: changed };
}

// Everything standing in the board now, compared with the empty board.
export function dartMask(empty, cur, cal) {
  const { d, shade } = difference(empty, cur, region(cal));
  const b = blur3(d, empty.width, empty.height);
  const m = new Uint8Array(b.length);
  let area = 0;
  for (let i = 0; i < b.length; i++) if (b[i] > 28 && !shade[i]) (m[i] = 1), area++;
  return { mask: m, area };
}
