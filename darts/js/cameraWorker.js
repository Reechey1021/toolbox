// cameraWorker.js
// Runs the watcher in the background, so the page never stops looking at the
// board while a dart is being measured. Messages are handled in order.

import { createWatcher } from "./engine/watcher.js";

const watcher = createWatcher();

self.onmessage = ({ data: m }) => {
  const started = performance.now();
  const reply = (r) => self.postMessage({ ...r, id: m.id, took: performance.now() - started });
  try {
    if (m.type === "setup") {
      watcher.setup(m.img, m.taps, m.lens);
      reply({ kind: "set" });
    } else if (m.type === "clear") reply(watcher.clear(m.img));
    else if (m.type === "look") {
      reply(watcher.look(m.img, m));
      watcher.prepare();
    } else if (m.type === "calm") watcher.calm();
    else if (m.type === "forget") watcher.forget(m.dart);
  } catch (err) {
    reply({ kind: "error", message: String(err?.stack || err) });
  }
};
