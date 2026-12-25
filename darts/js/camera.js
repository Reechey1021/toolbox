// camera.js
// The camera scoring test page (camera.html). Kept apart from the main app
// until it's accurate enough to become a fourth way to score.
//
//   1. start the camera     2. tap four points     3. throw
//
// While playing it watches a tiny copy of the picture for movement. When
// something changed and the picture has settled, it finds the board again (so
// the phone can be nudged), then compares full-size pictures from before and
// after (engine/vision.js) to find the dart.

import { calibrate, realign, shift, findDart, dartMask, apply, cornerMm, TAPS } from "./engine/vision.js";
import { makeDart, MISS, dartLabel, dartCode } from "./engine/board.js";
import { say, unlock, clips } from "./services/caller.js";
import { keepAwake } from "./services/device.js";

const $ = (id) => document.getElementById(id);
const root = $("cam"), video = $("video"), view = $("view"), loupe = $("loupe"), stage = $("stage");
const vctx = view.getContext("2d");

const BUILD = 3; // shown at the top of the page: bump it with every update
const SAVED = "reech-darts-camera-v1";
const WORK = 1200; // long side of the picture used for finding darts
const LOOK_MS = 90; // how often to look for movement
const SETTLE_MS = 380; // still for this long before measuring
const BLOCKED_MS = 1500; // carry on after a big change has sat still this long
const SAG_MS = 1300; // a dart that moves this soon after landing is the same dart
const DART_MM2 = 350; // a dart changes at least this much of the picture
const MAX_SHOTS = 60;

let taps = []; // full camera picture, px
let frozen = null; // canvas of the still used to calibrate
let full = null; // calibration on the full picture
let crop = null; // { x, y, w, h, k } board area of the full picture, and its scale
let cal = null; // calibration on the cropped picture
let timer = 0;

// Pictures are kept with the calibration they were taken at: { img, cal }.
let empty = null, last = null; // the board with no darts, and as last seen
let darts = []; // { dart, sure, why, mm, tip, tail, area, guess, byHand }
let pulling = false; // darts are coming out
let arming = false; // waiting for stillness, then taking the board as clear
let blockedAt = 0, landedAt = 0, misses = 0;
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

async function callOut(entry) {
  const id = ++callId;
  await speak(!entry.dart ? "Didn't catch that one" : entry.sure ? spoken(entry.dart) : `${spoken(entry.dart)}? Please check`);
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
  const old = load();
  step("aim");
  if (old && old.w === video.videoWidth && old.h === video.videoHeight) {
    status("Is the phone in the same place as last time?");
    actions(["Same place", () => (freeze(), (taps = old.taps), fit())], ["It moved", aim, "primary"]);
  } else aim();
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
  clearView();
  step("aim");
  status("Get the whole board in view with some space to its right, where the flights will be. Then take the picture.");
  actions(["Take the picture", () => (freeze(), askTap()), "primary"]);
}

function freeze() {
  frozen = canvas(video.videoWidth, video.videoHeight);
  frozen.getContext("2d", { willReadFrequently: true }).drawImage(video, 0, 0);
}

// ---------------------------------------------------------------- calibrating

function sizeView() {
  view.width = video.videoWidth || 3;
  view.height = video.videoHeight || 4;
}
function clearView() {
  sizeView();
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
  if (taps.length === 4) return fit();
  const [a, b] = TAPS[taps.length].between;
  status(`${taps.length + 1} of 4. Touch where ${a} and ${b} meet, on the outside edge of the double ring. Slide to line it up, then let go.`);
  actions(...(taps.length ? [["Undo last point", () => (taps.pop(), askTap())]] : []), ["New picture", aim]);
}

function drawTaps(live = null) {
  sizeView();
  place();
  vctx.drawImage(frozen, 0, 0);
  const r = view.width / 90;
  [...taps, ...(live ? [live] : [])].forEach(([x, y]) => {
    vctx.lineWidth = r / 3;
    vctx.strokeStyle = "#0e2632";
    vctx.fillStyle = "#e8b04e";
    vctx.beginPath();
    vctx.arc(x, y, r, 0, 7);
    vctx.fill();
    vctx.stroke();
  });
}

