import React, { useCallback, useEffect, useRef, useState } from "react";
import { Excalidraw, exportToSvg, getCommonBounds, restoreElements } from "@excalidraw/excalidraw";
import { api } from "./api.js";
import ProjectPicker from "./ProjectPicker.jsx";
import LaserPointer from "./LaserPointer.jsx";
import { ClaudeSync } from "./claudeSync.js";

const CLAUDE_SCOPE_KEY = "excali-slides:claude-scope";

const PRESENT_ZOOM = 2.5; // zoom used when a slide is shown in present mode (2.5 = 250%)
const STYLE_KEY = "excali-slides:style"; // your default style, used for new projects

// Excalidraw settings that are shared by every slide: last-used tool styles, theme, grid.
const STYLE_KEYS = [
  "theme",
  "viewBackgroundColor",
  "currentItemStrokeColor",
  "currentItemBackgroundColor",
  "currentItemFillStyle",
  "currentItemStrokeWidth",
  "currentItemStrokeStyle",
  "currentItemRoughness",
  "currentItemOpacity",
  "currentItemRoundness",
  "currentItemFontFamily",
  "currentItemFontSize",
  "currentItemTextAlign",
  "currentItemArrowType",
  "currentItemStartArrowhead",
  "currentItemEndArrowhead",
  "gridModeEnabled",
  "objectsSnapModeEnabled",
];
// Defaults for a brand-new style. Anything you change later on a slide replaces these.
const DEFAULT_STYLE = {
  theme: "dark",
  currentItemArrowType: "elbow",
};
// Bump this when DEFAULT_STYLE changes: styles saved under an older version get the new defaults
// applied once (drawings are untouched), after which your own changes win again.
const STYLE_VERSION = 2;
const upgradeStyle = (style) =>
  style && style._v === STYLE_VERSION ? style : { ...style, ...DEFAULT_STYLE, _v: STYLE_VERSION };

const pickStyle = (appState) => {
  const out = {};
  for (const k of STYLE_KEYS) if (appState[k] !== undefined) out[k] = appState[k];
  return out;
};
const sameStyle = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const newId = () => Math.random().toString(36).slice(2, 10);
const blankSlide = (background = "#ffffff") => ({ id: newId(), elements: [], files: {}, background });

// Keep only what a slide needs to be restored later.
const cleanSlide = (s) => ({
  id: s.id,
  elements: (s.elements || []).filter((e) => !e.isDeleted),
  files: s.files || {},
  background: s.background || "#ffffff",
});

function readJSON(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    console.warn("Could not read", key, e);
    return null;
  }
}

