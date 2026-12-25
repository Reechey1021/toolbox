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
const BARREL_MM = 4.8; // thinner than this along its middle isn't a dart (real ones measure 6.5 and up)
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

// How well the board's pattern (red, green, black, white) matches the picture
// under a mapping, 0 to 1. Works from far further off than the wire-by-wire fit.
function matches(img, H) {
  let good = 0, all = 0;
  const lum = (p) => {
    const x = Math.round(p[0]), y = Math.round(p[1]);
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return -1;
    const k = (y * img.width + x) * 4;
    return Math.max(img.data[k], img.data[k + 1], img.data[k + 2]);
  };
  for (let i = 0; i < 20; i++) {
    const want = i % 2 ? 2 : 1;
    for (const da of [-7, -3.5, 0, 3.5, 7]) {
      const at = (r) => apply(H, polar(r, i * 18 + da));
      for (const r of [98, 103, 162, 168]) (all += 1), (good += ringColour(img, at(r)) === want ? 1 : 0);
      for (const r of [60, 85, 120, 145]) {
        const p = at(r), v = lum(p);
        all += 0.5;
        if (v >= 0 && !ringColour(img, p) && v > img.white * 0.5 === (i % 2 === 1)) good += 0.5;
      }
      for (const r of [178, 184]) (all += 0.5), (good += lum(at(r)) >= 0 && lum(at(r)) < img.white * 0.5 && !ringColour(img, at(r)) ? 0.5 : 0);
    }
  }
  return good / all;
}

// How well four points fit the picture as they are, 0 to 1.
export function matchScore(img, taps) {
  const H = fitHomography(TAPS.map((t) => cornerMm(t.corner)), taps);
  if (!H) return 0;
  img.white = img.white || 235;
  return matches(img, H);
}

