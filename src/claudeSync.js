// Keeps slides in sync with the Excalidraw MCP canvas, so Claude can edit them with MCP tools.
//
// scope "slide": the selected slide is put on the MCP canvas as-is.
// scope "all":   every slide is put on the canvas side by side, each inside a frame named
//                "Slide N". Changes are routed back to slides by frame; a new frame becomes a new slide.
import { getCommonBounds, exportToBlob, exportToSvg } from "@excalidraw/excalidraw";

const PAD = 80; // space between a slide's content and its frame
const GAP = 200; // space between frames
const EMPTY = [0, 0, 1280, 720]; // frame size for an empty slide

const live = (els) => (els || []).filter((e) => !e.isDeleted);

// A fingerprint of what an element looks like, ignoring bookkeeping fields that change on every
// round trip (version, seed, index…), so we can tell "Claude really changed something" from echoes.
const r2 = (n) => (typeof n === "number" ? Math.round(n * 100) / 100 : n);
export function contentSig(elements) {
  return JSON.stringify(
    live(elements)
      .filter((e) => e.type !== "frame")
      .map((e) => [
        e.id, e.type, r2(e.x), r2(e.y), r2(e.width), r2(e.height), r2(e.angle || 0),
        e.strokeColor, e.backgroundColor, e.fillStyle, e.strokeWidth, e.strokeStyle, e.roughness, e.opacity,
        e.text, e.fontSize, e.containerId || null, e.fileId || null,
        e.points ? e.points.map((p) => [r2(p[0]), r2(p[1])]) : null,
        e.startBinding?.elementId || null, e.endBinding?.elementId || null,
        e.roundness ? e.roundness.type : null, (e.groupIds || []).join(","), e.link || null,
      ])
  );
}

const seed = () => Math.floor(Math.random() * 2 ** 31);

function frameElement(id, name, x, y, width, height) {
  return {
    id, type: "frame", name, x, y, width, height, angle: 0,
    strokeColor: "#bbb", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2,
    strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null,
    seed: seed(), version: 1, versionNonce: seed(), isDeleted: false, boundElements: null,
    updated: Date.now(), link: null, locked: false,
  };
}

// Strip per-slide ordering keys: they're only valid within one slide.
const forCanvas = (e, dx, dy, frameId) => {
  const { index, ...rest } = e;
  return { ...rest, x: e.x + dx, y: e.y + dy, frameId };
};

/** Build what goes on the MCP canvas. Returns { elements, layout }. */
export function layoutForCanvas(slides, scope, currentId) {
  if (scope === "slide") {
    const s = slides.find((x) => x.id === currentId) || slides[0];
    return {
      elements: live(s.elements).map((e) => forCanvas(e, 0, 0, null)),
      layout: { scope, slideId: s.id },
    };
  }
  const elements = [];
  const frames = {}; // frameId -> { slideId, fx0, fy0 } (frame's top-left in the slide's own coordinates)
  let cursor = 0;
  slides.forEach((s, i) => {
    const els = live(s.elements);
    const [x1, y1, x2, y2] = els.length ? getCommonBounds(els) : EMPTY;
    const fx0 = x1 - PAD;
    const fy0 = y1 - PAD;
    const w = x2 - x1 + PAD * 2;
    const h = y2 - y1 + PAD * 2;
    const frameId = `slide-${s.id}`;
    const dx = cursor - fx0;
    const dy = -fy0;
    for (const e of els) elements.push(forCanvas(e, dx, dy, frameId));
    elements.push(frameElement(frameId, `Slide ${i + 1}`, cursor, 0, w, h));
    frames[frameId] = { slideId: s.id, fx0, fy0 };
    cursor += w + GAP;
  });
  return { elements, layout: { scope, frames } };
}

