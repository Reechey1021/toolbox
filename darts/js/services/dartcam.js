// services/dartcam.js
// The camera that scores your darts: the video stream, where the board is in
// it, and watching for darts landing and coming out.
//
// It watches a tiny copy of the picture for changes. When something has changed
// it hands a full-size picture to a background worker (cameraWorker.js, which
// runs engine/watcher.js) to work out what happened. Watching never stops for
// the measuring, so quick darts aren't lost.
//
// It doesn't wait for everything to be still. While you walk up or reach in it
// keeps sending pictures, along with a mask of what's moving, so your last dart
// and the empty board are noticed straight away.
//
// It knows nothing about matches. The game's side is screens/game/cameraScorer.js.

import { calibrate, region, apply, cornerMm, TAPS } from "../engine/vision.js";
import { createWatcher } from "../engine/watcher.js";

const SAVED = "reech-darts-camera-v1"; // where the board was last time
const WORK = 1200; // long side of the picture used for finding darts
const LOOK_MS = 40; // how often to look for movement
const SETTLE_MS = 90; // nothing moving for this long: judge everything
const PROBE_MS = 90; // while things move: at least this long between pictures
const AGAIN_MS = 260; // wait before a second look at something it couldn't read
const SHADE = 14; // a pixel changed by more than this has changed
const BLOCKED_MS = 1500; // carry on after a big change has sat still this long
const STALL_MS = 2500; // no new picture for this long: the camera has stopped
const MAX_SHOTS = 30;

export const canUseCamera = () => Boolean(globalThis.navigator?.mediaDevices?.getUserMedia);

let stream = null;
let video = null; // stays in the page (invisibly): iPhones stop videos that aren't
let board = null; // { crop, cal, taps, lens } once confirmed
let on = {}; // the game's handlers
let held = () => false; // true while something's open over the game

// ---------------------------------------------------------------- small helpers

function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.round(w);
  c.height = Math.round(h);
  return c;
}
const ctxOf = (c) => c.getContext("2d", { willReadFrequently: true });
export const pixels = (c) => ctxOf(c).getImageData(0, 0, c.width, c.height);

// ---------------------------------------------------------------- the stream

export const cameraOn = () => Boolean(stream && stream.getVideoTracks()[0]?.readyState === "live" && video?.videoWidth);
export const cameraStream = () => stream;

// Asks for the camera if needed. Throws an Error with a message to show.
export async function openCamera() {
  if (cameraOn()) return;
  if (!canUseCamera()) throw new Error("This browser won't give the app a camera. Open it over https, in Safari or Chrome.");
  stopStream();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1440 } },
    });
  } catch (err) {
    if (err?.name === "NotAllowedError") throw new Error("Camera access is turned off for this site. Allow it in your browser's settings, then try again.");
    if (err?.name === "NotFoundError") throw new Error("No camera found on this device.");
    throw new Error("Couldn't start the camera. Close other apps that use it and try again.");
  }
  video = document.createElement("video");
  video.className = "dartcam-video";
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.srcObject = stream;
  document.body.append(video);
  await video.play().catch(() => {});
  for (let i = 0; i < 60 && !video.videoWidth; i++) await new Promise((r) => setTimeout(r, 50));
  if (!video.videoWidth) {
    stopStream();
    throw new Error("The camera didn't send a picture. Try again.");
  }
}

function stopStream() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video?.remove();
  video = null;
}

export function closeCamera() {
  clearInterval(timer);
  timer = 0;
  epoch++;
  waiting.clear();
  worker?.terminate();
  worker = null;
  handler = null;
  board = null;
  on = {};
  shots = [];
  stopStream();
}

// The picture right now. scale: 0.5 for a half-size one.
export function takeStill(scale = 1) {
  const c = canvas(video.videoWidth * scale, video.videoHeight * scale);
  ctxOf(c).drawImage(video, 0, 0, c.width, c.height);
  return c;
}
export const pictureSize = () => [video?.videoWidth || 3, video?.videoHeight || 4];

// ---------------------------------------------------------------- where the board is