// Slide four rough points until the board's pattern fits. Returns { taps, score }.
export function snap(img, taps) {
  const corners = TAPS.map((t) => cornerMm(t.corner));
  const fit = (p) => fitHomography(corners, p);
  const size = Math.hypot(taps[0][0] - taps[2][0], taps[0][1] - taps[2][1]);
  const start = fit(taps);
  if (!start || size < 40) return { taps, score: 0 };
  // White level: the brighter half of what's inside the board.
  const inside = [];
  for (let i = 0; i < 20; i++) {
    for (const r of [55, 75, 125, 145]) {
      const [x, y] = apply(start, polar(r, i * 18)).map(Math.round);
      if (x >= 0 && y >= 0 && x < img.width && y < img.height) inside.push(Math.max(...[0, 1, 2].map((c) => img.data[(y * img.width + x) * 4 + c])));
    }
  }
  inside.sort((a, b) => a - b);
  img.white = clamp(inside[(inside.length * 0.8) | 0] || 235, 60, 255);
  let best = taps.map((p) => [...p]), score = matches(img, start);
  const attempt = (p) => {
    const H = fit(p);
    const s = H ? matches(img, H) : 0;
    if (s > score + 1e-9) return (best = p), (score = s), true;
    return false;
  };
  for (let step = size * 0.05; step > size * 0.0015; step *= 0.6) {
    for (let pass = 0; pass < 6; pass++) {
      let better = false;
      for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step], [step, step], [-step, -step], [step, -step], [-step, step]]) {
        // the whole board, pairs of points, then one at a time
        for (const set of [[0, 1, 2, 3], [0, 1], [1, 2], [2, 3], [3, 0], [0], [1], [2], [3]]) {
          if (attempt(best.map((p, i) => (set.includes(i) ? [p[0] + dx, p[1] + dy] : p)))) better = true;
        }
      }
      if (!better) break;
    }
  }
  return { taps: best, score };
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
  region(to);
  const [bx0, by0, bx1, by1] = to.box; // nothing outside it is ever looked at
  for (let y = Math.max(0, by0 - 3); y <= Math.min(h - 1, by1 + 3); y++) {
    for (let x = Math.max(0, bx0 - 3), j = (y * w + x) * 4; x <= Math.min(w - 1, bx1 + 3); x++, j += 4) {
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
  const xs = hull.map((p) => p[0]), ys = hull.map((p) => p[1]);
  cal.box = [clamp(Math.floor(Math.min(...xs)), 1, w - 2), clamp(Math.floor(Math.min(...ys)), 1, h - 2), clamp(Math.ceil(Math.max(...xs)), 1, w - 2), clamp(Math.ceil(Math.max(...ys)), 1, h - 2)];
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
const PATCH = 44;
function lighting(ref, cur, [bx0, by0, bx1, by1]) {
  const { width: w, height: h, data: a } = ref, b = cur.data;
  const gw = Math.ceil(w / PATCH) + 1, gh = Math.ceil(h / PATCH) + 1;
  const raw = Array.from({ length: 6 }, () => new Float32Array(gw * gh).fill(NaN)); // dark r g b, bright r g b
  const q = Array.from({ length: 6 }, () => new Float32Array(128));
  const n = new Int32Array(6);
  for (let gy = (by0 / PATCH) | 0; gy * PATCH <= by1; gy++) {
    for (let gx = (bx0 / PATCH) | 0; gx * PATCH <= bx1; gx++) {
      n.fill(0);
      for (let y = gy * PATCH + 2; y < Math.min(h, gy * PATCH + PATCH); y += 5) {
        for (let x = gx * PATCH + 2; x < Math.min(w, gx * PATCH + PATCH); x += 5) {
          const i = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) {
            const v = a[i + c];
            if (v <= 20) continue;
            const k = v > BRIGHT ? c + 3 : c;
            q[k][n[k]++] = (b[i + c] + 4) / (v + 4);
          }
        }
      }
      for (let k = 0; k < 6; k++) if (n[k] >= 8) raw[k][gy * gw + gx] = q[k].subarray(0, n[k]).sort()[n[k] >> 1];
    }
  }
  const near = new Float32Array(25);
  const grids = raw.map((g) => {
    const known = g.filter((v) => v === v).sort();
    const all = known.length ? known[known.length >> 1] : 1;
    const o = new Float32Array(g.length);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        let m = 0;
        for (let yy = Math.max(0, y - 2); yy <= Math.min(gh - 1, y + 2); yy++) {
          for (let xx = Math.max(0, x - 2); xx <= Math.min(gw - 1, x + 2); xx++) {
            const v = g[yy * gw + xx];
            if (v === v) near[m++] = v;
          }
        }
        o[y * gw + x] = clamp(m > 4 ? near.subarray(0, m).sort()[m >> 1] : all, 0.4, 2.5);
      }
    }
    return o;
  });
  return { grids, gw, gh };
}

// What changed between two pictures: d is how much (0 to 255), shade marks
// pixels that only got evenly darker or lighter, as a shadow does.
function difference(ref, cur, cal, step = 1, only = null) {
  const area = region(cal), box = only || cal.box;
  const { width: w, height: h, data: a } = ref, b = cur.data;
  // The light is judged over a wider area than the box, so a dart can't sway it.
  const wide = only ? [Math.max(cal.box[0], box[0] - 120), Math.max(cal.box[1], box[1] - 120), Math.min(cal.box[2], box[2] + 120), Math.min(cal.box[3], box[3] + 120)] : box;
  const { grids, gw, gh } = lighting(ref, cur, wide);
  const d = new Uint8Array(w * h), shade = new Uint8Array(w * h);
  const gain = new Float32Array(6);
  const r = w * 4;
  for (let y = box[1]; y <= box[3]; y += step) {
    const gy = clamp(y / PATCH - 0.5, 0, gh - 1.001), y0 = gy | 0, fy = gy - y0;
    let since = 4;
    for (let x = box[0], i = y * w + x; x <= box[2]; x++, i++) {
      if (!area[i]) continue;
      if (++since > 4) {
        since = 1;
        const gx = clamp(x / PATCH - 0.5, 0, gw - 1.001), x0 = gx | 0, fx = gx - x0, k = y0 * gw + x0;
        const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
        for (let c = 0; c < 6; c++) {
          const g = grids[c];
          gain[c] = g[k] * w00 + g[k + 1] * w01 + g[k + gw] * w10 + g[k + gw + 1] * w11;
        }
      }
      let m = 0, lo = 9, hi = 0;
      for (let c = 0, q = i * 4; c < 3; c++, q++) {
        const was = a[q], now = b[q];
        const g = was > BRIGHT ? gain[c + 3] : gain[c];
        // Anything between a pixel's own neighbours is just an edge that moved a hair.
        let min = was, max = was, t = a[q - 4];
        if (t < min) min = t; else if (t > max) max = t;
        t = a[q + 4];
        if (t < min) min = t; else if (t > max) max = t;
        t = a[q - r];
        if (t < min) min = t; else if (t > max) max = t;
        t = a[q + r];
        if (t < min) min = t; else if (t > max) max = t;
        let bot = min * g;
        if (bot > 250) bot = 250;
        const top = max * g;
        const v = now < bot ? bot - now : now > top ? now - top : 0;
        if (v > m) m = v;
        const e = (now + 4) / (was * g + 4);
        if (e < lo) lo = e;
        if (e > hi) hi = e;
      }
      d[i] = m > 255 ? 255 : m;
      if (hi - lo < 0.1 && ((lo > 0.38 && hi < 0.97) || (lo > 1.03 && hi < 1.5))) shade[i] = 1;
    }
  }
  return { d, shade };
}

