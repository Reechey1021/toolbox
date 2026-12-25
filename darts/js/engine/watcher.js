// engine/watcher.js
// Follows a dartboard through a visit, one picture at a time: finds the board
// again if the phone was nudged, spots new darts, notices them being pulled
// out. Runs in a background worker (cameraWorker.js).
//
// Pictures come in two kinds. "Still": nothing is moving, so anything new can
// be judged. "Moving": you're walking up, or reaching in. Those are still worth
// a look, because a clearly readable dart or an empty board is just as true
// while something else moves; whatever isn't clear waits.
//
// Pure module: no DOM, no storage. Safe to import anywhere, including tests.

import { calibrate, realign, shift, region, findDarts, dartMask, presence, patch, apply } from "./vision.js";

const DART_MM2 = 350; // a dart changes at least this much of the picture
const SAG_MS = 1300; // a dart that moves this soon after landing is the same dart
const NUDGE_PX = 0.7; // smaller moves don't matter: edges are allowed that much
const AGREE_MS = 70; // two looks this far apart have to agree while things move
const DOUBT_MS = 350; // or this far, for a dart it isn't certain of
const AGREE_MM = 5;
const GONE = 0.45; // a dart showing less than this much of itself has gone (in: 0.8 and up, gone: 0.15 at most)
const REAL = 0.3; // and a new one has to show at least this much
const ADOPT_MS = 1200; // after a visit, a changed board that's this still is the new empty one

// Is what's new in one place, the size of a dart, or spread about like a change
// in the light? The share of it that fits in a window 130 mm square.
function compact(mask, minus, w, cal) {
  const cell = Math.max(4, Math.round(13 * cal.pxPerMm)), gw = Math.ceil(w / cell), gh = Math.ceil(mask.length / w / cell);
  const n = new Float32Array(gw * gh);
  let all = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] && !(minus && minus[i])) n[((((i / w) | 0) / cell) | 0) * gw + (((i % w) / cell) | 0)]++, all++;
  let best = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let s = 0;
    for (let yy = y; yy < Math.min(gh, y + 10); yy++) for (let xx = x; xx < Math.min(gw, x + 10); xx++) s += n[yy * gw + xx];
    if (s > best) best = s;
  }
  return all ? best / all : 0;
}

