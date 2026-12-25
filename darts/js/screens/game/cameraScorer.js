// screens/game/cameraScorer.js
// Between the camera and the match: the darts read so far this visit, reading
// them out, correcting them, and handing the visit over once they're pulled out.
//
// host: { changed(), visit(darts), canSubmit() }
//   changed    something to redraw
//   visit      the darts are out: score this visit
//   canSubmit  false while the match is busy or it isn't your turn yet

import { h, replaceChildren } from "../../ui/dom.js";
import { openSheet, isSheetOpen } from "../../ui/components.js";
import { makeDart, MISS, dartCode, dartLabel } from "../../engine/board.js";
import * as caller from "../../services/caller.js";
import { watchBoard, arm, pause, watching, forgetDart, closeCamera } from "../../services/dartcam.js";
import { openCameraSetup } from "./cameraSetup.js";

export function createCameraScorer(host) {
  let entries = []; // { id, dart, sure, why, byHand, shot }; dart is null when it couldn't be read
  let next = []; // darts that landed before the last visit was handed over
  let out = false; // the darts are out, the visit is waiting to be scored
  let pulling = false;
  let pullTimer = 0;
  let turn = "off"; // "mine", "wait" (Nemesis is throwing: keep watching) or "off" (stop looking)
  let note = null; // { text, tone }: something you should know
  let running = false;

  const resolved = () => entries.length > 0 && entries.every((e) => e.dart);
  const say = (text, tone = "") => {
    note = text ? { text, tone } : null;
    host.changed();
  };

  // ---------------------------------------------------------------- from the camera

  const handlers = {
    ready: () => say(null),
    lost: () => say("I can't make out the board. Is it lit, and is the phone still pointing at it?", "bad"),
    blocked: () => say("Something's in front of the board", "bad"),
    carryon: () => note?.tone === "bad" && say(null),
    stopped: () => say("The camera stopped. Restarting it…", "bad"),
    error: (text) => say(text, "bad"),
    pulling() {
      pulling = true;
      // Nothing of ours in the board, yet it thinks darts are on their way out:
      // don't wait forever, take the board as clear.
      clearTimeout(pullTimer);
      pullTimer = setTimeout(() => pulling && !entries.length && !next.length && rearm(), 4000);
      say(entries.length ? "Taking the darts out…" : null);
    },
    cleared() {
      pulling = false;
      note = null;
      if (!entries.length) return host.changed(); // already entered by hand
      out = true;
      if (!resolved()) caller.announceDart(null, { check: true });
      handOver();
    },
    darts({ fresh, unread, keep }) {
      pulling = false;
      note = null;
      const list = out ? next : entries;
      const found = fresh.map((d) => ({ id: d.id, dart: d.dart, sure: d.sure, why: d.why, seen: { tip: d.tip, tail: d.tail, mm: d.mm, wire: d.wire, length: d.length, slim: d.slim } }));
      for (let i = 0; i < unread; i++) found.push({ dart: null, sure: false, why: ["couldn't read it"] });
      for (const e of found) {
        if (list.length >= 3) {
          // Four can't be right: drop the one most likely to be a false alarm.
          const spare = (test) => list.findIndex((x) => !x.byHand && !found.includes(x) && test(x));
          const wrong = spare((x) => !x.dart || x.dart.seg === 0);
          const doubt = wrong >= 0 ? wrong : spare((x) => !x.sure);
          if (doubt < 0) continue;
          const [gone] = list.splice(doubt, 1);
          if (gone.shot) gone.shot.answer = "dropped";
        }
        list.push(e);
        e.shot = keep("dart", { guess: e.dart ? dartCode(e.dart) : null, sure: e.sure, why: e.why, ...e.seen, together: found.length });
        caller.announceDart(e.dart ? e.dart.value : null, { check: !e.sure });
      }
      host.changed();
    },
  };

  function rearm() {
    pulling = false;
    arm();
  }

  // Score the visit, if it's ready and the match is too.
  function handOver() {
    if (out && turn === "mine" && resolved() && host.canSubmit()) {
      const darts = entries.map((e) => e.dart);
      entries = next;
      next = [];
      out = false;
      note = null;
      host.visit(darts);
      return;
    }
    host.changed();
  }

  // ---------------------------------------------------------------- correcting

  async function correct(i) {
    if (i > entries.length || i > 2) return;
    const old = entries[i];
    const pick = await pickDart(i, old);
    if (pick === undefined) return;
    if (pick === null) {
      entries.splice(entries.indexOf(old), 1);
      if (old.shot) old.shot.answer = "none";
      if (old.id) forgetDart(old.id);
      if (out && !entries.length) out = false;
    } else {
      const e = { ...(old || {}), dart: pick, sure: true, why: [], byHand: true };
      if (old?.shot) old.shot.answer = dartCode(pick);
      const at = entries.indexOf(old);
      if (at >= 0) entries[at] = e;
      else if (entries.length < 3) entries.push(e);
      caller.announceDart(pick.value);
    }
    note = null;
    handOver();
  }

  return {
    // Ask for the camera and find the board. False if it was closed.
    async setup() {
      const board = await openCameraSetup();
      if (!board) return false;
      watchBoard(board, handlers, isSheetOpen);
      running = true;
      pulling = false; // darts already read this visit stay, if you recalibrate halfway
      note = { text: "Hold still…", tone: "" };
      // The most likely calls, so the first one isn't late.
      const values = [20, 60, 40, 1, 5, 19, 57, 18, 54, 50, 25, 17, 51, 26, 15, 12, 3, 7, 16, 8, 2, 9, 14, 11, 6, 10, 13, 4, 38, 36, 34, 32, 24, 45, 48, 21, 27, 33, 39, 42, 30, 28, 22];
      caller.warm([...values.map(caller.clips.number), caller.clips.noScore]);
      if (turn === "off") pause();
      host.changed();
      return true;
    },
    running: () => running,
    correct,

    // Whose throw it is. "wait" keeps watching, so a dart thrown before Nemesis
    // has finished still counts for your visit.
    setTurn(t) {
      const was = turn;
      turn = t;
      if (!running) return;
      if (t === "off") {
        if (was !== "off" || watching()) pause();
        entries = [];
        next = [];
        out = pulling = false;
        note = null;
        return;
      }
      if (was === "off" || !watching()) {
        note = { text: "Hold still…", tone: "" };
        arm();
      }
      if (out && t === "mine" && resolved() && host.canSubmit()) queueMicrotask(handOver);
    },

    // The Enter button: score what's here without waiting for the darts to come out.
    enter() {
      if (!resolved()) return;
      const stuck = pulling;
      out = true;
      handOver();
      if (stuck) rearm(); // it's still waiting for darts that have gone
    },

    // Undo: forget this visit's darts. True if there were any.
    reset() {
      if (!entries.length && !next.length) return false;
      entries = [];
      next = [];
      out = false;
      note = null;
      return true;
    },

    darts: () => entries.filter((e) => e.dart).map((e) => e.dart),
    view() {
      const unread = entries.findIndex((e) => !e.dart);
      const unsure = entries.find((e) => e.dart && !e.sure);
      let hint = note;
      if (!hint && unread >= 0) hint = { text: out ? "Tap the ? to enter that dart, then it counts" : "Couldn't read that one. Tap the ?", tone: "bad" };
      else if (!hint && unsure) hint = { text: `Not certain about ${dartLabel(unsure.dart)}. Tap it if it's wrong`, tone: "warn" };
      return {
        slots: entries.map((e) => ({ label: e.dart ? dartLabel(e.dart) : "?", value: e.dart && e.dart.value !== e.dart.seg && e.dart.seg ? e.dart.value : null, unsure: !e.sure })),
        canEnter: resolved(),
        full: entries.length === 3,
        note: hint,
      };
    },

    stop() {
      clearTimeout(pullTimer);
      if (running) closeCamera();
      running = false;
      entries = [];
      next = [];
      out = pulling = false;
      note = null;
    },
    // Closed the setup without ever confirming: let go of the camera.
    abandon() {
      if (!running) closeCamera();
    },
  };
}