export function lastTaps() {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED));
    const [w, h] = pictureSize();
    return Array.isArray(s?.taps) && s.taps.length === 4 && s.w === w && s.h === h ? s.taps : null;
  } catch {
    return null;
  }
}

function remember(taps) {
  try {
    const [w, h] = pictureSize();
    localStorage.setItem(SAVED, JSON.stringify({ w, h, taps }));
  } catch {
    /* private browsing: just calibrate each time */
  }
}

const cut = (source, { x, y, w, h, k }) => {
  const c = canvas(w * k, h * k);
  ctxOf(c).drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  return c;
};

// Work out the board from a still and four points. null if they don't make one.
export function fitBoard(still, points) {
  const W = still.width, H = still.height;
  const full = calibrate(pixels(still), points);
  if (!full || !full.H.every(Number.isFinite)) return null;
  // Keep the board, plus the room darts take up in front of it.
  const edge = [];
  for (let a = 0; a < 360; a += 15) {
    const x = 185 * Math.sin((a * Math.PI) / 180), y = -185 * Math.cos((a * Math.PI) / 180);
    edge.push(full.project(x, y, 0), full.project(x * 0.92, y * 0.92, 140));
  }
  const xs = edge.map((p) => p[0]), ys = edge.map((p) => p[1]);
  const x = Math.max(0, Math.floor(Math.min(...xs))), y = Math.max(0, Math.floor(Math.min(...ys)));
  const w = Math.min(W, Math.ceil(Math.max(...xs))) - x, h = Math.min(H, Math.ceil(Math.max(...ys))) - y;
  if (!(w > 100 && h > 100)) return null;
  const k = Math.min(1, WORK / Math.max(w, h));
  const crop = { x, y, w, h, k };
  const lens = { centre: [(W / 2 - x) * k, (H / 2 - y) * k], long: Math.max(W, H) * k };
  const cal = calibrate(pixels(cut(still, crop)), TAPS.map((t) => apply(full.H, cornerMm(t.corner)).map((v, i) => (v - (i ? y : x)) * k)), lens);
  if (!cal) return null;
  return { crop, cal, lens, still, taps: TAPS.map((t) => apply(full.H, cornerMm(t.corner))), full };
}

// ---------------------------------------------------------------- the background worker

let worker = null, handler = null, nextId = 1;
const waiting = new Map(); // id -> what was asked, and what the picture looked like

