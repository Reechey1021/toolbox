// screens/game/cameraSetup.js
// Setting up camera scoring, over the whole screen: asks for the camera, shows
// where it thinks the board is, and lets you confirm, fine-tune or start again.
//
//   aim     live picture, looking for the board by itself: where it was last time, then anywhere
//   tap     a still: tap four points, roughly (only if it can't find the board, or gets it wrong)
//   check   the lines over the live picture, following the board until you confirm
//   tune    one point at a time, much bigger, moving slower than your finger

import { h, replaceChildren } from "../../ui/dom.js";
import { openSheet } from "../../ui/components.js";
import { calibrate, snap, findBoard, matchScore, fitHomography, apply, cornerMm, TAPS } from "../../engine/vision.js";
import { openCamera, cameraStream, takeStill, pictureSize, pixels, lastTaps, fitBoard } from "../../services/dartcam.js";

const ZOOM = 9; // fine-tuning: how much bigger than the whole picture
const GENTLE = 0.45; // and how much of your finger's movement it follows
const HALF = 0.5; // the live check works on a half-size picture

// Resolves with a board for watchBoard(), or null if closed.
export function openCameraSetup() {
  const video = h("video", { class: "camsetup__video", muted: true, playsInline: true, autoplay: true });
  video.setAttribute("playsinline", "");
  const view = h("canvas", { class: "camsetup__view" });
  const stage = h("div", { class: "camsetup__stage" }, video, view);
  const statusEl = h("p", { class: "camsetup__status", role: "status", "aria-live": "polite" });
  const actionsEl = h("div", { class: "camsetup__actions" });
  const byHand = h("button", { type: "button", class: "btn btn--ghost camsetup__byhand", hidden: true, onclick: () => ((step = ""), tap()) }, "Tap the corners instead");
  const ctx = view.getContext("2d");

  let step = "start";
  let taps = []; // full picture, px
  let still = null; // canvas
  let fresh = false; // starting over: don't begin from where it was last time
  let aimedAt = 0;
  let fixed = null; // a board that only fits by hand: nothing to follow live
  let shown = null; // { cal, scale } the lines on screen
  let lostAt = 0, snapAt = 0, loop = 0;
  let tuning = 0, before = null;
  let from = null; // where the finger was
  let confirmBtn = null;
  let closed = false;

  const sheet = openSheet({ title: "Camera scoring", className: "sheet--camera", focus: false, body: [stage, statusEl, actionsEl, byHand] });
  const done = sheet.closed.then((board) => {
    closed = true;
    clearTimeout(loop);
    removeEventListener("resize", redraw);
    video.srcObject = null;
    return board ?? null;
  });

  const status = (text, tone = "") => {
    if (statusEl.textContent !== text) statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  };
  function actions(...list) {
    byHand.hidden = step !== "check" && step !== "aim";
    replaceChildren(
      actionsEl,
      list.map(([label, fn, tone = "quiet"]) => h("button", { type: "button", class: ["btn", `btn--${tone}`], onclick: fn }, label))
    );
    return actionsEl.lastElementChild;
  }

  // ---------------------------------------------------------------- drawing
  // The canvas covers the stage. fitIn() is how the picture sits in it.

  function size() {
    const r = Math.min(2, devicePixelRatio || 1);
    view.width = Math.max(1, Math.round(stage.clientWidth * r));
    view.height = Math.max(1, Math.round(stage.clientHeight * r));
  }
  function fitIn() {
    const [W, H] = pictureSize();
    const k = Math.min(view.width / W, view.height / H);
    return { k, x: (view.width - W * k) / 2, y: (view.height - H * k) / 2 };
  }
  const place = ({ k, x, y }) => ctx.setTransform(k, 0, 0, k, x, y);
  const mm = (r, deg) => [r * Math.sin((deg * Math.PI) / 180), -r * Math.cos((deg * Math.PI) / 180)];

  function drawLines(cal, scale, t) {
    place(t);
    const at = (r, deg) => apply(cal.H, mm(r, deg)).map((v) => v * scale);
    ctx.lineWidth = 2.2 / t.k;
    ctx.strokeStyle = "rgba(0, 255, 255, 0.9)";
    ctx.beginPath();
    for (const ring of [() => cal.bull, () => cal.outerBull, ...["trebleIn", "trebleOut", "doubleIn", "doubleOut"].map((n) => (i) => cal.rings[n][i])]) {
      for (let a = 0; a <= 360; a += 3) {
        const p = at(ring(Math.floor((a + 9) / 18) % 20), a);
        a ? ctx.lineTo(...p) : ctx.moveTo(...p);
      }
    }
    for (let i = 0; i < 20; i++) {
      ctx.moveTo(...at(cal.outerBull, i * 18 - 9));
      ctx.lineTo(...at(cal.rings.doubleOut[i], i * 18 - 9));
    }
    ctx.stroke();
    // Mark the 20, so a board found the wrong way round is obvious.
    const [x, y] = at(190, 0);
    const px = 34 / t.k;
    ctx.font = `800 ${px}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = px / 4;
    ctx.strokeStyle = "#0e2632";
    ctx.fillStyle = "#00ffff";
    ctx.strokeText("20", x, y);
    ctx.fillText("20", x, y);
  }

  function redraw() {
    if (closed || !stage.isConnected) return;
    size();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, view.width, view.height);
    if (step === "tune") return drawTune();
    const t = fitIn();
    if (still && (step === "tap" || fixed)) {
      place(t);
      ctx.drawImage(still, 0, 0);
    }
    if (step === "tap") {
      const r = 7 / t.k;
      for (const [x, y] of taps) {
        ctx.lineWidth = r / 3;
        ctx.strokeStyle = "#0e2632";
        ctx.fillStyle = "#e8b04e";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 7);
        ctx.fill();
        ctx.stroke();
      }
    }
    if (step === "check" && shown) drawLines(shown.cal, shown.scale, t);
  }

  function drawTune() {
    const [W] = pictureSize();
    const [x, y] = taps[tuning];
    const cw = view.width, ch = view.height;
    const k = Math.max(cw, ch * 0.75) / (W / ZOOM);
    ctx.fillStyle = "#0a2d40";
    ctx.fillRect(0, 0, cw, ch);
    ctx.setTransform(k, 0, 0, k, cw / 2 - x * k, ch / 2 - y * k);
    ctx.drawImage(still, 0, 0);
    // The board as these four points have it.
    const M = fitHomography(TAPS.map((t) => cornerMm(t.corner)), taps);
    if (M) {
      ctx.lineWidth = 2 / k;
      ctx.strokeStyle = "rgba(0, 255, 255, 0.8)";
      ctx.beginPath();
      for (let a = 0; a <= 360; a += 1.5) ctx.lineTo(...apply(M, mm(170, a)));
      for (let i = 0; i < 20; i++) {
        ctx.moveTo(...apply(M, cornerMm(i, 100)));
        ctx.lineTo(...apply(M, cornerMm(i, 170)));
      }
      ctx.stroke();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const s = Math.min(cw, ch);
    for (const [w, col] of [[s / 110, "#0e2632"], [s / 330, "#fcf0d6"]]) {
      ctx.lineWidth = w;
      ctx.strokeStyle = col;
      ctx.beginPath();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        ctx.moveTo(cw / 2 + (dx * s) / 60, ch / 2 + (dy * s) / 60);
        ctx.lineTo(cw / 2 + (dx * s) / 9, ch / 2 + (dy * s) / 9);
      }
      ctx.stroke();
    }
  }

  // ---------------------------------------------------------------- finding the board live

  // Is the board where these points say, or near enough to slide onto it?
  function find(points) {
    const img = pixels(takeStill(HALF));
    const small = points.map((p) => p.map((v) => v * HALF));
    const corners = (c) => TAPS.map((t) => apply(c.H, cornerMm(t.corner)));
    const good = (c) => c && c.sharpened && c.ringsRead >= 24 && matchScore(img, corners(c)) >= 0.84;
    let c = calibrate(img, small);
    if (!good(c)) {
      if (performance.now() - snapAt < 800) return undefined; // don't know yet
      const s = snap(img, small);
      snapAt = performance.now();
      c = s.score >= 0.88 ? calibrate(img, s.taps) : null;
      if (!good(c)) return null;
    }
    return { cal: c, taps: corners(c).map((p) => p.map((v) => v / HALF)) };
  }

  // Look for a board anywhere in the picture, with nothing to go on.
  function seek() {
    const scale = 480 / Math.max(...pictureSize());
    const r = findBoard(pixels(takeStill(scale)));
    if (!r) return null;
    snapAt = 0;
    return find(r.taps.map((p) => p.map((v) => v / scale)));
  }

  function follow() {
    clearTimeout(loop);
    if (closed) return;
    const looking = step === "aim" || (step === "check" && !fixed);
    if (looking && !document.hidden) {
      const near = step === "check" ? taps : fresh ? null : lastTaps();
      let f = near && find(near);
      if (!f && (step === "aim" || (lostAt && performance.now() - lostAt > 500))) f = seek();
      if (closed) return;
      if (f) {
        taps = f.taps;
        shown = { cal: f.cal, scale: 1 / HALF };
        lostAt = 0;
        if (step === "aim") return check();
        ready(true);
        redraw();
      } else if (step === "check") {
        lostAt = lostAt || performance.now();
        if (performance.now() - lostAt > 1200) {
          shown = null;
          ready(false);
          redraw();
        }
      }
    }
    if (step === "aim" && performance.now() - aimedAt > 6000) status("I can't find the board yet. Get the whole of it in view, with its light on. Or tap the corners instead.", "warn");
    loop = setTimeout(follow, 160);
  }

  // ---------------------------------------------------------------- steps

  async function begin() {
    step = "start";
    status("Starting the camera. Your phone will ask if that's OK.");
    actions(["Cancel", () => sheet.close(null)]);
    try {
      await openCamera();
    } catch (err) {
      if (closed) return;
      status(err.message, "bad");
      actions(["Cancel", () => sheet.close(null)], ["Try again", begin, "primary"]);
      return;
    }
    if (closed) return;
    video.srcObject = cameraStream();
    video.play().catch(() => {});
    aim();
  }

  function aim(startOver = false) {
    step = "aim";
    fresh = startOver;
    aimedAt = performance.now();
    lostAt = 0;
    taps = [];
    still = fixed = shown = null;
    redraw();
    status("Looking for your board. Put the phone where it'll stay, with the whole board in view and some space beside it for the flights.");
    actions(["Cancel", () => sheet.close(null)]);
    clearTimeout(loop);
    loop = setTimeout(follow, 60);
  }

  function tap() {
    if (step !== "tap") {
      still = takeStill();
      taps = [];
      fixed = shown = null;
    }
    step = "tap";
    redraw();
    if (taps.length === 4) {
      taps = snap(pixels(still), taps).taps;
      return settle();
    }
    const [a, b] = TAPS[taps.length].between;
    status(`${taps.length + 1} of 4. Tap where ${a} and ${b} meet, on the outside edge of the double ring. Roughly is fine, it snaps to the wires.`);
    actions(["Find it for me", () => aim(true)], ["New picture", () => ((step = ""), tap())], ...(taps.length ? [["Undo", () => (taps.pop(), tap())]] : []));
  }

  // Points chosen by hand: does the board fit them?
  function settle() {
    const b = fitBoard(still, taps);
    if (!b) {
      status("Those points don't make a board. Try again, in order.", "bad");
      actions(["Find it for me", () => aim(true)], ["Tap again", () => ((taps = []), tap()), "primary"]);
      return;
    }
    taps = b.taps;
    // If the colours can't be read, trust the points and keep to this picture.
    fixed = b.cal.sharpened ? null : b;
    shown = { cal: b.full, scale: 1 };
    check();
  }

  function check() {
    step = "check";
    lostAt = 0;
    confirmBtn = actions(["Recalibrate", () => aim(true)], ["Fine-tune", tune], ["Confirm", confirm, "primary"]);
    ready(true);
    redraw();
    if (!fixed) follow();
  }

  function ready(ok) {
    if (confirmBtn) confirmBtn.disabled = !ok;
    if (!ok) status("I've lost the board. Point the camera at it, or recalibrate.", "warn");
    else if (fixed) status("The lines don't match the red and green rings. Fine-tune the points, or confirm if they look right.", "warn");
    else status("Do the lines sit on the wires, with 20 at the top? No darts in the board, then confirm.");
  }

  function confirm() {
    if (fixed) return sheet.close(fixed);
    const b = fitBoard(takeStill(), taps);
    if (!b || !b.cal.sharpened) return status("Hold the phone still, then confirm again.", "warn");
    sheet.close(b);
  }

  function tune() {
    still = fixed ? still : takeStill();
    before = taps.map((p) => [...p]);
    tuneAt(0);
  }
  function tuneAt(i) {
    step = "tune";
    tuning = i;
    const [a, b] = TAPS[i].between;
    status(`Point ${i + 1} of 4: ${a} and ${b}. Drag anywhere until the cross sits where they meet, on the outside edge of the ring.`);
    actions(
      i ? ["Back", () => tuneAt(i - 1)] : ["Cancel", () => ((taps = before), settle())],
      i < 3 ? ["Next point", () => tuneAt(i + 1), "primary"] : ["Done", settle, "primary"]
    );
    redraw();
  }

  // ---------------------------------------------------------------- touch

  view.addEventListener("pointerdown", (e) => {
    from = [e.clientX, e.clientY];
    view.setPointerCapture(e.pointerId);
  });
  view.addEventListener("pointermove", (e) => {
    if (!from || step !== "tune") return;
    const [W] = pictureSize();
    const css = Math.max(stage.clientWidth, stage.clientHeight * 0.75);
    const k = (W / ZOOM / css) * GENTLE;
    taps[tuning] = [taps[tuning][0] - (e.clientX - from[0]) * k, taps[tuning][1] - (e.clientY - from[1]) * k];
    from = [e.clientX, e.clientY];
    redraw();
  });
  view.addEventListener("pointerup", (e) => {
    if (from && step === "tap" && taps.length < 4) {
      const r = view.getBoundingClientRect(), t = fitIn(), s = view.width / r.width;
      taps.push([((e.clientX - r.left) * s - t.x) / t.k, ((e.clientY - r.top) * s - t.y) / t.k]);
      tap();
    }
    from = null;
  });
  view.addEventListener("pointercancel", () => (from = null));
  // Stop the phone selecting the picture or opening its menu under a resting finger.
  for (const t of ["touchstart", "touchmove"]) stage.addEventListener(t, (e) => e.preventDefault(), { passive: false });
  for (const t of ["contextmenu", "selectstart", "dragstart"]) stage.addEventListener(t, (e) => e.preventDefault());
  addEventListener("resize", redraw);

  begin();
  return done;
}