function drawLoupe([x, y]) {
  const c = loupe.getContext("2d"), s = loupe.width, span = view.width / 9;
  c.imageSmoothingEnabled = false;
  c.fillStyle = "#0e2632";
  c.fillRect(0, 0, s, s);
  c.drawImage(frozen, x - span / 2, y - span / 2, span, span, 0, 0, s, s);
  for (const [w, col] of [[6, "#0e2632"], [2, "#fcf0d6"]]) {
    c.lineWidth = w;
    c.strokeStyle = col;
    c.beginPath();
    c.moveTo(s / 2, s / 2 - 34);
    c.lineTo(s / 2, s / 2 + 34);
    c.moveTo(s / 2 - 34, s / 2);
    c.lineTo(s / 2 + 34, s / 2);
    c.stroke();
  }
  loupe.dataset.side = x < view.width / 2 ? "right" : "left";
  loupe.hidden = false;
}

function pointer(e) {
  const r = view.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * view.width, ((e.clientY - r.top) / r.height) * view.height];
}
let dragging = false;
view.addEventListener("pointerdown", (e) => {
  if (root.dataset.step !== "tap" || taps.length > 3) return;
  dragging = true;
  view.setPointerCapture(e.pointerId);
  drawTaps(pointer(e));
  drawLoupe(pointer(e));
});
view.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  drawTaps(pointer(e));
  drawLoupe(pointer(e));
});
const drop = (e) => {
  if (!dragging) return;
  dragging = false;
  loupe.hidden = true;
  if (e.type === "pointerup") taps.push(pointer(e));
  askTap();
};
view.addEventListener("pointerup", drop);
view.addEventListener("pointercancel", drop);

function grab(source = video) {
  const c = canvas(crop.w * crop.k, crop.h * crop.k);
  c.getContext("2d", { willReadFrequently: true }).drawImage(source, crop.x, crop.y, crop.w, crop.h, 0, 0, c.width, c.height);
  return c;
}