function engine() {
  if (handler) return;
  const inPage = () => {
    // No worker in this browser: do the same work on the page.
    const w = createWatcher();
    handler = (m) =>
      setTimeout(() => {
        const t = performance.now();
        const r = m.type === "setup" ? (w.setup(m.img, m.taps, m.lens), { kind: "set" }) : m.type === "clear" ? w.clear(m.img) : m.type === "look" ? w.look(m.img, m) : (w.forget(m.dart), null);
        if (r) heard({ ...r, id: m.id, took: performance.now() - t });
      });
  };
  try {
    worker = new Worker(new URL("../cameraWorker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => heard(e.data);
    worker.onerror = () => {
      worker = null;
      inPage();
      if (board) watchBoard(board, on, held);
    };
    handler = (m) => worker.postMessage(m, m.img ? [m.img.data.buffer] : []);
  } catch {
    inPage();
  }
}

function send(type, extra = {}, note = {}) {
  const id = nextId++;
  const picture = cut(video, board.crop);
  const { data, width, height } = pixels(picture);
  waiting.set(id, { type, epoch, picture, ...note });
  handler({ type, id, img: { data, width, height }, ...extra });
}

// ---------------------------------------------------------------- watching

const small = canvas(1, 1);
let inside = null; // which pixels of the small picture matter
let timer = 0, paused = false, arming = false;
let was = []; // the last few looks
let seen = null; // what the board looked like when it was last judged
let bare = null; // what it looked like with no darts
let stillSince = 0, changedAt = 0, probedAt = 0;
let trail = null; // for each pixel, looks left before movement there is forgotten
let leaving = false; // the last visit was cleared with someone still in the picture
let retry = null; // { at, g, waited, again }: look again at this time, unless the picture changes first
let epoch = 0; // answers from before the last arm() are ignored
let misses = 0;
let frameAt = 0, frameTime = -1, reviving = false;

// Start watching a board from fitBoard. handlers: ready, darts, pulling,
// cleared, lost, blocked, carryon, stopped, error. isHeld: skip looking while true.
export function watchBoard(b, handlers, isHeld = () => false) {
  board = b;
  on = handlers;
  held = isHeld;
  const { crop, cal } = b;
  small.width = 200;
  small.height = Math.round((200 * crop.h) / crop.w);
  // Only watch the board and the space darts stick out into.
  const area = region(cal);
  inside = new Uint8Array(small.width * small.height);
  for (let y = 0; y < small.height; y++) {
    for (let x = 0; x < small.width; x++) {
      const cx = Math.min(cal.width - 1, Math.round(((x + 0.5) / small.width) * cal.width));
      const cy = Math.min(cal.height - 1, Math.round(((y + 0.5) / small.height) * cal.height));
      const edge = !x || !y || x === small.width - 1 || y === small.height - 1;
      inside[y * small.width + x] = edge ? 0 : area[cy * cal.width + cx];
    }
  }
  engine();
  waiting.clear();
  const { data, width, height } = pixels(cut(b.still, crop));
  handler({ type: "setup", id: nextId++, img: { data, width, height }, taps: TAPS.map((t) => apply(cal.H, cornerMm(t.corner))), lens: b.lens });
  b.still = null; // a big picture we won't need again
  remember(b.taps);
  arm();
  clearInterval(timer);
  timer = setInterval(tick, LOOK_MS);
}

// Once the picture is still, take whatever is there as a clear board.
export function arm() {
  if (!board || !video) return;
  epoch++;
  paused = false;
  arming = true;
  changedAt = probedAt = 0;
  retry = null;
  misses = 0;
  leaving = false;
  seen = bare = look();
  was = [seen, seen, seen];
  trail = new Uint8Array(seen.g.length);
  stillSince = performance.now();
}

// Stop looking (someone else's turn online). arm() starts again.
export function pause() {
  if (paused) return;
  paused = true;
  epoch++;
}
export const watching = () => Boolean(board && !paused);

export function forgetDart(id) {
  handler?.({ type: "forget", dart: id });
}

// A tiny picture, with the lightest and darkest value around each pixel. A
// trembling phone only shifts edges by a pixel, so comparing against that range
// sees nothing, while a dart still stands out.
function look() {
  const c = ctxOf(small), { x, y, w, h } = board.crop;
  const W = small.width, H = small.height;
  c.drawImage(video, x, y, w, h, 0, 0, W, H);
  const p = c.getImageData(0, 0, W, H).data;
  const g = new Float32Array(W * H);
  let sum = 0, n = 0;
  for (let i = 0; i < g.length; i++) {
    g[i] = p[i * 4] * 0.3 + p[i * 4 + 1] * 0.59 + p[i * 4 + 2] * 0.11;
    if (inside[i]) (sum += g[i]), n++;
  }
  const k = 110 / Math.max(1, sum / n); // ignore overall brightness
  for (let i = 0; i < g.length; i++) g[i] *= k;
  const lo = new Float32Array(g.length), hi = new Float32Array(g.length);
  for (let yy = 1; yy < H - 1; yy++) {
    for (let xx = 1, i = yy * W + 1; xx < W - 1; xx++, i++) {
      if (!inside[i]) continue;
      let a = g[i], b = a;
      for (let dy = -W; dy <= W; dy += W) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = g[i + dy + dx];
          if (v < a) a = v;
          else if (v > b) b = v;
        }
      }
      lo[i] = a;
      hi[i] = b;
    }
  }
  return { g, lo, hi };
}

// Pixels of a that b doesn't account for. each(i) is called for every one.
function changed(a, b, by = SHADE, each = null) {
  let n = 0;
  for (let i = 0; i < a.g.length; i++) {
    if (!inside[i]) continue;
    const v = a.g[i];
    if (v > b.hi[i] + by || v < b.lo[i] - by) {
      n++;
      each?.(i);
    }
  }
  return n;
}