/** Split the MCP canvas back into slides. Returns { perSlide: Map(slideId -> elements), newSlides: [elements[]] } */
export function splitFromCanvas(canvasElements, layout) {
  const els = live(canvasElements);
  const perSlide = new Map();
  const newSlides = [];
  const toSlide = (e, dx, dy) => {
    const { frameId, index, ...rest } = e;
    return { ...rest, x: e.x + dx, y: e.y + dy, frameId: null };
  };

  if (layout.scope === "slide") {
    perSlide.set(layout.slideId, els.map((e) => toSlide(e, 0, 0)));
    return { perSlide, newSlides };
  }

  const frames = els.filter((e) => e.type === "frame").sort((a, b) => a.x - b.x || a.y - b.y);
  if (!frames.length) return { perSlide, newSlides };
  const byId = new Map(els.map((e) => [e.id, e]));
  const center = (e) => [e.x + (e.width || 0) / 2, e.y + (e.height || 0) / 2];
  const pickFrame = (e) => {
    if (e.frameId && frames.some((f) => f.id === e.frameId)) return e.frameId;
    const [cx, cy] = center(e);
    const inside = frames.find((f) => cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height);
    if (inside) return inside.id;
    let best = frames[0];
    let bestD = Infinity;
    for (const f of frames) {
      const [fx, fy] = center(f);
      const d = (fx - cx) ** 2 + (fy - cy) ** 2;
      if (d < bestD) [best, bestD] = [f, d];
    }
    return best.id;
  };

  const assigned = new Map(); // elementId -> frameId
  for (const e of els) if (e.type !== "frame") assigned.set(e.id, pickFrame(e));
  // Text inside a shape always goes with its shape.
  for (const e of els) {
    if (e.containerId && byId.has(e.containerId) && assigned.has(e.containerId)) assigned.set(e.id, assigned.get(e.containerId));
  }

  const groups = new Map(frames.map((f) => [f.id, []]));
  for (const e of els) if (e.type !== "frame") groups.get(assigned.get(e.id)).push(e);

  for (const f of frames) {
    const known = layout.frames[f.id];
    // Slide coordinates = canvas coordinates - frame position + frame's original position on the slide.
    const dx = (known ? known.fx0 : 0) - f.x;
    const dy = (known ? known.fy0 : 0) - f.y;
    const converted = groups.get(f.id).map((e) => toSlide(e, dx, dy));
    if (known) perSlide.set(known.slideId, converted);
    else newSlides.push({ frameId: f.id, elements: converted });
  }
  return { perSlide, newSlides };
}

const CHANGE_EVENTS = new Set([
  "element_created", "element_updated", "element_deleted", "elements_batch_created",
  "elements_synced", "canvas_cleared", "elements_batch_updated", "elements_batch_deleted",
]);

/**
 * Runs the sync. Callbacks:
 *   getSlides(), getCurrentId(), apply({ perSlide, newSlides, files, layoutUpdate }), onStatus(status)
 */
export class ClaudeSync {
  constructor(callbacks) {
    this.cb = callbacks;
    this.enabled = false;
    this.scope = "slide";
    this.layout = null;
    this.lastSig = new Map(); // slideId -> contentSig of what's on the canvas for that slide
    this.ws = null;
    this.pushTimer = null;
    this.pullTimer = null;
    this.retryTimer = null;
    this.status = { state: "off" };
  }

  setStatus(s) {
    this.status = s;
    this.cb.onStatus(s);
  }

  async start(scope) {
    this.enabled = true;
    this.scope = scope;
    this.setStatus({ state: "connecting" });
    try {
      const st = await fetch("/api/claude/status").then((r) => r.json());
      if (!this.enabled) return;
      if (!st.online) {
        this.setStatus({ state: "offline", message: `Excalidraw MCP canvas isn't running at ${st.canvasUrl}` });
        this.retryTimer = setTimeout(() => this.enabled && this.start(this.scope), 4000);
        return;
      }
      this.canvasUrl = st.canvasUrl;
      await this.push({ snapshot: true });
      this.connect(st.wsUrl);
    } catch (e) {
      this.setStatus({ state: "error", message: e.message });
    }
  }

  stop() {
    this.enabled = false;
    clearTimeout(this.pushTimer);
    clearTimeout(this.pullTimer);
    clearTimeout(this.retryTimer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
    }
    this.ws = null;
    this.layout = null;
    this.lastSig.clear();
    this.setStatus({ state: "off" });
  }

  async setScope(scope) {
    this.scope = scope;
    if (this.enabled && this.ws) await this.push({ snapshot: false });
  }

  connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    let first = true;
    ws.onopen = () => this.setStatus({ state: "on" });
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "initial_elements") {
        // Sent on connect (and before screenshots); after our own push it holds nothing new.
        if (first) first = false;
        return;
      }
      if (CHANGE_EVENTS.has(msg.type)) this.schedulePull();
      else if (msg.type === "export_image_request") this.answerExport(msg);
      else if (msg.type === "set_viewport") this.answerViewport(msg);
    };
    ws.onclose = () => {
      if (!this.enabled) return;
      this.setStatus({ state: "offline", message: "Lost connection to the Excalidraw MCP canvas. Retrying…" });
      this.retryTimer = setTimeout(() => this.enabled && this.start(this.scope), 3000);
    };
  }

  /** Called by the editor whenever a slide changes locally. */
  localChange(slideId) {
    if (!this.enabled || !this.layout) return;
    if (this.scope === "slide" && slideId !== this.layout.slideId) return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      const slides = this.cb.getSlides();
      const changed = slides.some((s) => this.inScope(s.id) && contentSig(s.elements) !== this.lastSig.get(s.id));
      if (changed) this.push({ snapshot: false });
    }, 500);
  }

  /** Called when slides are added, removed or reordered (matters for scope "all"). */
  structureChanged() {
    if (!this.enabled || this.layout?.scope !== "all") return;
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => this.push({ snapshot: false }), 300);
  }

  /** Called when the selected slide changes (matters for scope "slide"). */
  currentChanged() {
    if (this.enabled && this.scope === "slide" && this.layout?.slideId !== this.cb.getCurrentId()) {
      this.push({ snapshot: false });
    }
  }

  inScope(slideId) {
    if (!this.layout) return false;
    return this.layout.scope === "all" ? true : this.layout.slideId === slideId;
  }

  async push({ snapshot }) {
    const slides = this.cb.getSlides();
    const { elements, layout } = layoutForCanvas(slides, this.scope, this.cb.getCurrentId());
    const used = new Set(elements.filter((e) => e.type === "image" && e.fileId).map((e) => e.fileId));
    const files = [];
    for (const s of slides) {
      for (const [id, f] of Object.entries(s.files || {})) {
        if (used.has(id) && f.dataURL) {
          files.push({ id, dataURL: f.dataURL, mimeType: f.mimeType, created: f.created || Date.now() });
          used.delete(id);
        }
      }
    }
    this.layout = layout;
    this.lastSig.clear();
    for (const s of slides) if (this.inScope(s.id)) this.lastSig.set(s.id, contentSig(s.elements));
    try {
      const res = await fetch("/api/claude/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          elements,
          files,
          snapshotName: snapshot ? `before-slides-${new Date().toISOString().replace(/[:.]/g, "-")}` : undefined,
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `push failed (${res.status})`);
      if (this.ws?.readyState === WebSocket.OPEN) this.setStatus({ state: "on" });
    } catch (e) {
      this.setStatus({ state: "error", message: e.message });
    }
  }

  schedulePull() {
    clearTimeout(this.pullTimer);
    this.pullTimer = setTimeout(() => this.pull(), 250);
  }

  async pull() {
    if (!this.enabled || !this.layout) return;
    try {
      const res = await fetch("/api/claude/pull");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const { perSlide, newSlides } = splitFromCanvas(data.elements, this.layout);
      const changed = new Map();
      for (const [slideId, els] of perSlide) {
        const sig = contentSig(els);
        if (sig !== this.lastSig.get(slideId)) {
          changed.set(slideId, els);
          this.lastSig.set(slideId, sig);
        }
      }
      if (!changed.size && !newSlides.length) return;
      const added = this.cb.apply({ perSlide: changed, newSlides: newSlides.map((n) => n.elements), files: data.files || {} });
      // New frames are now real slides: remember them so later changes land in the right place.
      if (this.layout.scope === "all" && added?.length) {
        newSlides.forEach((n, i) => {
          const slideId = added[i];
          if (!slideId) return;
          this.layout.frames[n.frameId] = { slideId, fx0: 0, fy0: 0 };
          this.lastSig.set(slideId, contentSig(n.elements));
        });
      }
      this.setStatus({ state: "on", lastChange: Date.now() });
    } catch (e) {
      this.setStatus({ state: "error", message: e.message });
    }
  }

  // Screenshots: Claude's screenshot tool asks connected browsers to render the canvas.
  async answerExport(msg) {
    try {
      const data = await fetch("/api/claude/pull").then((r) => r.json());
      const opts = msg.options || {};
      let els = live(data.elements);
      if (opts.elementIds) {
        const ids = new Set(opts.elementIds);
        els = els.filter((e) => ids.has(e.id) || (e.containerId && ids.has(e.containerId)));
      }
      const files = data.files || {};
      const appState = {
        exportBackground: msg.background !== false,
        viewBackgroundColor: "#ffffff",
        exportWithDarkMode: !!opts.dark,
        exportScale: opts.scale || 1,
      };
      let payload;
      if (msg.format === "svg") {
        const svg = await exportToSvg({ elements: els, appState, files, exportPadding: opts.padding });
        payload = { requestId: msg.requestId, format: "svg", data: new XMLSerializer().serializeToString(svg) };
      } else {
        const blob = await exportToBlob({ elements: els, appState, files, mimeType: "image/png", exportPadding: opts.padding });
        const b64 = await new Promise((res) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result).split(",")[1]);
          r.readAsDataURL(blob);
        });
        payload = { requestId: msg.requestId, format: "png", data: b64 };
      }
      await fetch(`${this.canvasUrl}/api/export/image/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      await fetch(`${this.canvasUrl}/api/export/image/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: msg.requestId, error: e.message }),
      }).catch(() => {});
    }
  }

  // Viewport requests only affect a browser view of the MCP canvas; the slides app has nothing to move.
  async answerViewport(msg) {
    if (!msg.requestId) return;
    await fetch(`${this.canvasUrl}/api/viewport/result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: msg.requestId, success: true, message: "Slides app: viewport unchanged" }),
    }).catch(() => {});
  }
}
