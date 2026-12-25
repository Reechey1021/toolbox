// engine/watcher.js
// Follows a dartboard through a visit, one still picture at a time: finds the
// board again if the phone was nudged, spots new darts, notices them being
// pulled out. Runs in a background worker (cameraWorker.js).
//
// Pure module: no DOM, no storage. Safe to import anywhere, including tests.

import { calibrate, realign, shift, region, findDarts, dartMask, presence, apply } from "./vision.js";

const DART_MM2 = 350; // a dart changes at least this much of the picture
const SAG_MS = 1300; // a dart that moves this soon after landing is the same dart
const NUDGE_PX = 0.7; // smaller moves don't matter: edges are allowed that much

export function createWatcher() {
  let cal = null;
  // Pictures are kept with the calibration they were taken at.
  let empty = null, last = null;
  let darts = []; // { id, tip, tail, mm, area }
  let pulling = false;
  let lengths = [];
  let landedAt = -1e9;
  let nextId = 1;
  let peak = 0; // how much the darts covered before any came out
  let standing = null; // { cal, mask, area } of the darts in `last`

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
  const say = (kind, info, more = {}) => ({ kind, ...info, ...more, cal: plain(), darts: darts.map(({ id, tip, tail }) => ({ id, tip, tail })) });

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
      empty = { img, cal };
      last = { img, cal };
      standing = null;
      darts = [];
      pulling = false;
      peak = 0;
      return say("clear", info);
    },

    forget(id) {
      darts = darts.filter((d) => d.id !== id);
    },

    // o.at: when it was taken (ms). o.waited: a big change has sat still for a while.
    // o.rushed: taken while something was still moving, so only trust clear answers.
    // o.again: a second look at something it couldn't read.
    look(img, { at = 0, waited = false, rushed = false, again = false } = {}) {
      if (!empty) return this.clear(img);
      const info = follow(img);
      if (!info.found) return say("lost", info);
      const px2 = cal.pxPerMm ** 2;
      const here = { img, cal };
      const clear = lined(empty), before = lined(last);
      const some = darts.length > 0 || pulling;
      if (some && !standing) standing = dartMask(clear, before, cal);
      const had = some ? standing.area : 0;
      const now = dartMask(clear, img, cal);
      info.grew = (now.area - had) / px2;
      const settle = () => ((last = here), (standing = now));

      if (some && !rushed) {
        // Which of the darts have gone? Asking dart by dart still works when the
        // light has changed since the board was last empty.
        const gone = darts.filter((d) => d.there > 0.15 && presence(now.mask, img.width, cal, d) < d.there * 0.4).length;
        const base = Math.max(had, peak);
        const allGone = darts.length > 0 && gone === darts.length && now.area < base * 0.7;
        if (now.area < base * (pulling && again ? 0.45 : 0.3) || now.area < 120 * px2 || allGone) {
          empty = { img, cal };
          last = here;
          standing = null;
          darts = [];
          pulling = false;
          peak = 0;
          return say("cleared", info);
        }
        if (pulling || gone || now.area < had * 0.75) {
          pulling = true;
          peak = base;
          settle();
          return say("pulling", info);
        }
      }

      const hit = findDarts(before, img, cal, { before: darts.length ? standing.mask : null, others: darts, usual: usual(), max: 3 });
      info.left = hit.left;
      if (hit.kind === "big") {
        if (!waited) return say("blocked", info);
        settle(); // it's not going away, so it's the new normal
        if (!darts.length) empty = { img, cal };
        return say("carryon", info);
      }

      let found = hit.kind === "darts" ? hit.darts : [];
      // A "miss" with hardly anything new in the picture is a flicker, not a dart.
      found = found.filter((d) => d.dart.seg !== 0 || d.area > DART_MM2 * px2 * 0.6);
      // A dart that's only sagged isn't a new one. That happens straight after it
      // lands; another throw takes longer, even one right beside it.
      const typical = darts.reduce((s, d) => s + d.area, 0) / (darts.length || 1);
      if (found.length === 1 && at - landedAt < SAG_MS && now.area - had < typical * 0.3) {
        found = found.filter((f) => !darts.some((d) => Math.hypot(d.mm[0] - f.mm[0], d.mm[1] - f.mm[1]) < 14));
      }
      const unread = !found.length && info.grew > DART_MM2 ? 1 : 0;

      if (rushed && (!found.length || unread || found.some((d) => !d.sure))) return say("unsettled", info);
      if (unread && !again) return say("unsettled", info); // often a hand: look once more
      settle();
      if (!found.length && !unread) {
        if (!darts.length) empty = { img, cal };
        return say("ignored", info);
      }
      landedAt = at;
      const fresh = found.map((d) => {
        const e = { ...d, id: nextId++, there: presence(now.mask, img.width, cal, d) };
        darts.push(e);
        if (d.sure && d.length > 110) lengths = [...lengths, d.length].slice(-15);
        return e;
      });
      return say("darts", info, { fresh, unread });
    },
  };
}