// ---------------------------------------------------------------- the picker
// Resolves with a dart, null for "not a dart", or undefined if closed.

function pickDart(i, old) {
  let mult = old?.dart?.seg && old.dart.seg !== 25 ? old.dart.mult : 1;
  const body = h("div", { class: "dartpick" });
  const key = (label, cls, onclick, pressed = null) => h("button", { type: "button", class: ["key", cls], "aria-pressed": pressed === null ? null : String(pressed), onclick }, label);
  const sheet = openSheet({
    title: old ? `Dart ${i + 1}` : `Add dart ${i + 1}`,
    lead: old?.dart ? `Read as ${dartLabel(old.dart)}. What was it?` : "What did it hit?",
    className: "sheet--dartpick",
    body,
    focus: false,
  });
  const draw = () =>
    replaceChildren(
      body,
      h("div", { class: "dartpick__mults", role: "group", "aria-label": "Multiplier" }, ["Single", "Double", "Treble"].map((l, m) => key(l, "dartpick__mult", () => ((mult = m + 1), draw()), mult === m + 1))),
      h(
        "div",
        { class: "dartpick__nums", role: "group", "aria-label": "Numbers" },
        Array.from({ length: 20 }, (_, n) => {
          const d = makeDart(n + 1, mult);
          return key(dartLabel(d), ["num", old?.dart && dartCode(old.dart) === dartCode(d) && "is-current"], () => sheet.close(d));
        })
      ),
      h(
        "div",
        { class: "dartpick__extras" },
        key("25", "num", () => sheet.close(makeDart(25, 1))),
        key("Bull", null, () => sheet.close(makeDart(25, 2))),
        key("Miss", null, () => sheet.close(MISS))
      ),
      old ? h("button", { type: "button", class: "btn btn--ghost", onclick: () => sheet.close(null) }, "That wasn't a dart") : null
    );
  draw();
  return sheet.closed;
}