function blur3(src, w, h, [x0, y0, x1, y1]) {
  const out = new Uint8Array(src.length);
  for (let y = Math.max(1, y0); y <= Math.min(h - 2, y1); y++) {
    for (let x = Math.max(1, x0), i = y * w + x; x <= Math.min(w - 2, x1); x++, i++) {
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
  // The ways darts stick out around here; skip any direction far from them all.
  const ways = [[cx, cy], [x0, y0], [x1, y0], [x0, y1], [x1, y1]].map((p) => cal.outAt([p[0] * 2, p[1] * 2]).u);
  for (let deg = 0; deg < 360; deg += 3) {
    const ux = Math.cos(rad(deg)), uy = Math.sin(rad(deg));
    if (!ways.some((v) => ux * v[0] + uy * v[1] > 0.72)) continue;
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
//   { kind: "darts", darts, left }        every new dart, the clearest first
// Each dart is { tip, tail, mm, dart, wire, length, sure, why }.
// left: mm2 of change none of them explain.
// options.before: mask of darts already in the board (from dartMask).
// options.others: those darts' own readings, [{ tip, tail }].
// options.usual:  how long these darts normally measure.
// options.max:    how many darts there could be.
// options.ignore: { data, w, h } a small mask of what's moving right now (an arm,
//                 a shadow): nothing is read from there.
// options.focus:  [x0, y0, x1, y1] from 0 to 1, the part of the picture that changed.
export function findDarts(ref, cur, cal, { before = null, others = [], usual = 0, max = 3, ignore = null, focus = null } = {}) {
  const w = ref.width, h = ref.height;
  const area = region(cal);
  // Only look where something changed, with plenty of room round it.
  const near = focus && [Math.max(cal.box[0], Math.floor(focus[0] * w)), Math.max(cal.box[1], Math.floor(focus[1] * h)), Math.min(cal.box[2], Math.ceil(focus[2] * w)), Math.min(cal.box[3], Math.ceil(focus[3] * h))];
  const box = near && near[2] - near[0] > 60 && near[3] - near[1] > 60 ? near : cal.box;
  const { d: raw, shade } = difference(ref, cur, cal, 1, box === cal.box ? null : box);
  const d = blur3(raw, w, h, box);
  let hidden = before;
  if (ignore) {
    hidden = before ? before.slice() : new Uint8Array(w * h);
    for (let y = box[1]; y <= box[3]; y++) {
      const row = Math.min(ignore.h - 1, ((y * ignore.h) / h) | 0) * ignore.w;
      for (let x = box[0], i = y * w + x; x <= box[2]; x++, i++) if (ignore.data[row + (((x * ignore.w) / w) | 0)]) (d[i] = 0), (hidden[i] = 1);
    }
  }
  const sample = [];
  for (let y = box[1]; y <= box[3]; y += 7) for (let x = box[0], i = y * w + x; x <= box[2]; x += 7, i += 7) if (area[i]) sample.push(d[i]);
  const noise = clamp(median(sample) || 1, 1, 15);
  const limit = clamp(noise * 3 + 8, 14, 50);

  // How dart-like each pixel's change is, 0 to 1.
  const ev = new Float32Array(w * h);
  let changed = 0;
  for (let y = box[1]; y <= box[3]; y++) {
    for (let x = box[0], i = y * w + x; x <= box[2]; x++, i++) {
      if (d[i] <= limit * 0.6) continue;
      ev[i] = Math.min(1, (d[i] - limit * 0.6) / limit) * (shade[i] ? 0.45 : 1);
      if (d[i] > limit && !shade[i]) changed++;
    }
  }
  const px = cal.pxPerMm, px2 = px * px;
  const boardArea = Math.PI * (170 * px) ** 2;
  if (changed > boardArea * 0.3) return { kind: "big", share: changed / boardArea };

  const work = { w, h, within: box, d, shade, ev, limit, noise, before: ignore ? hidden : before ? before.slice() : new Uint8Array(w * h) };
  const darts = [];
  let left = changed;
  for (let tries = 0; tries < max + 4 && darts.length < max && left > 60 * px2; tries++) {
    const hit = oneDart(work, cal, [...others, ...darts], usual);
    if (!hit) break;
    const taken = takeOut(work, hit, cal);
    // Some wires happen to run the way darts stick out, and show up as a long thin
    // line when the phone trembles. A barrel is much thicker than a wire.
    if (hit.thick < BARREL_MM && hit.slim >= 18) continue;
    // What's left of a flight or a shadow isn't a second dart.
    if (hit.slim < 18 || taken < (darts.length ? 200 : 60) * px2 || (darts.length && (hit.slim < 32 || hit.length < 75))) break;
    // A stub that barely shows is an edge or a reflection.
    if (hit.bold < Math.max(limit * 1.5, darts.length ? darts[0].bold * 0.3 : 0) && hit.length < 100) break;
    left -= taken;
    hit.area = taken;
    darts.push(hit);
  }
  // Darts explain most of what changed; light and shadows don't. In bad light
  // there's a lot of other change, so then it has to be dart-shaped end to end.
  if (1 - left / changed < 0.42) {
    const real = darts.filter((q) => q.slim >= 62 && q.bold > Math.max(limit * 1.5, (cur.white || 235) * 0.13) && q.length > 115 && q.length < 200 && (!usual || Math.abs(q.length - usual) < 35));
    darts.splice(0, darts.length, ...real);
  }
  if (!darts.length) return { kind: "none", area: changed, left: left / px2 };
  return { kind: "darts", darts, area: changed, left: left / px2 };
}

// The single-dart version, for tests and simple uses.
export function findDart(ref, cur, cal, before = null, others = [], usual = 0) {
  const r = findDarts(ref, cur, cal, { before, others, usual, max: 1 });
  return r.kind === "darts" ? { kind: "dart", ...r.darts[0] } : r;
}

// Rub a found dart out of the picture, so the next one can be looked for.
// Returns how much change it accounted for, in px.
function takeOut({ w, h, d, shade, ev, limit, before }, hit, cal) {
  const { tip, tail } = hit, px = cal.pxPerMm;
  const L = Math.hypot(tail[0] - tip[0], tail[1] - tip[1]) || 1;
  const u = [(tail[0] - tip[0]) / L, (tail[1] - tip[1]) / L];
  const stretch = Math.max(1, cal.outAt(tip).full / 165 / cal.outAt(tip).perMm);
  const reach = 30 * px * stretch;
  let taken = 0;
  const x0 = clamp(Math.floor(Math.min(tip[0], tail[0]) - reach), 0, w - 1), x1 = clamp(Math.ceil(Math.max(tip[0], tail[0]) + reach), 0, w - 1);
  const y0 = clamp(Math.floor(Math.min(tip[1], tail[1]) - reach), 0, h - 1), y1 = clamp(Math.ceil(Math.max(tip[1], tail[1]) + reach), 0, h - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const s = (x - tip[0]) * u[0] + (y - tip[1]) * u[1], c = Math.abs(-(x - tip[0]) * u[1] + (y - tip[1]) * u[0]);
      const wide = s < L * 0.62 ? 6.5 * px : 23 * px * stretch;
      if (s < -5 * px || s > L + 14 * px || c > wide) continue;
      const i = y * w + x;
      if (d[i] > limit && !shade[i]) taken++;
      ev[i] = 0;
      d[i] = 0;
      before[i] = 1;
    }
  }
  return taken;
}

// The clearest dart in what changed, or null.
function oneDart({ w, h, within, d, shade, ev, limit, noise, before }, cal, others, usual) {
  const px = cal.pxPerMm;
  const box = [w, h, 0, 0];
  for (let y = within[1]; y <= within[3]; y++) {
    for (let x = within[0], i = y * w + x; x <= within[2]; x++, i++) {
      if (d[i] <= limit || shade[i]) continue;
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
  }
  if (box[2] <= box[0]) return null;
  const line = bestLine(ev, w, h, cal, box, before);
  if (!line) return null;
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
  if (Math.hypot(...mm) > 240) return null;

  // Is it really a dart? There has to be a slim part between tip and flight.
  const at = cal.outAt(tip);
  const mm1 = at.full / 165;
  let slim = 0;
  const strength = []; // how strong the change is along the middle
  const girth = []; // and how wide
  for (let s = tipS + 4 * mm1; s < tipS + 95 * mm1; s += 1) {
    let on = 0, top = 0;
    for (let c = -9 * px; c <= 9 * px; c++) {
      const x = Math.round(o[0] + u[0] * s + n[0] * c), y = Math.round(o[1] + u[1] * s + n[1] * c);
      if (x >= 0 && y >= 0 && x < w && y < h && d[y * w + x] > limit) on++;
      if (Math.abs(c) <= 2 * px && x >= 0 && y >= 0 && x < w && y < h) top = Math.max(top, d[y * w + x]);
    }
    if (on > 0 && on < 11 * px) slim++, strength.push(top), girth.push(on / px);
  }
  slim /= mm1;
  const bold = strength.length ? median(strength) : 0;
  girth.sort((a, b) => a - b);
  const thick = girth.length ? girth[(girth.length * 0.75) | 0] : 0; // mm: a barrel is 6 or more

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
  return { tip, tail, mm, dart, wire, length, slim, bold, thick, worked, sure: !why.length, why };
}

// Everything standing in the board now, compared with the empty board. Only
// looks at every other row: it's for size and rough position.
export function dartMask(empty, cur, cal) {
  const { d, shade } = difference(empty, cur, cal, 2);
  const w = empty.width, m = new Uint8Array(d.length);
  let area = 0;
  for (let y = cal.box[1]; y <= cal.box[3]; y += 2) {
    for (let x = cal.box[0], i = y * w + x; x <= cal.box[2]; x++, i++) {
      if (d[i - 1] + 2 * d[i] + d[i + 1] <= 116 || shade[i]) continue;
      m[i] = m[i + w] = 1;
      area += 2;
    }
  }
  return { mask: m, area };
}

// How much of a dart's slim part is there to see, compared with the empty board,
// 0 to 1. Only looks around the dart, so it's quick.
export function presence(empty, cur, cal, { tip, tail }) {
  const w = empty.width, h = empty.height;
  const L = Math.hypot(tail[0] - tip[0], tail[1] - tip[1]) || 1;
  const u = [(tail[0] - tip[0]) / L, (tail[1] - tip[1]) / L];
  const wide = Math.max(1, Math.round(1.6 * cal.pxPerMm));
  region(cal);
  const end = [tip[0] + u[0] * L * 0.62, tip[1] + u[1] * L * 0.62];
  const box = [
    clamp(Math.floor(Math.min(tip[0], end[0])) - wide - 2, cal.box[0], cal.box[2]),
    clamp(Math.floor(Math.min(tip[1], end[1])) - wide - 2, cal.box[1], cal.box[3]),
    clamp(Math.ceil(Math.max(tip[0], end[0])) + wide + 2, cal.box[0], cal.box[2]),
    clamp(Math.ceil(Math.max(tip[1], end[1])) + wide + 2, cal.box[1], cal.box[3]),
  ];
  const { d } = difference(empty, cur, cal, 1, box);
  let on = 0, all = 0;
  for (let s = L * 0.12; s < L * 0.6; s += 1) {
    for (let c = -wide; c <= wide; c++) {
      const x = Math.round(tip[0] + u[0] * s - u[1] * c), y = Math.round(tip[1] + u[1] * s + u[0] * c);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      all++;
      if (d[y * w + x] > 24) on++;
    }
  }
  return all ? on / all : 0;
}

// Copy just the part of a picture around a dart onto another one.
export function patch(onto, from, cal, { tip, tail }) {
  const { width: w, height: h } = onto, px = cal.pxPerMm;
  const data = new Uint8ClampedArray(onto.data);
  const L = Math.hypot(tail[0] - tip[0], tail[1] - tip[1]) || 1;
  const u = [(tail[0] - tip[0]) / L, (tail[1] - tip[1]) / L], reach = 36 * px;
  const x0 = clamp(Math.floor(Math.min(tip[0], tail[0]) - reach), 0, w - 1), x1 = clamp(Math.ceil(Math.max(tip[0], tail[0]) + reach), 0, w - 1);
  const y0 = clamp(Math.floor(Math.min(tip[1], tail[1]) - reach), 0, h - 1), y1 = clamp(Math.ceil(Math.max(tip[1], tail[1]) + reach), 0, h - 1);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const s = (x - tip[0]) * u[0] + (y - tip[1]) * u[1], c = Math.abs(-(x - tip[0]) * u[1] + (y - tip[1]) * u[0]);
      if (s < -8 * px || s > L + 18 * px || c > (s < L * 0.6 ? 9 : 34) * px) continue;
      const i = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) data[i + k] = from.data[i + k];
    }
  }
  return { data, width: w, height: h };
}

// ---------------------------------------------------------------- finding the board from nothing

// Look for a dartboard anywhere in the picture: the double ring is a big ellipse
// of red and green with the bull inside it. Returns { taps, score } or null.
// Works on a small picture (around 480 px on the long side).
export function findBoard(img) {
  const { width: w, height: h, data } = img;
  // Red and green, whatever the light: colour first, brightness hardly at all.
  const mask = new Uint8Array(w * h);
  let count = 0;
  for (let i = 0, j = 0; i < mask.length; i++, j += 4) {
    const r = data[j], g = data[j + 1], b = data[j + 2];
    if (r > 45 && r > g * 1.7 && r > b * 1.45) (mask[i] = 1), count++;
    else if (g > 34 && g > r * 1.3 && g > b * 1.1) (mask[i] = 2), count++;
  }
  if (count < w * h * 0.002) return null;
  thin(mask, w, h, Math.round(Math.max(w, h) / 36));

  // Where red and green mix is a board; a red jumper or a green wall isn't.
  const C = 12, cw = Math.ceil(w / C), ch = Math.ceil(h / C);
  const red = new Float32Array(cw * ch), green = new Float32Array(cw * ch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const m = mask[y * w + x];
    if (m) (m === 1 ? red : green)[((y / C) | 0) * cw + ((x / C) | 0)]++;
  }
  const starts = [];
  for (const size of [0.2, 0.3, 0.42]) {
    const R = Math.max(2, Math.round((Math.min(cw, ch) * size)));
    let best = null;
    for (let y = 0; y < ch; y += 1) for (let x = 0; x < cw; x += 1) {
      let a = 0, b = 0, n = 0;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const X = x + dx, Y = y + dy;
        if (dx * dx + dy * dy > R * R) continue;
        n++;
        if (X < 0 || Y < 0 || X >= cw || Y >= ch) continue;
        a += red[Y * cw + X];
        b += green[Y * cw + X];
      }
      const s = Math.min(a, b) / Math.sqrt(n);
      if (!best || s > best.s) best = { s, x: (x + 0.5) * C, y: (y + 0.5) * C, R: R * C };
    }
    if (best) starts.push(best);
  }

  let win = null;
  for (const st of starts) {
    // Middle of the coloured pixels around there, then rays out to the double ring.
    let cx = st.x, cy = st.y;
    for (let pass = 0; pass < 4; pass++) {
      let sx = 0, sy = 0, n = 0;
      for (let y = Math.max(0, (cy - st.R * 1.15) | 0); y < Math.min(h, cy + st.R * 1.15); y++) for (let x = Math.max(0, (cx - st.R * 1.15) | 0); x < Math.min(w, cx + st.R * 1.15); x++) if (mask[y * w + x] && Math.hypot(x - cx, y - cy) < st.R * 1.15) (sx += x), (sy += y), n++;
      if (!n) break;
      cx = sx / n;
      cy = sy / n;
    }
    const pts = [];
    for (let a = 0; a < 360; a += 3) {
      const ux = Math.cos(rad(a)), uy = Math.sin(rad(a));
      let run = 0;
      for (let r = 8; r < Math.max(w, h); r += 0.5) {
        const x = Math.round(cx + ux * r), y = Math.round(cy + uy * r);
        if (x < 0 || y < 0 || x >= w || y >= h) break;
        if (mask[y * w + x]) run++;
        else {
          if (run >= 3) pts.push([x - ux, y - uy, a]); // the outer edge of every coloured band
          run = 0;
        }
      }
    }
    const e = ringEllipse(pts, w, h);
    if (!e) continue;
    const found = placeBoard(img, mask, e);
    if (found && (!win || found.score > win.score)) win = found;
    if (win && win.score > 0.9) break;
  }
  return win && win.score >= 0.8 ? win : null;
}