export function createWatcher() {
  let cal = null;
  // Pictures are kept with the calibration they were taken at.
  let empty = null, last = null;
  let darts = []; // { id, tip, tail, mm, area, there }
  let pulling = false;
  let peak = 0; // how much the darts covered before any came out
  let goneAt = 0; // when every dart first looked gone
  let leaving = 0; // the board was cleared while someone was still in the picture
  let maybe = null; // { at, darts }: read while moving, waiting for a second look to agree
  let lengths = [];
  let landedAt = -1e9;
  let nextId = 1;
  let standing = null; // { mask, area } of what's in the board in `last`

  const lined = (o) => {
    if (o.cal !== cal) (o.img = shift(o.img, o.cal, cal)), (o.cal = cal);
    return o.img;
  };
  // Your darts are all the same length, so clear readings teach it what to
  // expect when a tip is hidden.
  const usual = () => (lengths.length < 2 ? 0 : [...lengths].sort((a, b) => a - b)[lengths.length >> 1]);

  function follow(img) {
    const to = realign(img, cal);
    if (to.found && to.by > NUDGE_PX) {
      for (const d of darts) {
        d.tip = apply(to.cal.H, apply(cal.Hinv, d.tip));
        d.tail = apply(to.cal.H, apply(cal.Hinv, d.tail));
      }
      cal = to.cal;
      standing = null;
    }
    return { found: to.found || !cal.sharpened, moved: to.by };
  }
  // What the page needs to draw the board.
  const plain = () => ({ H: cal.H, rings: cal.rings, bull: cal.bull, outerBull: cal.outerBull });
  const say = (kind, info, more = {}) => ({ kind, ...info, ...more, cal: plain() });

  function wipe(picture) {
    if (picture) empty = picture;
    last = { img: empty.img, cal: empty.cal };
    standing = null;
    darts = [];
    pulling = false;
    peak = goneAt = 0;
    maybe = null;
  }

  return {
    setup(img, taps, lens) {
      cal = calibrate(img, taps, lens);
      region(cal);
      empty = last = null;
      darts = [];
      lengths = [];
      // Run everything once so the first dart isn't the slow one.
      for (let i = 0; i < 2; i++) findDarts(img, img, cal), dartMask(img, img, cal);
    },

    // Take this picture as the board with no darts in it.
    clear(img) {
      const info = follow(img);
      if (!info.found) return say("lost", info);
      wipe({ img, cal });
      leaving = 0;
      return say("clear", info);
    },

    // The page has seen the board looking empty and quiet since the last visit.
    calm() {
      leaving = 0;
    },

    forget(id) {
      darts = darts.filter((d) => d.id !== id);
    },

    // Work that can be done before the next picture needs it.
    prepare() {
      if (empty && last && darts.length && !standing) standing = dartMask(lined(empty), lined(last), cal);
    },

    // o.at: when it was taken (ms). o.waited: a big change has sat still for a while.
    // o.again: a second look at something it couldn't read.
    // o.moving: { data, w, h }, a small mask of what's moving; absent if it's still.
    // o.focus: [x0, y0, x1, y1] from 0 to 1, where the picture changed.
    look(img, { at = 0, waited = false, again = false, moving = null, focus = null } = {}) {
      if (!empty) return this.clear(img);
      const info = follow(img);
      if (!info.found) return moving ? say("unsettled", info) : say("lost", info);
      const px2 = cal.pxPerMm ** 2;
      const here = { img, cal };
      const clear = lined(empty);

      // Are the darts still in? Asked dart by dart, so it can be answered with an
      // arm in the way or you still standing there.
      if (darts.length) {
        const gone = darts.filter((d) => presence(clear, img, cal, d) < d.there * GONE).length;
        if (gone === darts.length) {
          if (!goneAt) goneAt = at;
          if (moving && at - goneAt < AGREE_MS) return say("unsettled", info, { soon: true });
          // Keep the old picture of the empty board: you may still be in this one.
          if (moving || dartMask(clear, img, cal).area > 200 * px2) {
            wipe(null);
            leaving = at;
          } else {
            wipe(here);
            leaving = 0;
          }
          return say("cleared", info);
        }
        goneAt = 0;
        if (gone || (pulling && moving)) {
          pulling = true;
          return say("pulling", info);
        }
      }

      const before = lined(last);
      if ((darts.length || pulling) && !standing) standing = dartMask(clear, before, cal);
      const had = standing ? standing.area : 0;
      let now = null;
      const nowMask = () => (now ??= dartMask(clear, img, cal));

      if (!moving && pulling) {
        // Some came out, and the rest look like they're staying: a dart fell, or
        // was taken back. (Or it couldn't be read, so only its size is known.)
        peak = Math.max(peak, had);
        if (nowMask().area < peak * (again ? 0.45 : 0.3) || nowMask().area < 120 * px2) {
          wipe(here);
          return say("cleared", info);
        }
        if (!again) return say("pulling", info);
      } else if (!moving && !darts.length && had > DART_MM2 * px2 && nowMask().area < had * 0.3) {
        // Only darts it couldn't read were in, and now they're out.
        wipe(here);
        return say("cleared", info);
      }

      const hit = findDarts(before, img, cal, { before: darts.length ? standing.mask : null, others: darts, usual: usual(), max: 3, ignore: moving, focus });
      info.left = hit.left;
      const settle = () => ((last = here), (standing = now), (maybe = null));

      if (hit.kind === "big") {
        if (moving) return say("unsettled", info);
        if (leaving && at - leaving > ADOPT_MS) return wipe(here), (leaving = 0), say("ignored", info);
        if (!waited) return say("blocked", info);
        settle(); // it's not going away, so it's the new normal
        if (!darts.length) empty = here;
        return say("carryon", info);
      }

      let found = hit.kind === "darts" ? hit.darts : [];
      // A "miss" with hardly anything new in the picture is a flicker, not a dart.
      found = found.filter((d) => d.dart.seg !== 0 || d.area > DART_MM2 * px2 * 0.6);
      if (found.length === 1 && found[0].dart.seg === 0 && !moving) {
        info.grew = (nowMask().area - had) / px2;
        if (info.grew < DART_MM2) found = [];
      }
      // A dart that's only sagged isn't a new one. That happens straight after it
      // lands; another throw takes longer, even one right beside it.
      if (found.length === 1 && at - landedAt < SAG_MS) {
        const near = darts.find((d) => Math.hypot(d.mm[0] - found[0].mm[0], d.mm[1] - found[0].mm[1]) < 14);
        const typical = darts.reduce((s, d) => s + d.area, 0) / (darts.length || 1);
        if (near && (moving || nowMask().area - had < typical * 0.3)) found = [];
      }

      // Compared with the empty board, not just the last picture, is it really there?
      // And one dart must not count twice: what's left of a dart read while you
      // were moving lines up with it.
      for (const d of found) d.there = presence(clear, img, cal, d);
      found = found.filter((d) => {
        if (d.there < REAL) return false;
        return !darts.some((o) => {
          if (!o.moved || at - o.at > 6000) return false;
          const L = Math.hypot(o.tail[0] - o.tip[0], o.tail[1] - o.tip[1]) || 1;
          const u = [(o.tail[0] - o.tip[0]) / L, (o.tail[1] - o.tip[1]) / L];
          const off = (p) => Math.abs((p[0] - o.tip[0]) * u[1] - (p[1] - o.tip[1]) * u[0]);
          return off(d.tip) < 6 * cal.pxPerMm && off(d.tail) < 14 * cal.pxPerMm;
        });
      });

      // While something moves, a reading counts if two looks agree, or if there's no
      // mistaking it: a whole dart, as long as yours are, thick and clear.
      if (moving) {
        const old = maybe && at - maybe.at < 2500 ? maybe.darts : [];
        const agreed = (d) => old.some((o) => at - o.at >= (d.sure ? AGREE_MS : DOUBT_MS) && Math.hypot(o.mm[0] - d.mm[0], o.mm[1] - d.mm[1]) < AGREE_MM);
        const clean = found.filter((d) => d.length > 85 && d.slim > 40 && d.dart.seg !== 0);
        const long = usual();
        const crisp = (d) => d.sure && d.slim > 72 && d.thick > 5.5 && d.there > 0.5 && d.length > 125 && d.length < 200 && (!long || Math.abs(d.length - long) < 25);
        const trust = leaving ? [] : clean.filter((d) => crisp(d) || agreed(d));
        if (!trust.length) {
          maybe = { at, darts: clean.map((d) => ({ mm: d.mm, at: old.find((o) => Math.hypot(o.mm[0] - d.mm[0], o.mm[1] - d.mm[1]) < AGREE_MM)?.at ?? at })) };
          return say("unsettled", info, { soon: clean.length > 0 });
        }
        found = trust;
      } else if (leaving && !found.some((d) => d.sure)) {
        // You're still in the picture after pulling the darts. Once it's been
        // like this a while, it's just what the board looks like now.
        if (at - leaving < ADOPT_MS) return say("unsettled", info);
        wipe(here);
        leaving = 0;
        return say("ignored", info);
      }

      if (!moving) info.grew ??= found.length ? undefined : (nowMask().area - had) / px2;
      const unread = !moving && !found.length && info.grew > DART_MM2 && info.grew < 4000 && compact(nowMask().mask, standing?.mask, img.width, cal) > 0.7 ? 1 : 0;
      if (unread && !again) return say("unsettled", info); // often a hand: look once more

      if (!found.length && !unread) {
        settle();
        if (!darts.length) empty = here;
        return say("ignored", info);
      }

      if (moving) {
        // Only take over the parts with the new darts; the rest has someone in it.
        let img2 = before;
        for (const d of found) img2 = patch(img2, img, cal, d);
        last = { img: img2, cal };
        standing = null;
        maybe = null;
      } else settle();
      landedAt = at;
      leaving = 0;
      const fresh = found.map((d) => {
        const e = { ...d, id: nextId++, at, moved: Boolean(moving) };
        darts.push(e);
        if (d.sure && d.length > 110) lengths = [...lengths, d.length].slice(-15);
        return e;
      });
      return say("darts", info, { fresh, unread });
    },
  };
}