/* ---------- Thumbnail ---------- */
function Thumbnail({ slide, dark }) {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let cancelled = false;
    const elements = slide.elements.filter((e) => !e.isDeleted);
    if (!elements.length) {
      setSvg("");
      return;
    }
    exportToSvg({
      elements,
      files: slide.files,
      appState: { exportBackground: true, viewBackgroundColor: slide.background, exportWithDarkMode: dark },
      exportPadding: 10,
    })
      .then((el) => {
        if (cancelled) return;
        el.removeAttribute("width");
        el.removeAttribute("height");
        setSvg(el.outerHTML);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [slide, dark]);

  return (
    <div className={`thumb ${dark ? "dark" : ""}`} style={{ background: slide.background }}>
      {svg ? <div className="thumb-svg" dangerouslySetInnerHTML={{ __html: svg }} /> : <span className="thumb-empty">Empty</span>}
    </div>
  );
}

/* ---------- Present mode ---------- */
function Presenter({ slides, startIndex, onExit, onSlideChange, initialDataFor }) {
  const [index, setIndex] = useState(startIndex);
  const [drawMode, setDrawMode] = useState(false);
  const [laser, setLaser] = useState(true); // red laser pointer, on by default
  const laserActive = laser && !drawMode;
  const apiRef = useRef(null);
  const slide = slides[index];

  // Show the slide at PRESENT_ZOOM, centred on its content.
  const fit = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    const els = api.getSceneElements();
    if (!els.length) return;
    const [x1, y1, x2, y2] = getCommonBounds(els);
    const { width, height } = api.getAppState();
    const z = PRESENT_ZOOM;
    api.updateScene({
      appState: {
        zoom: { value: z },
        scrollX: width / (2 * z) - (x1 + x2) / 2,
        scrollY: height / (2 * z) - (y1 + y2) / 2,
      },
    });
  }, []);

  // F: fit the whole slide on screen instead (for slides too big for 250%).
  const fitAll = useCallback(() => {
    const api = apiRef.current;
    const els = api?.getSceneElements();
    if (els?.length) api.scrollToContent(els, { fitToViewport: true, viewportZoomFactor: 0.9, animate: false });
  }, []);

  // Under the laser: two-finger drag pans the slide, pinch (or Ctrl + scroll) zooms around the pointer.
  // Trackpads send many wheel events per frame, so they are added up and applied once per frame.
  const wheelAcc = useRef(null);
  const onLaserWheel = useCallback((e) => {
    const acc = (wheelAcc.current ||= { dx: 0, dy: 0, zoom: 1, px: 0, py: 0 });
    if (e.ctrlKey || e.metaKey) {
      acc.zoom *= Math.exp(-e.deltaY * 0.01);
    } else if (e.shiftKey && !e.deltaX) {
      acc.dx += e.deltaY;
    } else {
      acc.dx += e.deltaX;
      acc.dy += e.deltaY;
    }
    acc.px = e.clientX;
    acc.py = e.clientY;
    if (acc.raf) return;
    acc.raf = requestAnimationFrame(() => {
      wheelAcc.current = null;
      const api = apiRef.current;
      if (!api) return;
      const st = api.getAppState();
      const z = st.zoom.value;
      let scrollX = st.scrollX - acc.dx / z;
      let scrollY = st.scrollY - acc.dy / z;
      const nz = Math.min(30, Math.max(0.1, z * acc.zoom));
      if (nz !== z) {
        // Keep the point under the pointer in the same place while zooming.
        const px = acc.px - (st.offsetLeft || 0);
        const py = acc.py - (st.offsetTop || 0);
        scrollX = px / nz - (px / z - scrollX);
        scrollY = py / nz - (py / z - scrollY);
      }
      api.updateScene({ appState: { zoom: { value: nz }, scrollX, scrollY } });
    });
  }, []);

  const go = useCallback(
    (delta) => setIndex((i) => Math.min(slides.length - 1, Math.max(0, i + delta))),
    [slides.length]
  );

  // Fit the slide whenever it changes or the window resizes.
  useEffect(() => {
    const t = setTimeout(fit, 50);
    window.addEventListener("resize", fit);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", fit);
    };
  }, [index, fit]);

  const indexRef = useRef(index);
  indexRef.current = index;

  // Enter full screen once; leaving full screen (Esc or browser UI) ends the presentation.
  useEffect(() => {
    document.documentElement.requestFullscreen?.().catch(() => {});
    const onFsChange = () => {
      if (!document.fullscreenElement) onExit(indexRef.current);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, [onExit]);

  useEffect(() => {
    const onKey = (e) => {
      const typing = ["TEXTAREA", "INPUT"].includes(document.activeElement?.tagName);
      if (typing) return;
      const api = apiRef.current;
      const hasSelection = api && Object.keys(api.getAppState().selectedElementIds || {}).length > 0;
      const navAllowed = !drawMode || !hasSelection;

      if ((e.key === "ArrowRight" || e.key === "PageDown" || (e.key === " " && !drawMode)) && navAllowed) {
        e.preventDefault();
        e.stopPropagation();
        go(1);
      } else if ((e.key === "ArrowLeft" || e.key === "PageUp") && navAllowed) {
        e.preventDefault();
        e.stopPropagation();
        go(-1);
      } else if ((e.key === "d" || e.key === "D") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // D switches drawing on and off. (In full screen the browser keeps Esc for itself.)
        e.preventDefault();
        e.stopPropagation();
        setDrawMode((m) => !m);
      } else if ((e.key === "l" || e.key === "L") && !drawMode && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        setLaser((v) => !v);
      } else if (e.key === "Escape") {
        if (drawMode) {
          setDrawMode(false);
        } else {
          if (document.fullscreenElement) document.exitFullscreen();
          else onExit(index);
        }
      } else if (e.key === "f" && !drawMode) {
        fitAll();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [go, drawMode, onExit, index, fitAll]);

  return (
    <div className={`presenter ${drawMode ? "draw" : "view"} ${laserActive ? "laser" : ""}`}>
      <Excalidraw
        key={slide.id}
        excalidrawAPI={(api) => (apiRef.current = api)}
        initialData={initialDataFor(slide)}
        viewModeEnabled={!drawMode}
        zenModeEnabled
        onChange={(elements, appState, files) => {
          if (drawMode) onSlideChange(slide.id, elements, appState, files);
        }}
      />
      <LaserPointer active={laserActive} onWheel={onLaserWheel} />
      <div className="presenter-hud">
        <button onClick={() => go(-1)} disabled={index === 0} title="Previous (←)">‹</button>
        <span>{index + 1} / {slides.length}</span>
        <button onClick={() => go(1)} disabled={index === slides.length - 1} title="Next (→)">›</button>
        <button
          className={laserActive ? "active laser-btn" : "laser-btn"}
          onClick={() => setLaser((v) => !v)}
          disabled={drawMode}
          title="Laser pointer (L)"
        >
          ● Laser
        </button>
        <button className={drawMode ? "active" : ""} onClick={() => setDrawMode((m) => !m)} title="Draw (D)">
          {drawMode ? "✓ Done drawing" : "✎ Draw"}
        </button>
        <button
          onClick={() => (document.fullscreenElement ? document.exitFullscreen() : onExit(indexRef.current))}
          title="Exit (Esc)"
        >
          ✕ Exit
        </button>
      </div>
    </div>
  );
}

/* ---------- Editor (one open project) ---------- */
function Editor({ project, onClose }) {
  const [initial] = useState(() => {
    const style = upgradeStyle({ ...DEFAULT_STYLE, ...(project.style || readJSON(STYLE_KEY) || {}) });
    const slides = project.slides.length ? project.slides.map(cleanSlide) : [blankSlide(style.viewBackgroundColor)];
    return { slides, style, library: project.library || [] };
  });
  const [slides, setSlides] = useState(initial.slides);
  const [current, setCurrent] = useState(0);
  const [presentingFrom, setPresentingFrom] = useState(null);
  const [saveState, setSaveState] = useState({ status: "saved" }); // saved | pending | saving | error
  const slidesRef = useRef(slides);
  // Shared by every slide. Changing a tool style, theme or background on any slide updates this,
  // and every slide opened afterwards (including new ones) starts from it.
  const styleRef = useRef(initial.style);
  const [theme, setTheme] = useState(initial.style.theme || "dark");
  const libraryRef = useRef(initial.library);

  // ---- Claude (Excalidraw MCP) ----
  const [claudeOn, setClaudeOn] = useState(false);
  const [claudeScope, setClaudeScope] = useState(() => localStorage.getItem(CLAUDE_SCOPE_KEY) || "slide");
  const [claudeStatus, setClaudeStatus] = useState({ state: "off" });
  const claudeScopeRef = useRef(claudeScope);
  claudeScopeRef.current = claudeScope;
  const editorApiRef = useRef(null);
  const currentIdRef = useRef(null);
  const syncRef = useRef(null);
  const pending = useRef(null);

  // Images the project folder already has, so each image is uploaded only once.
  const savedImageIds = useRef(new Set(project.slides.flatMap((s) => Object.keys(s.files || {}))));
  const saveTimer = useRef(null);
  const saving = useRef(false);
  const saveAgain = useRef(false);
  const firstRender = useRef(true);

  const save = useCallback(async () => {
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    if (saving.current) {
      saveAgain.current = true;
      return;
    }
    saving.current = true;
    setSaveState({ status: "saving" });
    try {
      const list = slidesRef.current.map(cleanSlide);
      const files = {};
      for (const s of list) {
        for (const el of s.elements) {
          if (el.type === "image" && el.fileId && !savedImageIds.current.has(el.fileId) && s.files[el.fileId]) {
            const f = s.files[el.fileId];
            files[el.fileId] = { mimeType: f.mimeType, dataURL: f.dataURL };
          }
        }
      }
      const res = await api.saveProject(project.path, {
        style: styleRef.current,
        library: libraryRef.current,
        slides: list.map((s) => ({ id: s.id, background: s.background, elements: s.elements })),
        files,
      });
      savedImageIds.current = new Set(res.imageIds);
      setSaveState({ status: "saved", at: res.savedAt });
    } catch (e) {
      setSaveState({ status: "error", message: e.message });
    } finally {
      saving.current = false;
      if (saveAgain.current) {
        saveAgain.current = false;
        save();
      }
    }
  }, [project.path]);

  // Live edits go into a ref immediately; React state (thumbnails + saving) catches up after a short pause.
  const commit = useCallback(() => {
    pending.current = null;
    setSlides([...slidesRef.current]);
  }, []);
  const scheduleCommit = useCallback(() => {
    clearTimeout(pending.current);
    pending.current = setTimeout(commit, 400);
    setSaveState((s) => (s.status === "saved" ? { status: "pending" } : s));
  }, [commit]);

  const onSlideChange = useCallback(
    (id, elements, appState, files) => {
      const list = slidesRef.current;
      const i = list.findIndex((s) => s.id === id);
      if (i < 0) return;
      const style = { ...pickStyle(appState), _v: STYLE_VERSION };
      if (!sameStyle(style, styleRef.current)) {
        styleRef.current = style;
        if (style.theme) setTheme(style.theme);
        scheduleCommit();
      }
      const prev = list[i];
      // Excalidraw mutates elements in place, so compare versions rather than array identity.
      let sig = `${elements.length}|${Object.keys(files || {}).length}|${appState.viewBackgroundColor}`;
      for (const e of elements) sig += `|${e.id}:${e.version}`;
      if (prev.sig === sig) return;
      list[i] = { ...prev, sig, elements: [...elements], files, background: appState.viewBackgroundColor };
      scheduleCommit();
      syncRef.current?.localChange(id);
    },
    [scheduleCommit]
  );

  const onLibraryChange = useCallback(
    (items) => {
      if (JSON.stringify(items) === JSON.stringify(libraryRef.current)) return;
      libraryRef.current = items;
      scheduleCommit();
    },
    [scheduleCommit]
  );

  // What a slide's canvas starts with: its own drawing, plus the shared style and library.
  const initialDataFor = useCallback(
    (s) => ({
      elements: s.elements,
      files: s.files,
      appState: { ...styleRef.current, viewBackgroundColor: s.background },
      libraryItems: libraryRef.current,
    }),
    []
  );

  const replaceSlides = (next) => {
    clearTimeout(pending.current);
    slidesRef.current = next;
    setSlides(next);
    syncRef.current?.structureChanged();
  };

  // Put Claude's changes (pulled from the MCP canvas) into the slides. Returns ids of new slides.
  const applyFromClaude = ({ perSlide, newSlides, files }) => {
    const list = [...slidesRef.current];
    const filesFor = (els) => {
      const out = {};
      for (const e of els) {
        if (e.type === "image" && e.fileId && files[e.fileId]) out[e.fileId] = { created: Date.now(), ...files[e.fileId] };
      }
      return out;
    };
    const restore = (els) => restoreElements(els, null, { refreshDimensions: false, repairBindings: true });
    for (const [id, raw] of perSlide) {
      const i = list.findIndex((s) => s.id === id);
      if (i < 0) continue;
      const els = restore(raw);
      const f = filesFor(els);
      list[i] = { ...list[i], sig: undefined, elements: els, files: { ...list[i].files, ...f } };
      const api = editorApiRef.current;
      if (api && id === currentIdRef.current) {
        if (Object.keys(f).length) api.addFiles(Object.values(f));
        api.updateScene({ elements: els });
      }
    }
    const added = [];
    for (const raw of newSlides) {
      const els = restore(raw);
      const s = { ...blankSlide(styleRef.current.viewBackgroundColor), elements: els, files: filesFor(els) };
      list.push(s);
      added.push(s.id);
    }
    clearTimeout(pending.current);
    slidesRef.current = list;
    setSlides(list);
    return added;
  };
  const applyRef = useRef(applyFromClaude);
  applyRef.current = applyFromClaude;

  if (!syncRef.current) {
    syncRef.current = new ClaudeSync({
      getSlides: () => slidesRef.current,
      getCurrentId: () => currentIdRef.current,
      apply: (changes) => applyRef.current(changes),
      onStatus: setClaudeStatus,
    });
  }

  useEffect(() => {
    const sync = syncRef.current;
    if (claudeOn) sync.start(claudeScopeRef.current);
    else sync.stop();
  }, [claudeOn]);
  useEffect(() => () => syncRef.current?.stop(), []);

  const changeClaudeScope = (scope) => {
    setClaudeScope(scope);
    localStorage.setItem(CLAUDE_SCOPE_KEY, scope);
    syncRef.current?.setScope(scope);
  };

  // The app around the canvas follows the Excalidraw theme.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Autosave to the project folder shortly after each change.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    try {
      localStorage.setItem(STYLE_KEY, JSON.stringify(styleRef.current));
    } catch {}
    setSaveState((s) => (s.status === "saving" ? s : { status: "pending" }));
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(save, 300);
  }, [slides, save]);

  // Warn before closing the tab with unsaved changes.
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (pending.current || saveTimer.current || saving.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const flushAndSave = async () => {
    if (pending.current) {
      clearTimeout(pending.current);
      pending.current = null;
      setSlides([...slidesRef.current]);
    }
    await save();
  };

  const closeProject = async () => {
    await flushAndSave();
    onClose();
  };

  const safeCurrent = Math.min(current, slides.length - 1);
  const slide = slides[safeCurrent];
  currentIdRef.current = slide.id;
  useEffect(() => {
    syncRef.current?.currentChanged();
  }, [slide.id]);

  // ↓ / ↑ (and Page Down / Page Up) move between slides in the editor too. They're left to
  // Excalidraw while something is selected (arrows nudge the selection) or text is being typed.
  useEffect(() => {
    if (presentingFrom !== null) return;
    const onKey = (e) => {
      const delta = { ArrowDown: 1, PageDown: 1, ArrowUp: -1, PageUp: -1 }[e.key];
      if (!delta || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const app = editorApiRef.current?.getAppState?.();
      if (app && (app.editingTextElement || Object.keys(app.selectedElementIds || {}).length)) return;
      e.preventDefault();
      e.stopPropagation();
      setCurrent((c) => Math.max(0, Math.min(slidesRef.current.length - 1, Math.min(c, slidesRef.current.length - 1) + delta)));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [presentingFrom]);

  useEffect(() => {
    document.querySelector(".slide-item.active")?.scrollIntoView({ block: "nearest" });
  }, [safeCurrent]);

  const addSlide = () => {
    const next = [...slidesRef.current];
    next.splice(safeCurrent + 1, 0, blankSlide(styleRef.current.viewBackgroundColor));
    replaceSlides(next);
    setCurrent(safeCurrent + 1);
  };
  const duplicateSlide = (i) => {
    const next = [...slidesRef.current];
    next.splice(i + 1, 0, { ...cleanSlide(next[i]), id: newId() });
    replaceSlides(next);
    setCurrent(i + 1);
  };
  const deleteSlide = (i) => {
    if (slidesRef.current.length === 1) return replaceSlides([blankSlide(styleRef.current.viewBackgroundColor)]);
    const next = slidesRef.current.filter((_, j) => j !== i);
    replaceSlides(next);
    setCurrent(Math.max(0, Math.min(i, next.length - 1)));
  };
  const moveSlide = (i, delta) => {
    const j = i + delta;
    const next = [...slidesRef.current];
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    replaceSlides(next);
    setCurrent(j);
  };

  const startPresenting = (from) => {
    editorApiRef.current = null; // the editor canvas unmounts while presenting
    clearTimeout(pending.current);
    pending.current = null;
    setSlides([...slidesRef.current]);
    setPresentingFrom(from);
  };

  const exitPresenting = useCallback((lastIndex) => {
    clearTimeout(pending.current);
    pending.current = null;
    setSlides([...slidesRef.current]);
    setPresentingFrom(null);
    setCurrent(lastIndex);
  }, []);

  if (presentingFrom !== null) {
    return (
      <Presenter
        slides={slidesRef.current}
        startIndex={presentingFrom}
        onExit={exitPresenting}
        onSlideChange={onSlideChange}
        initialDataFor={initialDataFor}
      />
    );
  }

  const statusText = {
    saved: "Saved",
    pending: "Unsaved changes…",
    saving: "Saving…",
    error: `Save failed: ${saveState.message}`,
  }[saveState.status];

  return (
    <div className="app">
      <header className="toolbar">
        <button onClick={closeProject} title="Back to all projects">← Projects</button>
        <strong className="brand" title={project.path}>{project.name}</strong>
        <span className={`save-status ${saveState.status}`} title={project.path}>
          {statusText}
        </span>
        {saveState.status === "error" && <button onClick={save}>Retry</button>}
        <span className="spacer" />
        <label className={`claude-toggle ${claudeOn ? "on" : ""}`} title="Let Claude edit these slides through the Excalidraw MCP">
          <input type="checkbox" checked={claudeOn} onChange={(e) => setClaudeOn(e.target.checked)} />
          <span className="switch" />
          Claude
        </label>
        {claudeOn && (
          <div className="seg" role="group" aria-label="What Claude can edit">
            <button className={claudeScope === "slide" ? "active" : ""} onClick={() => changeClaudeScope("slide")}>
              This slide
            </button>
            <button className={claudeScope === "all" ? "active" : ""} onClick={() => changeClaudeScope("all")}>
              All slides
            </button>
          </div>
        )}
        {claudeOn && (
          <span className={`claude-status ${claudeStatus.state}`} title={claudeStatus.message || ""}>
            {{
              connecting: "Connecting…",
              on: claudeScope === "all" ? `Claude can edit all ${slides.length} slides` : `Claude can edit slide ${safeCurrent + 1}`,
              offline: claudeStatus.message || "MCP canvas offline",
              error: claudeStatus.message || "Error",
            }[claudeStatus.state] || ""}
          </span>
        )}
        <button onClick={() => startPresenting(safeCurrent)}>Present from here</button>
        <button className="primary" onClick={() => startPresenting(0)}>▶ Present</button>
      </header>

      <div className="body">
        <aside className="sidebar">
          {slides.map((s, i) => (
            <div
              key={s.id}
              className={`slide-item ${i === safeCurrent ? "active" : ""} ${
                claudeOn && claudeStatus.state === "on" && (claudeScope === "all" || i === safeCurrent) ? "claude" : ""
              }`}
              onClick={() => setCurrent(i)}
            >
              <span className="num">{i + 1}</span>
              <Thumbnail slide={s} dark={theme === "dark"} />
              <div className="slide-actions" onClick={(e) => e.stopPropagation()}>
                <button title="Move up" onClick={() => moveSlide(i, -1)} disabled={i === 0}>↑</button>
                <button title="Move down" onClick={() => moveSlide(i, 1)} disabled={i === slides.length - 1}>↓</button>
                <button title="Duplicate" onClick={() => duplicateSlide(i)}>⧉</button>
                <button title="Delete" onClick={() => deleteSlide(i)}>✕</button>
              </div>
            </div>
          ))}
          <button className="add-slide" onClick={addSlide}>+ Add slide</button>
        </aside>

        <main className="editor">
          <Excalidraw
            key={slide.id}
            excalidrawAPI={(api) => (editorApiRef.current = api)}
            initialData={{ ...initialDataFor(slidesRef.current[safeCurrent]), scrollToContent: true }}
            onChange={(elements, appState, files) => onSlideChange(slide.id, elements, appState, files)}
            onLibraryChange={onLibraryChange}
          />
        </main>
      </div>
    </div>
  );
}

/* ---------- App: projects screen, or the open project ---------- */
const projectFromUrl = () => new URLSearchParams(window.location.search).get("project");

export default function App() {
  const [projectPath, setProjectPath] = useState(projectFromUrl);
  const [project, setProject] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    const onPop = () => setProjectPath(projectFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setProject(null);
    setError(null);
    if (!projectPath) return;
    let cancelled = false;
    api
      .loadProject(projectPath)
      .then((p) => !cancelled && setProject(p))
      .catch((e) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  // Before a project is open, use the theme from your default style.
  useEffect(() => {
    if (!projectPath) {
      const style = readJSON(STYLE_KEY);
      document.documentElement.dataset.theme = style?.theme || DEFAULT_STYLE.theme;
    }
  }, [projectPath]);

  const openProject = (path) => {
    window.history.pushState(null, "", `?project=${encodeURIComponent(path)}`);
    setProjectPath(path);
  };
  const closeProject = () => {
    window.history.pushState(null, "", window.location.pathname);
    setProjectPath(null);
  };

  if (!projectPath) {
    return <ProjectPicker onOpen={openProject} defaultStyle={() => upgradeStyle({ ...DEFAULT_STYLE, ...(readJSON(STYLE_KEY) || {}) })} />;
  }
  if (error) {
    return (
      <div className="center-message">
        <p>Could not open this project.</p>
        <p className="muted">{error}</p>
        <button onClick={closeProject}>← Back to projects</button>
      </div>
    );
  }
  if (!project) return <div className="center-message muted">Opening…</div>;
  return <Editor key={project.path} project={project} onClose={closeProject} />;
}