// Rings are thin: rub out big blocks of one colour (a painted wall, a jumper).
function thin(mask, w, h, R) {
  for (const colour of [1, 2]) {
    const sum = new Int32Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++) {
      row += mask[y * w + x] === colour ? 1 : 0;
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
    const solid = new Uint8Array(w * h);
    const inBox = (x0, y0, x1, y1) => sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
      const x0 = Math.max(0, x - R), y0 = Math.max(0, y - R), x1 = Math.min(w, x + R + 1), y1 = Math.min(h, y + R + 1);
      if (inBox(x0, y0, x1, y1) < (x1 - x0) * (y1 - y0) * 0.8) continue;
      for (let yy = Math.max(0, y0 - 2); yy < Math.min(h, y1 + 2); yy++) solid.fill(1, yy * w + Math.max(0, x0 - 2), yy * w + Math.min(w, x1 + 2));
    }
    for (let i = 0; i < mask.length; i++) if (solid[i] && mask[i] === colour) mask[i] = 0;
  }
}

// An ellipse through the most points, preferring the biggest: band edges also
// come from the treble ring, the bull and the logos round the outside.
function ringEllipse(pts, w, h) {
  if (pts.length < 24) return null;
  let seed = 12345;
  const rnd = (n) => ((seed = (seed * 16807) % 2147483647), seed % n);
  let best = null;
  const near = Math.max(1.2, Math.max(w, h) / 320);
  for (let t = 0; t < 900; t++) {
    const five = Array.from({ length: 5 }, () => pts[rnd(pts.length)]);
    const e = fitEllipse(five);
    if (!e || e.a > Math.max(w, h) * 0.75 || e.b < Math.min(w, h) * 0.08 || e.a / e.b > 2.6) continue;
    const seen = new Set();
    for (const p of pts) if (Math.abs(e.off(p)) < near) seen.add(p[2]);
    const s = seen.size * (1 + 0.35 * Math.min(1, e.b / (Math.min(w, h) * 0.3)));
    if (!best || s > best.s) best = { s, e, n: seen.size };
  }
  if (!best || best.n < 40) return null;
  const inl = pts.filter((p) => Math.abs(best.e.off(p)) < near * 1.3);
  return fitEllipse(inl) || best.e;
}

