import React, { useEffect, useState } from "react";
import { api } from "./api.js";

const timeAgo = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};

// Slides from the earlier version of the app, which kept everything in the browser.
const OLD_DECK_KEY = "excali-slides:deck";
const readOldDeck = () => {
  try {
    const d = JSON.parse(localStorage.getItem(OLD_DECK_KEY) || "null");
    const slides = (d?.slides || []).filter((s) => s.elements?.some((e) => !e.isDeleted));
    return slides.length ? { ...d, slides } : null;
  } catch {
    return null;
  }
};

export default function ProjectPicker({ onOpen, defaultStyle }) {
  const [oldDeck, setOldDeck] = useState(readOldDeck);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.listProjects().then(setData).catch((e) => setError(e.message));
  }, []);

  const create = async (e) => {
    e.preventDefault();
    const clean = name.trim().replace(/[\/\\:*?"<>|]/g, "-");
    if (!clean || !data) return;
    setBusy(true);
    setError(null);
    try {
      const { path } = await api.createProject(`${data.root}/${clean}`, defaultStyle());
      onOpen(path);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const importOld = async () => {
    if (!data || !oldDeck) return;
    setBusy(true);
    setError(null);
    try {
      const names = new Set(data.projects.map((p) => p.name));
      let n = "Imported slides";
      for (let i = 2; names.has(n); i++) n = `Imported slides ${i}`;
      // An old style saved before the dark/elbow defaults existed gets those defaults applied.
      const old = oldDeck.style || {};
      const style = old._v ? { ...defaultStyle(), ...old } : { ...old, ...defaultStyle() };
      const { path } = await api.createProject(`${data.root}/${n}`, style);
      const files = {};
      for (const s of oldDeck.slides) for (const [id, f] of Object.entries(s.files || {})) files[id] = f;
      await api.saveProject(path, {
        style,
        library: oldDeck.library || [],
        slides: oldDeck.slides.map((s) => ({ id: s.id, background: s.background, elements: s.elements })),
        files,
      });
      localStorage.removeItem(OLD_DECK_KEY);
      setOldDeck(null);
      onOpen(path);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const openFolder = async (e) => {
    e.preventDefault();
    if (!folder.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const p = await api.loadProject(folder.trim());
      onOpen(p.path);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="picker">
      <h1>Your presentations</h1>
      {data && (
        <p className="muted">
          Each presentation is a folder in <code>{data.root}</code>
        </p>
      )}
      {error && <p className="error">{error}</p>}

      {oldDeck && (
        <div className="import-banner">
          <span>
            You have {oldDeck.slides.length} slide{oldDeck.slides.length === 1 ? "" : "s"} from before projects existed,
            saved only in this browser.
          </span>
          <button className="primary" onClick={importOld} disabled={busy || !data}>
            Save them as a project
          </button>
        </div>
      )}

      <form className="picker-row" onSubmit={create}>
        <input placeholder="New presentation name" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="primary" disabled={busy || !name.trim()}>+ Create</button>
      </form>

      <div className="project-list">
        {!data && !error && <p className="muted">Loading…</p>}
        {data && !data.projects.length && <p className="muted">No presentations yet. Create one above.</p>}
        {data?.projects.map((p) => (
          <button key={p.path} className="project-card" onClick={() => onOpen(p.path)}>
            <strong>{p.name}</strong>
            <span className="muted">
              {p.slideCount} slide{p.slideCount === 1 ? "" : "s"} · {timeAgo(p.modified)}
            </span>
          </button>
        ))}
      </div>

      <form className="picker-row" onSubmit={openFolder}>
        <input
          placeholder="Open a project folder somewhere else, e.g. ~/code/my-app/talk"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
        />
        <button disabled={busy || !folder.trim()}>Open folder</button>
      </form>
    </div>
  );
}