// Where the picture changed, from 0 to 1 each way, with room for the rest of a
// dart. Leaves out what's moving, if that's given.
function changedArea(g, moving = null) {
  const W = small.width, H = small.height;
  let x0 = W, y0 = H, x1 = 0, y1 = 0;
  changed(g, seen, SHADE, (i) => {
    if (moving?.data[i]) return;
    const x = i % W, y = (i / W) | 0;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  });
  if (x1 < x0) return null;
  const m = 24;
  return [(x0 - m) / W, (y0 - m) / H, (x1 + m) / W, (y1 + m) / H];
}

// Where things have moved lately, with a margin, for the worker to leave out.
function movingMask() {
  const W = small.width, H = small.height;
  const m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!trail[y * W + x]) continue;
      for (let yy = Math.max(0, y - 2); yy <= Math.min(H - 1, y + 2); yy++) m.fill(1, yy * W + Math.max(0, x - 2), yy * W + Math.min(W, x + 3));
    }
  }
  return { data: m, w: W, h: H };
}

// Phones stop the camera when you lock them or take a call. Bring it back.
async function revive() {
  if (reviving) return;
  reviving = true;
  on.stopped?.();
  try {
    if (stream?.getVideoTracks()[0]?.readyState !== "live") {
      stopStream();
      await openCamera();
    } else await video.play();
    frameAt = performance.now();
    // Carry on comparing with the picture from before it stopped, so darts already
    // in the board still count.
    if (board && arming) arm();
    else if (board && !paused) (was = Array(3).fill(look())), trail.fill(0), (stillSince = performance.now());
    on.carryon?.();
  } catch (err) {
    on.error?.(err.message);
    frameAt = performance.now() + 6000; // try again in a while
  } finally {
    reviving = false;
  }
}

function tick() {
  if (document.hidden || reviving || !board) return;
  const now = performance.now();
  if (video?.currentTime !== frameTime) (frameTime = video?.currentTime), (frameAt = Math.max(frameAt, now));
  if (now - frameAt > STALL_MS || !stream || stream.getVideoTracks()[0]?.readyState === "ended") return void revive();
  if (paused || held() || video.readyState < 2) return;

  const g = look();
  for (let i = 0; i < trail.length; i++) if (trail[i]) trail[i]--;
  if (changed(g, was[0], SHADE, (i) => (trail[i] = 5)) > 4) stillSince = now;
  was = [was[1], was[2], g];
  const still = now - stillSince >= SETTLE_MS;

  if (arming) {
    if (!still || now - stillSince < 300) return;
    arming = false;
    seen = bare = g;
    return send("clear");
  }
  if (changed(g, seen) < 6) {
    changedAt = 0;
    retry = null;
    if (leaving && still) {
      leaving = false; // the board's clear and so is the view
      handler({ type: "calm" });
    }
    return;
  }
  changedAt = changedAt || now;

  if (still) {
    if (waiting.size > 1) return; // it's catching up; this change will still be here
    if (retry && changed(g, retry.g) >= 6) retry = null; // it changed: that's a fresh look
    if (retry && now < retry.at) return;
    const extra = { at: now, waited: Boolean(retry?.waited), again: Boolean(retry?.again), focus: changedArea(g) };
    const note = { changedAt, before: seen, g };
    retry = null;
    seen = g;
    return send("look", extra, note);
  }
  // You're walking up or reaching in, or the light's changing. Keep looking, one
  // picture at a time, as fast as they can be judged.
  if (waiting.size || now - probedAt < PROBE_MS) return;
  probedAt = now;
  const moving = movingMask();
  send("look", { at: now, moving, focus: changedArea(g, moving) }, { changedAt, before: seen, g, moving });
}

const toFull = ([x, y]) => [x / board.crop.k + board.crop.x, y / board.crop.k + board.crop.y];