// Least squares through 5 or more points: A x2 + B xy + C y2 + D x + E y = 1.
function fitEllipse(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const p of pts) (mx += p[0]), (my += p[1]);
  mx /= n;
  my /= n;
  let k = 0;
  for (const p of pts) k += Math.hypot(p[0] - mx, p[1] - my);
  k = k / n || 1;
  const M = Array.from({ length: 5 }, () => new Array(5).fill(0)), v = new Array(5).fill(0);
  for (const p of pts) {
    const x = (p[0] - mx) / k, y = (p[1] - my) / k, r = [x * x, x * y, y * y, x, y];
    for (let i = 0; i < 5; i++) {
      v[i] += r[i];
      for (let j = 0; j < 5; j++) M[i][j] += r[i] * r[j];
    }
  }
  const s = solve(M, v);
  if (!s) return null;
  const [A, B, C, D, E] = s, det = 4 * A * C - B * B;
  if (!(det > 1e-9)) return null;
  const x0 = (B * E - 2 * C * D) / det, y0 = (B * D - 2 * A * E) / det;
  const F = 1 + A * x0 * x0 + B * x0 * y0 + C * y0 * y0;
  const th = 0.5 * Math.atan2(B, A - C), c = Math.cos(th), z = Math.sin(th);
  const l1 = (A * c * c + B * c * z + C * z * z) / F, l2 = (A * z * z - B * c * z + C * c * c) / F;
  if (!(l1 > 0 && l2 > 0)) return null;
  const e = { cx: mx + x0 * k, cy: my + y0 * k, r1: k / Math.sqrt(l1), r2: k / Math.sqrt(l2), th };
  e.a = Math.max(e.r1, e.r2);
  e.b = Math.min(e.r1, e.r2);
  // To the unit circle and back.
  e.norm = ([x, y]) => [((x - e.cx) * c + (y - e.cy) * z) / e.r1, (-(x - e.cx) * z + (y - e.cy) * c) / e.r2];
  e.H = [e.r1 * c, -e.r2 * z, e.cx, e.r1 * z, e.r2 * c, e.cy, 0, 0, 1];
  e.off = (p) => (Math.hypot(...e.norm(p)) - 1) * Math.sqrt(e.r1 * e.r2);
  return e;
}

