// camera.js
// The camera scoring test page (camera.html). Kept apart from the main app
// until it's accurate enough to become a fourth way to score.
//
//   1. start the camera     2. tap four points     3. throw
//
// This file watches a tiny copy of the picture for changes and does everything
// you see and hear. When something has changed it takes a full-size picture and
// hands it to a background worker (engine/watcher.js), which works out what
// happened. Watching never stops for the measuring, so quick darts aren't lost.

import { calibrate, snap, region, fitHomography, apply, cornerMm, TAPS } from "./engine/vision.js";
import { createWatcher } from "./engine/watcher.js";
import { makeDart, MISS, dartLabel, dartCode } from "./engine/board.js";
import { say, unlock, clips } from "./services/caller.js";
import { keepAwake } from "./services/device.js";

const $ = (id) => document.getElementById(id);
const root = $("cam"), video = $("video"), view = $("view"), stage = $("stage");
const vctx = view.getContext("2d");

const BUILD = 4; // shown at the top of the page: bump it with every update
const SAVED = "reech-darts-camera-v1";
const WORK = 1200; // long side of the picture used for finding darts
const LOOK_MS = 45; // how often to look for movement
const SETTLE_MS = 170; // still for this long before measuring
const RUSH_MS = 900; // still not settled after this: measure anyway, but only trust clear answers
const AGAIN_MS = 450; // wait before a second look at something it couldn't read
const BLOCKED_MS = 1500; // carry on after a big change has sat still this long
const MAX_SHOTS = 80;

let taps = []; // full camera picture, px
let frozen = null; // canvas of the still used to calibrate
let full = null; // calibration on the full picture
let crop = null; // { x, y, w, h, k } board area of the full picture, and its scale
let cal = null; // calibration on the cropped picture
let timer = 0;

let darts = []; // { id, dart, sure, why, tip, tail, guess, byHand, shot }
let arming = false; // waiting for stillness, then taking the board as clear
let visits = 0;
let shots = []; // pictures and answers, for tuning

// ---------------------------------------------------------------- small helpers

function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = Math.round(w);
  c.height = Math.round(h);
  return c;
}
const pixels = (c) => c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);

function status(text, tone = "") {
  $("status").textContent = text;
  $("status").dataset.tone = tone;
}