function fit() {
  const W = frozen.width, H = frozen.height;
  full = calibrate(pixels(frozen), taps);
  const redo = (msg) => {
    status(msg, "bad");
    actions(["Tap again", () => ((taps = []), askTap()), "primary"], ["New picture", aim]);
  };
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
  if (cal.sharpened) status("Do the lines sit on your board's wires?");
  else status("The lines don't match the red and green rings. One of the four points was probably in the wrong place, so tap again.", "warn");
  actions(["Tap again", () => ((taps = []), askTap())], ["Looks right", play, "primary"]);
  $("note").textContent = `Camera is about ${Math.round(Math.hypot(...cal.cameraMm) / 10)} cm from the bull, ${Math.round(cal.angle)}° off straight on.`;
  remember();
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

// ---------------------------------------------------------------- playing

const small = canvas(1, 1);
let was = null, seen = null, stillSince = 0;

function look() {
  const c = small.getContext("2d", { willReadFrequently: true });
  c.drawImage(video, crop.x, crop.y, crop.w, crop.h, 0, 0, small.width, small.height);
  const p = c.getImageData(0, 0, small.width, small.height).data;
  const g = new Float32Array(p.length / 4);
  let sum = 0;
  for (let i = 0; i < g.length; i++) sum += g[i] = p[i * 4] * 0.3 + p[i * 4 + 1] * 0.59 + p[i * 4 + 2] * 0.11;
  const k = 110 / Math.max(1, sum / g.length); // ignore overall brightness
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
  was = seen = look();
  shots = [];
  arm("Hold still…");
  playActions();
  clearInterval(timer);
  timer = setInterval(tick, LOOK_MS);
}

function playActions() {
  actions(["Next visit", () => nextVisit(true)], ["Recalibrate", aim], [`Share test (${visits})`, share]);
}

// Start a visit: once the picture is still, whatever is there is a clear board.
function arm(message) {
  darts = [];
  pulling = false;
  blockedAt = 0;
  arming = true;
  stillSince = performance.now();
  render();
  status(message);
}

function tick() {
  if (video.readyState < 2 || document.hidden || $("picker").open) return;
  const now = performance.now(), g = look();
  if (moved(g, was, 16) > 5) stillSince = now;
  was = g;
  if (now - stillSince < SETTLE_MS) return;
  if (arming) {
    seen = g;
    return clearBoard();
  }
  const waited = blockedAt && now - blockedAt > BLOCKED_MS;
  if (!waited && moved(g, seen, 13) < 6) return;
  seen = g;
  measure(waited);
}

function clearBoard() {
  arming = false;
  const shot = grab(), img = pixels(shot);
  const found = follow(img);
  if (!found.found && cal.sharpened) {
    arming = true;
    stillSince = performance.now();
    if (++misses > 4) status("I can't make out the board. Is it lit, and is the phone still pointing at it?", "warn");
    return;
  }
  misses = 0;
  empty = last = { img, cal };
  keepShot("empty", shot, { moved: found.by, found: found.found });
  render();
  status("Ready. Throw your first dart.");
}

// Find the board in this picture and move everything along with it.
function follow(img) {
  const to = realign(img, cal);
  if (to.found && to.by > 0.4) {
    for (const d of darts) {
      if (!d.tip) continue;
      d.tip = apply(to.cal.H, apply(cal.Hinv, d.tip));
      d.tail = apply(to.cal.H, apply(cal.Hinv, d.tail));
    }
    cal = to.cal;
    taps = TAPS.map((t) => toFull(apply(cal.H, cornerMm(t.corner))));
    remember();
  }
  return to;
}
const lined = (o) => (o.cal === cal ? o.img : shift(o.img, o.cal, cal));

// Your darts are all the same length, so clear readings teach it what to expect
// when a tip is hidden.
let lengths = [];
function usualLength() {
  if (lengths.length < 2) return 0;
  return [...lengths].sort((a, b) => a - b)[lengths.length >> 1];
}

function measure(waited) {
  const shot = grab(), img = pixels(shot);
  const nudge = follow(img);
  if (!nudge.found && cal.sharpened) {
    // Can't see the rings: someone's in the way, or it's gone dark. Don't guess,
    // and don't forget what the board looked like. Keep trying.
    if (waited) keepShot("lost", shot, {});
    blockedAt = performance.now();
    return status(waited ? "I can't make out the board. Is it lit, and is the phone still pointing at it?" : "Finding the board…", waited ? "warn" : "");
  }
  const info = { moved: nudge.by, found: nudge.found };
  const here = { img, cal };
  const clear = lined(empty), before = lined(last);
  const px2 = cal.pxPerMm ** 2;
  const mask = dartMask(clear, before, cal);
  const had = darts.length || pulling ? mask.area : 0;
  const now = dartMask(clear, img, cal).area;

  if (darts.length || pulling) {
    if (now < had * 0.3 || now < 120 * px2) {
      keepShot("cleared", shot, info);
      return nextVisit(false);
    }
    if (pulling || now < had * 0.75) {
      pulling = true;
      last = here;
      return status("Taking the darts out…");
    }
  }

  const hit = findDart(before, img, cal, darts.length ? mask.mask : null, darts, usualLength());
  const grew = now - had;
  Object.assign(info, { kind2: hit.kind, area: hit.area, grew: grew / px2 });

  if (hit.kind === "big") {
    if (!waited) {
      blockedAt = blockedAt || performance.now();
      return status("Something's in front of the board. I'll carry on when it clears.", "warn");
    }
    // It's not going away, so it's the new normal.
    blockedAt = 0;
    last = here;
    if (!darts.length) empty = here;
    keepShot("blocked", shot, info);
    return status(darts.length ? "Carrying on. Next dart." : "Ready. Throw your first dart.");
  }
  blockedAt = 0;

  // A "miss" with hardly anything new in the picture is a flicker, not a dart.
  const flicker = hit.kind === "dart" && hit.dart.seg === 0 && grew < DART_MM2 * px2;
  if (flicker || (hit.kind === "none" && grew < DART_MM2 * px2)) {
    keepShot("ignored", shot, info); // light, a wobble, someone's shadow
    last = here;
    if (!darts.length) empty = here;
    return;
  }

  // A dart that's only sagged isn't a new one. That happens straight after it
  // lands; another throw takes longer, even one right beside it.
  const typical = darts.reduce((s, d) => s + (d.area || 0), 0) / (darts.length || 1);
  const same = hit.kind === "dart" && grew < typical * 0.3 && performance.now() - landedAt < SAG_MS ? darts.find((d) => d.mm && Math.hypot(d.mm[0] - hit.mm[0], d.mm[1] - hit.mm[1]) < 14) : null;
  last = here;
  if (same) {
    keepShot("settled", shot, { ...info, guess: dartCode(hit.dart) });
    return;
  }

  const entry =
    hit.kind === "dart"
      ? { dart: hit.dart, sure: hit.sure, why: hit.why, mm: hit.mm, tip: hit.tip, tail: hit.tail, area: grew, guess: dartCode(hit.dart) }
      : { dart: null, sure: false, why: ["couldn't read it"], area: grew, guess: null };
  if (darts.length >= 3) {
    // Four can't be right: drop the one most likely to be a false alarm.
    const wrong = darts.findIndex((d) => !d.byHand && (!d.dart || d.dart.seg === 0));
    const doubt = wrong >= 0 ? wrong : darts.findIndex((d) => !d.byHand && !d.sure);
    if (doubt < 0) return status("That's three darts. Take them out, or press Next visit.");
    const [gone] = darts.splice(doubt, 1);
    if (gone.shot) gone.shot.answer = "dropped";
  }
  darts.push(entry);
  if (entry.sure && hit.length > 110) lengths = [...lengths, hit.length].slice(-15);
  landedAt = performance.now();
  entry.shot = keepShot("dart", shot, { ...info, guess: entry.guess, sure: entry.sure, why: entry.why, tip: hit.tip, tail: hit.tail, mm: hit.mm, wire: hit.wire, length: hit.length, share: hit.share, slim: hit.slim });
  render();
  status(
    !entry.dart ? "A dart landed but I couldn't read it. Tap the box to enter it." : entry.sure ? (darts.length === 3 ? "Take your darts out when you're ready." : "Got it. Next dart.") : `Not certain: ${entry.why.join(", ")}. Tap the box if it's wrong.`,
    entry.sure ? "" : "warn"
  );
  callOut(entry);
}

function nextVisit(byHand) {
  const had = darts.length, score = total();
  if (had) visits++;
  playActions();
  arm(had ? `That was ${score}. Next visit…` : byHand ? "Hold still…" : "Next visit…");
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
  else darts[picking].shot = keepShot("missed", grab(), { answer: dartCode(dart) });
  render();
  status("Corrected.");
  callOut(darts[picking]);
}
function remove() {
  $("picker").close();
  const [old] = darts.splice(picking, 1);
  if (old?.shot) old.shot.answer = "none";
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
  const s = { kind, visit: visits, ...info, picture: (picture || grab()).toDataURL("image/jpeg", 0.85) };
  shots.push(s);
  if (shots.length > MAX_SHOTS) shots.splice(0, shots.length - MAX_SHOTS);
  return s;
}

async function share() {
  const { H, rings, angle, cameraMm, sharpened, lens } = cal;
  const data = { app: "reech-darts-camera", version: 2, build: BUILD, when: new Date().toISOString(), device: navigator.userAgent, camera: [video.videoWidth, video.videoHeight], crop, taps, cal: { H, rings, angle, cameraMm, sharpened, lens }, shots };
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