// The double ring as an ellipse, plus where the bull is in it, pin the board
// down except for how it's turned. Try the turns; the right one has the colours
// in the right places and the 20 nearest the top.
function placeBoard(img, mask, e) {
  const { width: w, height: h } = img;
  let bx = 0, by = 0, n = 0;
  for (let y = Math.max(0, (e.cy - e.a) | 0); y < Math.min(h, e.cy + e.a); y++) for (let x = Math.max(0, (e.cx - e.a) | 0); x < Math.min(w, e.cx + e.a); x++) {
    if (!mask[y * w + x]) continue;
    const q = e.norm([x, y]);
    if (Math.hypot(q[0], q[1]) < 0.3) (bx += q[0]), (by += q[1]), n++;
  }
  const bull = n > 6 ? [bx / n, by / n] : [0, 0];
  const whites = [];
  for (let a = 0; a < 360; a += 9) for (const r of [0.35, 0.45, 0.75, 0.85]) {
    const p = apply(e.H, [r * Math.cos(rad(a)), r * Math.sin(rad(a))]).map(Math.round);
    if (p[0] >= 0 && p[1] >= 0 && p[0] < w && p[1] < h) whites.push(Math.max(...[0, 1, 2].map((c) => img.data[(p[1] * w + p[0]) * 4 + c])));
  }
  whites.sort((x, y) => x - y);
  img.white = clamp(whites[(whites.length * 0.8) | 0] || 235, 60, 255);
  // Slides the circle's middle to the bull while keeping the circle a circle.
  const q = Math.min(0.6, Math.hypot(...bull)), dir = Math.atan2(bull[1], bull[0]);
  const g = 1 / Math.sqrt(1 - q * q), c = Math.cos(dir), z = Math.sin(dir);
  const boost = mul(mul([c, -z, 0, z, c, 0, 0, 0, 1], [g, 0, g * q, 0, 1, 0, g * q, 0, g]), [c, z, 0, -z, c, 0, 0, 0, 1]);
  const turns = [];
  for (let t = 0; t < 360; t += 3) {
    const ct = Math.cos(rad(t)) / OUTER, st = Math.sin(rad(t)) / OUTER;
    const H = mul(mul(e.H, boost), [ct, -st, 0, st, ct, 0, 0, 0, 1]);
    const top = apply(H, [0, -OUTER]), mid = apply(H, [0, 0]);
    const lean = Math.abs((Math.atan2(top[0] - mid[0], mid[1] - top[1]) * 180) / Math.PI);
    if (lean < 40) turns.push({ H, lean, s: matches(img, H) });
  }
  if (!turns.length) return null;
  const best = Math.max(...turns.map((t) => t.s));
  const upright = turns.filter((t) => t.s > best - 0.06).sort((p, r) => p.lean - r.lean)[0];
  return snap(img, TAPS.map((t) => apply(upright.H, cornerMm(t.corner))));
}