function actions(...list) {
  $("actions").replaceChildren(
    ...list.map(([label, fn, kind = "quiet"]) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn btn--${kind}`;
      b.textContent = label;
      b.onclick = fn;
      return b;
    })
  );
}

function step(name) {
  root.dataset.step = name;
  $("play").hidden = name !== "play";
}

// ---------------------------------------------------------------- voice

const spoken = (d) => {
  if (d.seg === 0) return "Miss";
  if (d.seg === 25) return d.mult === 2 ? "Bull" : "Twenty five";
  return `${{ 1: "", 2: "Double ", 3: "Treble " }[d.mult]}${d.seg}`;
};

function speak(text, volume = 1) {
  return new Promise((done) => {
    const synth = globalThis.speechSynthesis;
    if (!synth) return done();
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-GB";
    u.rate = 1.1;
    u.volume = volume;
    u.onend = u.onerror = done;
    setTimeout(done, 2500); // some phones never report the end
    synth.speak(u);
  });
}

const total = () => darts.reduce((s, d) => s + (d.dart?.value || 0), 0);
let callId = 0;

async function callOut(entries) {
  const id = ++callId;
  await speak(entries.map((d) => (!d.dart ? "Didn't catch that one" : d.sure ? spoken(d.dart) : `${spoken(d.dart)}? Please check`)).join(", "));
  if (id === callId && darts.length === 3 && darts.every((d) => d.dart)) callTotal();
}
const callTotal = () => say([total() ? clips.number(total()) : clips.noScore]);

// ---------------------------------------------------------------- camera

async function start() {
  unlock();
  speak(" ", 0); // iPhones only allow speech that began with a tap
  if (!navigator.mediaDevices?.getUserMedia) {
    status("This browser won't give the page a camera. It has to be opened over https, in Safari or Chrome.", "bad");
    return;
  }
  status("Starting the camera…");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1440 } },
    });
    video.srcObject = stream;
    stream.getVideoTracks()[0].addEventListener("ended", () => {
      clearInterval(timer);
      status("The camera stopped. Start it again.", "bad");
      actions(["Start the camera", start, "primary"]);
    });
    await video.play();
  } catch (err) {
    status(err?.name === "NotAllowedError" ? "Camera access was turned down. Allow it for this site in your browser settings, then try again." : "Couldn't start the camera. Close other apps using it and try again.", "bad");
    return;
  }
  keepAwake(true);
  step("aim");
  status("Looking for the board…");
  actions(["Take the picture", takePicture, "primary"]);
  await new Promise((r) => setTimeout(r, 700)); // let the exposure settle
  if (root.dataset.step !== "aim" || frozen) return;
  if (!useLast()) aim();
}

// If the board is about where it was last time, find it without any tapping.
function useLast() {
  const old = load();
  if (!old || old.w !== video.videoWidth || old.h !== video.videoHeight) return false;
  freeze();
  const found = snap(pixels(frozen), old.taps);
  if (found.score < 0.88) return (frozen = null), false;
  taps = found.taps;
  fit(true);
  return true;
}

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(SAVED));
    return Array.isArray(s?.taps) && s.taps.length === 4 ? s : null;
  } catch {
    return null;
  }
}

function aim() {
  clearInterval(timer);
  frozen = null;
  taps = [];
  sizeView();
  step("aim");
  status("Get the whole board in view with some space to its right, where the flights will be. Then take the picture.");
  $("note").textContent = "";
  actions(["Take the picture", takePicture, "primary"]);
}

function takePicture() {
  if (useLast()) return;
  freeze();
  taps = [];
  askTap();
}

function freeze() {
  frozen = canvas(video.videoWidth, video.videoHeight);
  frozen.getContext("2d", { willReadFrequently: true }).drawImage(video, 0, 0);
}

// ---------------------------------------------------------------- calibrating

function sizeView(w = video.videoWidth || 3, h = video.videoHeight || 4) {
  view.width = w;
  view.height = h;
}
// The video is letterboxed inside the stage when the screen is short.
function place() {
  const W = stage.clientWidth, H = stage.clientHeight;
  const k = Math.min(W / view.width, H / view.height);
  Object.assign(view.style, { inset: "auto", width: `${view.width * k}px`, height: `${view.height * k}px`, left: `${(W - view.width * k) / 2}px`, top: `${(H - view.height * k) / 2}px` });
}

function askTap() {
  step("tap");
  drawTaps();
  if (taps.length === 4) {
    taps = snap(pixels(frozen), taps).taps;
    return fit();
  }
  const [a, b] = TAPS[taps.length].between;
  status(`${taps.length + 1} of 4. Tap where ${a} and ${b} meet, on the outside edge of the double ring. Roughly is fine, it snaps to the wires.`);
  actions(...(taps.length ? [["Undo last point", () => (taps.pop(), askTap())]] : []), ["New picture", aim]);
}

function drawTaps() {
  sizeView();
  place();
  vctx.drawImage(frozen, 0, 0);
  const r = view.width / 80;
  for (const [x, y] of taps) {
    vctx.lineWidth = r / 3;
    vctx.strokeStyle = "#0e2632";
    vctx.fillStyle = "#e8b04e";
    vctx.beginPath();
    vctx.arc(x, y, r, 0, 7);
    vctx.fill();
    vctx.stroke();
  }
}

// ------------------------------------------------ fine-tuning, one point at a time

let tuning = 0; // which point
let untuned = null; // where the points were, for Cancel
const ZOOM = 9; // how much bigger than the whole picture
const GENTLE = 0.45; // the picture moves this much of what your finger does

function fineTune(i = 0) {
  tuning = i;
  step("tune");
  drawTune();
  const [a, b] = TAPS[i].between;
  status(`Point ${i + 1} of 4: ${a} and ${b}. Drag anywhere until the cross sits where they meet, on the outside edge of the ring.`);
  const done = () => fit();
  actions(...(i ? [["Back", () => fineTune(i - 1)]] : [["Cancel", () => ((taps = untuned), done())]]), i < 3 ? ["Next point", () => fineTune(i + 1), "primary"] : ["Done", done, "primary"]);
}

function drawTune() {
  const W = Math.round(video.videoWidth * 0.75), H = Math.round(video.videoHeight * 0.75);
  sizeView(W, H);
  place();
  const [x, y] = taps[tuning], span = video.videoWidth / ZOOM, k = W / span;
  vctx.fillStyle = "#0a2d40";
  vctx.fillRect(0, 0, W, H);
  vctx.save();
  vctx.translate(W / 2, H / 2);
  vctx.scale(k, k);
  vctx.translate(-x, -y);
  vctx.drawImage(frozen, 0, 0);
  // The board as these four points have it.
  const M = fitHomography(TAPS.map((t) => cornerMm(t.corner)), taps);
  if (M) {
    vctx.lineWidth = 1.6 / k;
    vctx.strokeStyle = "rgba(0, 255, 255, 0.8)";
    vctx.beginPath();
    for (let a = 0; a <= 360; a += 1.5) vctx.lineTo(...apply(M, [170 * Math.sin((a * Math.PI) / 180), -170 * Math.cos((a * Math.PI) / 180)]));
    for (let i = 0; i < 20; i++) {
      vctx.moveTo(...apply(M, cornerMm(i, 100)));
      vctx.lineTo(...apply(M, cornerMm(i, 170)));
    }
    vctx.stroke();
  }
  vctx.restore();
  for (const [w, col] of [[W / 110, "#0e2632"], [W / 330, "#fcf0d6"]]) {
    vctx.lineWidth = w;
    vctx.strokeStyle = col;
    vctx.beginPath();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      vctx.moveTo(W / 2 + (dx * W) / 60, H / 2 + (dy * W) / 60);
      vctx.lineTo(W / 2 + (dx * W) / 9, H / 2 + (dy * W) / 9);
    }
    vctx.stroke();
  }
}

function pointer(e) {
  const r = view.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * view.width, ((e.clientY - r.top) / r.height) * view.height];
}
let from = null; // where the finger was
view.addEventListener("pointerdown", (e) => {
  from = [e.clientX, e.clientY];
  view.setPointerCapture(e.pointerId);
});
view.addEventListener("pointermove", (e) => {
  if (!from || root.dataset.step !== "tune") return;
  const k = (video.videoWidth / ZOOM / view.getBoundingClientRect().width) * GENTLE;
  taps[tuning] = [taps[tuning][0] - (e.clientX - from[0]) * k, taps[tuning][1] - (e.clientY - from[1]) * k];
  from = [e.clientX, e.clientY];
  drawTune();
});
view.addEventListener("pointerup", (e) => {
  if (from && root.dataset.step === "tap" && taps.length < 4) {
    taps.push(pointer(e));
    askTap();
  }
  from = null;
});
view.addEventListener("pointercancel", () => (from = null));
// Stop the phone selecting the picture or opening its menu under a resting finger.
for (const t of ["touchstart", "touchmove"]) stage.addEventListener(t, (e) => e.preventDefault(), { passive: false });
for (const t of ["contextmenu", "selectstart", "dragstart"]) stage.addEventListener(t, (e) => e.preventDefault());

function grab(source = video) {
  const c = canvas(crop.w * crop.k, crop.h * crop.k);
  c.getContext("2d", { willReadFrequently: true }).drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, c.width, c.height);
  return c;
}

function fit(byItself = false) {
  const W = frozen.width, H = frozen.height;
  full = calibrate(pixels(frozen), taps);
  const redo = (msg) => {
    status(msg, "bad");
    actions(["Tap again", () => ((taps = []), askTap()), "primary"], ["New picture", aim]);
  };
  taps = taps.map((p) => [...p]);
  if (!full || !full.H.every(Number.isFinite)) return redo("Those points don't make a board. Try again, in order.");

  // Keep the board, plus the room darts take up in front of it.
  const edge = [];
  for (let a = 0; a < 360; a += 15) {
    const x = 185 * Math.sin((a * Math.PI) / 180), y = -185 * Math.cos((a * Math.PI) / 180);
    edge.push(full.project(x, y, 0), full.project(x * 0.92, y * 0.92, 140));
  }
  const xs = edge.map((p) => p[0]), ys = edge.map((p) => p[1]);
  const x = Math.max(0, Math.floor(Math.min(...xs))), y = Math.max(0, Math.floor(Math.min(...ys)));
  const w = Math.min(W, Math.ceil(Math.max(...xs))) - x, h = Math.min(H, Math.ceil(Math.max(...ys))) - y;
  if (!(w > 100 && h > 100)) return redo("Those points don't make a board. Try again, in order.");
  const k = Math.min(1, WORK / Math.max(w, h));
  crop = { x, y, w, h, k };
  const still = grab(frozen);
  cal = calibrate(pixels(still), TAPS.map((t) => apply(full.H, cornerMm(t.corner)).map((v, i) => (v - (i ? y : x)) * k)), {
    centre: [(W / 2 - x) * k, (H / 2 - y) * k],
    long: Math.max(W, H) * k,
  });
  if (!cal) return redo("Those points don't make a board. Try again, in order.");

  step("check");
  sizeView();
  place();
  vctx.drawImage(frozen, 0, 0);
  drawBoard();
  labelTop();
  if (cal.sharpened) status(byItself ? "Found your board. Do the lines sit on the wires, with 20 at the top?" : "Do the lines sit on the wires, with 20 at the top?");
  else status("The lines don't match the red and green rings. Fine-tune the points, or tap again.", "warn");
  actions(["Tap again", () => ((taps = []), askTap())], ["Fine-tune", () => ((untuned = taps.map((p) => [...p])), fineTune())], ["Looks right", play, "primary"]);
  $("note").textContent = `Camera is about ${Math.round(Math.hypot(...cal.cameraMm) / 10)} cm from the bull, ${Math.round(cal.angle)}° off straight on.`;
  taps = TAPS.map((t) => apply(full.H, cornerMm(t.corner)));
  remember();
}

// Mark the 20, so a board found the wrong way round is obvious.
function labelTop() {
  const [x, y] = toFull(apply(cal.H, [0, -188]));
  const size = view.width / 24;
  vctx.font = `800 ${size}px -apple-system, system-ui, sans-serif`;
  vctx.textAlign = "center";
  vctx.textBaseline = "middle";
  vctx.lineWidth = size / 4;
  vctx.strokeStyle = "#0e2632";
  vctx.fillStyle = "#00ffff";
  vctx.strokeText("20", x, y);
  vctx.fillText("20", x, y);
}

function remember() {
  try {
    localStorage.setItem(SAVED, JSON.stringify({ w: video.videoWidth, h: video.videoHeight, taps }));
  } catch {
    /* private browsing: just calibrate each time */
  }
}

// Crop picture to full picture.
const toFull = ([x, y]) => [x / crop.k + crop.x, y / crop.k + crop.y];

function drawBoard() {
  const at = (r, deg) => toFull(apply(cal.H, [r * Math.sin((deg * Math.PI) / 180), -r * Math.cos((deg * Math.PI) / 180)]));
  vctx.lineWidth = Math.max(1.5, view.width / 700);
  vctx.strokeStyle = "rgba(0, 255, 255, 0.85)";
  vctx.beginPath();
  for (const ring of [() => cal.bull, () => cal.outerBull, ...["trebleIn", "trebleOut", "doubleIn", "doubleOut"].map((n) => (i) => cal.rings[n][i])]) {
    for (let a = 0; a <= 360; a += 3) {
      const [x, y] = at(ring(Math.floor((a + 9) / 18) % 20), a);
      a ? vctx.lineTo(x, y) : vctx.moveTo(x, y);
    }
  }
  for (let i = 0; i < 20; i++) {
    vctx.moveTo(...at(cal.outerBull, i * 18 - 9));
    vctx.lineTo(...at(cal.rings.doubleOut[i], i * 18 - 9));
  }
  vctx.stroke();
}

// ---------------------------------------------------------------- the background worker

let worker = null, handler = null;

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
    worker = new Worker(new URL("./cameraWorker.js", import.meta.url), { type: "module" });
    worker.onmessage = (e) => heard(e.data);
    worker.onerror = () => {
      worker = null;
      inPage();
      play();
    };
    handler = (m) => worker.postMessage(m, m.img ? [m.img.data.buffer] : []);
  } catch {
    inPage();
  }
}

let nextId = 1;
const waiting = new Map(); // id -> { type, at, g, shot, changedAt }

function send(type, extra = {}, note = {}) {
  const id = nextId++;
  const picture = grab();
  const { data, width, height } = pixels(picture);
  waiting.set(id, { type, at: performance.now(), epoch, shot: photo(picture), ...note });
  handler({ type, id, img: { data, width, height }, ...extra });
}

// ---------------------------------------------------------------- playing

const small = canvas(1, 1);
let inside = null; // which pixels of the small picture matter
let was = [], seen = null, stillSince = 0, changedAt = 0, rushedAt = 0;
let retry = null; // { at, g, waited, again }: look again at this time, unless the picture changes first
let epoch = 0; // answers from before the last "Next visit" are ignored
let misses = 0;

function look() {
  const c = small.getContext("2d", { willReadFrequently: true });
  c.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, small.width, small.height);
  const p = c.getImageData(0, 0, small.width, small.height).data;
  const g = new Float32Array(p.length / 4);
  let sum = 0, n = 0;
  for (let i = 0; i < g.length; i++) {
    if (!inside[i]) continue;
    sum += g[i] = p[i * 4] * 0.3 + p[i * 4 + 1] * 0.59 + p[i * 4 + 2] * 0.11;
    n++;
  }
  const k = 110 / Math.max(1, sum / n); // ignore overall brightness
  for (let i = 0; i < g.length; i++) g[i] *= k;
  return g;
}
function moved(a, b, by) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > by) n++;
  return n;
}

function play() {
  $("note").textContent = "";
  step("play");
  small.width = 200;
  small.height = Math.round((200 * crop.h) / crop.w);
  // Only watch the board and the space darts stick out into.
  const area = region(cal);
  inside = new Uint8Array(small.width * small.height);
  for (let y = 0; y < small.height; y++) for (let x = 0; x < small.width; x++) inside[y * small.width + x] = area[Math.min(cal.height - 1, Math.round(((y + 0.5) / small.height) * cal.height)) * cal.width + Math.min(cal.width - 1, Math.round(((x + 0.5) / small.width) * cal.width))];

  engine();
  waiting.clear();
  const { data, width, height } = pixels(grab(frozen));
  handler({ type: "setup", id: nextId++, img: { data, width, height }, taps: TAPS.map((t) => apply(cal.H, cornerMm(t.corner))), lens: cal.lens });
  seen = look();
  was = [seen, seen, seen];
  shots = [];
  playActions();
  arm("Hold still…");
  clearInterval(timer);
  timer = setInterval(tick, LOOK_MS);
}

function playActions() {
  actions(["Next visit", nextVisit], ["Recalibrate", aim], [`Share test (${visits})`, share]);
}

// Start a visit: once the picture is still, whatever is there is a clear board.
function arm(message) {
  epoch++;
  darts = [];
  arming = true;
  changedAt = rushedAt = 0;
  retry = null;
  stillSince = performance.now();
  render();
  status(message);
}

function tick() {
  if (video.readyState < 2 || document.hidden || $("picker").open) return;
  const now = performance.now(), g = look();
  if (moved(g, was[0], 14) > 4) stillSince = now;
  was = [was[1], was[2], g];
  const still = now - stillSince >= SETTLE_MS;

  if (arming) {
    if (!still || now - stillSince < 300) return;
    arming = false;
    seen = g;
    return send("clear");
  }
  if (moved(g, seen, 13) < 6) {
    changedAt = 0;
    retry = null;
    return;
  }
  changedAt = changedAt || now;
  if (waiting.size > 2) return; // it's catching up; this change will still be here

  if (still) {
    if (retry && moved(g, retry.g, 13) >= 6) retry = null; // it changed: that's a fresh look
    if (retry && now < retry.at) return;
    const extra = { at: now, waited: Boolean(retry?.waited), again: Boolean(retry?.again) };
    const note = { changedAt, before: seen, g };
    retry = null;
    seen = g;
    return send("look", extra, note);
  }
  // Something keeps moving (you, a curtain, the light). Don't wait forever.
  if (now - changedAt > RUSH_MS && now - rushedAt > 500) {
    rushedAt = now;
    send("look", { at: now, rushed: true }, { changedAt, g, rushed: true });
  }
}

function heard(m) {
  if (m.kind === "set") return;
  const ask = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.kind === "error") {
    console.error(m.message);
    return status("Something went wrong while measuring. Press Next visit to carry on.", "bad");
  }
  if (!ask || ask.epoch !== epoch) return;
  if (m.cal) {
    cal = { ...cal, ...m.cal };
    taps = TAPS.map((t) => toFull(apply(cal.H, cornerMm(t.corner))));
  }
  for (const d of m.darts || []) {
    const mine = darts.find((x) => x.id === d.id);
    if (mine) (mine.tip = d.tip), (mine.tail = d.tail);
  }
  const info = { moved: m.moved, found: m.found, grew: m.grew, left: m.left, took: Math.round(m.took), rushed: ask.rushed || undefined, delay: ask.changedAt ? Math.round(performance.now() - ask.changedAt) : undefined };
  const keep = (kind, more = {}) => keepShot(kind, ask.shot, { ...info, ...more });
  // Not dealt with yet: go back to comparing with the picture before it.
  const later = (ms, more) => {
    if (ask.rushed) return;
    seen = ask.before;
    retry = { at: performance.now() + ms, g: ask.g, ...more };
  };

  switch (m.kind) {
    case "clear":
      misses = 0;
      keep("empty");
      remember();
      render();
      return status("Ready. Throw your first dart.");
    case "lost":
      // Can't see the rings: someone's in the way, or it's gone dark.
      if (ask.type === "clear") arming = true;
      else later(500);
      if (++misses === 6) keep("lost");
      return status(misses > 5 ? "I can't make out the board. Is it lit, and is the phone still pointing at it?" : "Finding the board…", misses > 5 ? "warn" : "");
    case "blocked":
      later(BLOCKED_MS, { waited: true });
      return status("Something's in front of the board. I'll carry on when it clears.", "warn");
    case "carryon":
      keep("blocked");
      return status(darts.length ? "Carrying on. Next dart." : "Ready. Throw your first dart.");
    case "unsettled":
      return later(AGAIN_MS, { again: true });
    case "ignored":
      keep("ignored");
      return render();
    case "pulling":
      changedAt = 0;
      later(600, { again: true }); // keep checking until they're all out
      return status("Taking the darts out…");
    case "cleared":
      keep("cleared");
      return finish("Next visit, throw away.");
    case "darts":
      if (ask.rushed) seen = ask.g;
      changedAt = 0;
      return landed(m, keep);
  }
}

function landed(m, keep) {
  const fresh = m.fresh.map((d) => ({ id: d.id, dart: d.dart, sure: d.sure, why: d.why, tip: d.tip, tail: d.tail, guess: dartCode(d.dart), seen: { mm: d.mm, wire: d.wire, length: d.length, slim: d.slim } }));
  for (let i = 0; i < m.unread; i++) fresh.push({ dart: null, sure: false, why: ["couldn't read it"], guess: null });
  const added = [];
  for (const entry of fresh) {
    if (darts.length >= 3) {
      // Four can't be right: drop the one most likely to be a false alarm.
      const wrong = darts.findIndex((d) => !d.byHand && !added.includes(d) && (!d.dart || d.dart.seg === 0));
      const doubt = wrong >= 0 ? wrong : darts.findIndex((d) => !d.byHand && !added.includes(d) && !d.sure);
      if (doubt < 0) {
        if (!added.length) status("That's three darts. Take them out, or press Next visit.");
        continue;
      }
      const [gone] = darts.splice(doubt, 1);
      if (gone.shot) gone.shot.answer = "dropped";
    }
    darts.push(entry);
    added.push(entry);
    entry.shot = keep("dart", { guess: entry.guess, sure: entry.sure, why: entry.why, tip: entry.tip, tail: entry.tail, ...entry.seen, together: fresh.length });
  }
  render();
  if (!added.length) return;
  const doubtful = added.find((d) => !d.sure);
  if (added.some((d) => !d.dart)) status("A dart landed but I couldn't read it. Tap the box to enter it.", "warn");
  else if (doubtful) status(`Not certain: ${doubtful.why.join(", ")}. Tap the box if it's wrong.`, "warn");
  else status(darts.length === 3 ? "Take your darts out when you're ready." : "Got it. Next dart.");
  callOut(added);
}

function finish(message) {
  const had = darts.length, score = total();
  if (had) visits++;
  darts = [];
  render();
  playActions();
  status(had ? `That was ${score}. ${message}` : "Ready. Throw your first dart.");
}

function nextVisit() {
  const had = darts.length;
  finish("Next visit…");
  arm(had ? $("status").textContent : "Hold still…");
}

function render() {
  $("slots").replaceChildren(
    ...[0, 1, 2].map((i) => {
      const d = darts[i];
      const b = document.createElement("button");
      b.type = "button";
      b.className = `cam__slot${d ? (d.sure ? "" : " is-unsure") : " is-empty"}`;
      b.textContent = d ? (d.dart ? dartLabel(d.dart) : "?") : "+";
      b.setAttribute("aria-label", d ? `Dart ${i + 1}: ${d.dart ? spoken(d.dart) : "not read"}. Tap to correct` : `Add dart ${i + 1} by hand`);
      b.disabled = i > darts.length;
      b.onclick = () => pick(i);
      return b;
    })
  );
  $("total").textContent = total();
  sizeView();
  place();
  drawBoard();
  const r = view.width / 110;
  for (const d of darts) {
    if (!d.tip) continue;
    const [x, y] = toFull(d.tip), [a, b] = toFull(d.tail);
    vctx.lineWidth = r / 2.5;
    vctx.strokeStyle = d.sure ? "#fcf0d6" : "#e8b04e";
    vctx.beginPath();
    vctx.moveTo(x, y);
    vctx.lineTo(a, b);
    vctx.stroke();
    vctx.beginPath();
    vctx.arc(x, y, r, 0, 7);
    vctx.stroke();
  }
}

// ---------------------------------------------------------------- correcting

let picking = 0, mult = 1;

function button(label, fn, pressed) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.onclick = fn;
  if (pressed != null) b.setAttribute("aria-pressed", String(pressed));
  return b;
}
function pick(i) {
  picking = i;
  mult = darts[i]?.dart?.seg && darts[i].dart.seg !== 25 ? darts[i].dart.mult : 1;
  drawPicker();
  $("picker").showModal();
}
function drawPicker() {
  $("mults").replaceChildren(...["Single", "Double", "Treble"].map((l, i) => button(l, () => ((mult = i + 1), drawPicker()), mult === i + 1)));
  $("nums").replaceChildren(...Array.from({ length: 20 }, (_, i) => button(String(i + 1), () => choose(makeDart(i + 1, mult)))));
  $("extras").replaceChildren(
    button("25", () => choose(makeDart(25, 1))),
    button("Bull", () => choose(makeDart(25, 2))),
    button("Miss", () => choose(MISS)),
    ...(darts[picking] ? [button("Not a dart", () => remove())] : []),
    button("Cancel", () => $("picker").close())
  );
}
function choose(dart) {
  $("picker").close();
  const old = darts[picking];
  darts[picking] = { ...(old || {}), dart, sure: true, why: [], byHand: true };
  if (old?.shot) old.shot.answer = dartCode(dart);
  else darts[picking].shot = keepShot("missed", photo(grab()), { answer: dartCode(dart) });
  render();
  status("Corrected.");
  callOut([darts[picking]]);
}
function remove() {
  $("picker").close();
  const [old] = darts.splice(picking, 1);
  if (old?.shot) old.shot.answer = "none";
  if (old?.id) handler({ type: "forget", dart: old.id });
  render();
  status("Removed.");
}
$("picker").addEventListener("click", (e) => {
  if (e.target === $("picker")) $("picker").close();
});

// ---------------------------------------------------------------- test pictures

// Every picture it judged, with its guess and your correction, so the detector
// can be tuned on real throws. Nothing leaves the phone unless you share it.
function keepShot(kind, picture, info = {}) {
  const s = { kind, visit: visits, at: Math.round(performance.now()), ...info, picture: "" };
  picture.then((text) => (s.picture = text));
  shots.push(s);
  // Keep the darts; only the latest few of the pictures where nothing happened.
  const dull = shots.filter((x) => x.kind === "ignored");
  if (dull.length > 8) shots.splice(shots.indexOf(dull[0]), 1);
  if (shots.length > MAX_SHOTS) shots.splice(0, shots.length - MAX_SHOTS);
  return s;
}
// Squash a picture in the background, then let go of the big one (phones allow
// a page only so much memory for them).
function photo(c) {
  return new Promise((done) =>
    c.toBlob((blob) => {
      c.width = c.height = 0;
      if (!blob) return done("");
      const r = new FileReader();
      r.onload = () => done(r.result);
      r.onerror = () => done("");
      r.readAsDataURL(blob);
    }, "image/jpeg", 0.85)
  );
}

async function share() {
  // Nothing slow before navigator.share: iPhones only allow it straight from a tap.
  const { H, rings, angle, cameraMm, sharpened, lens } = cal;
  const data = { app: "reech-darts-camera", version: 3, build: BUILD, when: new Date().toISOString(), device: navigator.userAgent, camera: [video.videoWidth, video.videoHeight], crop, taps, cal: { H, rings, angle, cameraMm, sharpened, lens }, shots };
  const file = new File([JSON.stringify(data)], "darts-camera-test.json", { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  status("Saved darts-camera-test.json to your downloads.");
}

addEventListener("resize", () => view.width && place());
actions(["Start the camera", start, "primary"]);
$("build").textContent = `Test ${BUILD}`;