function heard(m) {
  if (m.kind === "set") return;
  const ask = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.kind === "error") {
    console.error(m.message);
    return on.error?.("Something went wrong reading the board. Recalibrate to carry on.");
  }
  if (!ask || ask.epoch !== epoch || !board) return;
  if (m.cal) {
    board.cal = { ...board.cal, ...m.cal };
    board.taps = TAPS.map((t) => toFull(apply(m.cal.H, cornerMm(t.corner))));
  }
  const info = { moved: m.moved, found: m.found, grew: m.grew, left: m.left, took: Math.round(m.took), while: ask.moving ? "moving" : undefined, delay: ask.changedAt ? Math.round(performance.now() - ask.changedAt) : undefined };
  // Only pictures worth keeping are squashed and kept.
  let shot = null;
  const keep = (kind, more = {}) => keepShot(kind, (shot ??= photo(ask.picture)), { ...info, ...more });
  const drop = () => shot || (ask.picture.width = ask.picture.height = 0);
  queueMicrotask(drop);
  // Not dealt with yet: go back to comparing with the picture before it.
  const later = (ms, more) => {
    if (ask.moving) return;
    seen = ask.before;
    retry = { at: performance.now() + ms, g: ask.g, ...more };
  };

  switch (m.kind) {
    case "clear":
      misses = 0;
      bare = seen;
      keep("empty");
      remember(board.taps);
      return on.ready?.();
    case "lost":
      // Can't see the rings: someone's in the way, or it's gone dark.
      if (ask.type === "clear") (arming = true), (stillSince = performance.now());
      else later(500);
      if (++misses === 6) keep("lost");
      return misses > 5 ? on.lost?.() : undefined;
    case "blocked":
      later(BLOCKED_MS, { waited: true });
      return on.blocked?.();
    case "carryon":
      keep("blocked");
      return on.carryon?.();
    case "unsettled":
      return later(AGAIN_MS, { again: true });
    case "ignored":
      misses = 0;
      return on.carryon?.();
    case "pulling":
      later(300, { again: true }); // keep checking until they're all out
      return on.pulling?.();
    case "cleared":
      misses = 0;
      keep("cleared");
      // From here on, compare with the empty board as it was: you may still be in
      // this picture.
      seen = bare;
      leaving = true;
      retry = null;
      return on.cleared?.();
    case "darts":
      misses = 0;
      if (ask.moving) {
        // The board as it was, plus the parts that are new and standing still.
        const part = (k) => ask.g[k].map((v, i) => (ask.moving.data[i] ? seen[k][i] : v));
        seen = { g: part("g"), lo: part("lo"), hi: part("hi") };
      }
      changedAt = 0;
      return on.darts?.({ fresh: m.fresh, unread: m.unread, keep });
  }
}

// ---------------------------------------------------------------- pictures, for tuning

// The latest pictures it judged, with its reading and your correction. They stay
// on the phone, in memory, unless you share them from the match menu.
let shots = [];

function keepShot(kind, picture, info = {}) {
  const s = { kind, at: Math.round(performance.now()), ...info, picture: "" };
  picture.then((text) => (s.picture = text));
  shots.push(s);
  if (shots.length > MAX_SHOTS) shots.shift();
  return s;
}
// Squash a picture in the background, then let go of the big one (phones allow
// a page only so much memory for them).
function photo(c) {
  return new Promise((done) =>
    c.toBlob(
      (blob) => {
        c.width = c.height = 0;
        if (!blob) return done("");
        const r = new FileReader();
        r.onload = () => done(r.result);
        r.onerror = () => done("");
        r.readAsDataURL(blob);
      },
      "image/jpeg",
      0.85
    )
  );
}

// Nothing slow before navigator.share: iPhones only allow it straight from a tap.
export async function sharePictures() {
  if (!board || !shots.length) return false;
  const { H, rings, angle, cameraMm, sharpened, lens } = board.cal;
  const data = { app: "reech-darts-camera", version: 4, when: new Date().toISOString(), device: navigator.userAgent, camera: pictureSize(), crop: board.crop, taps: board.taps, cal: { H, rings, angle, cameraMm, sharpened, lens }, shots };
  const file = new File([JSON.stringify(data)], "darts-camera.json", { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return true;
    } catch (err) {
      if (err?.name === "AbortError") return true;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  return true;
}
