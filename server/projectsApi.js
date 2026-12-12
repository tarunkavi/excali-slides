// Local API that stores each presentation as a folder on disk:
//
//   <project>/
//     deck.json                 slide order, shared style, library
//     slides/<id>.excalidraw    one standard Excalidraw file per slide
//     images/<fileId>.<ext>     each image stored once, as a normal image file
//
// It runs inside the Vite dev server, or inside server/prod.js in production.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { HttpError, checkRequest, checkInsideRoot, readJsonBody } from "./security.js";

const expandHome = (p) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);

// Where new projects go, and which folder the projects screen lists.
export const PROJECTS_ROOT = path.resolve(expandHome(process.env.SLIDES_DIR || "~/Documents/Slides"));

const DECK_FILE = "deck.json";
const FILE_TYPE = "excali-slides";
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

const MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
};
const EXT_TO_MIME = Object.fromEntries(Object.entries(MIME_TO_EXT).map(([m, e]) => [e, m]));
EXT_TO_MIME.jpeg = "image/jpeg";

function projectDir(p) {
  if (!p || typeof p !== "string") throw new HttpError(400, "Missing project folder");
  const expanded = expandHome(p.trim());
  if (!path.isAbsolute(expanded)) throw new HttpError(400, "Give the full folder path, e.g. ~/Documents/Slides/my-talk");
  const dir = path.resolve(expanded);
  checkInsideRoot(dir, PROJECTS_ROOT);
  return dir;
}

async function readJSON(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw new HttpError(500, `Could not read ${file}: ${e.message}`);
  }
}

// Write to a temp file and rename, so a crash never leaves a half-written file.
async function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

/* ---------- list ---------- */
async function listProjects() {
  const out = [];
  for (const ent of await listDir(PROJECTS_ROOT)) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const dir = path.join(PROJECTS_ROOT, ent.name);
    const deckPath = path.join(dir, DECK_FILE);
    const deck = await readJSON(deckPath).catch(() => null);
    if (!deck || deck.type !== FILE_TYPE) continue;
    const stat = await fs.stat(deckPath);
    out.push({ name: ent.name, path: dir, slideCount: deck.slides?.length || 0, modified: stat.mtimeMs });
  }
  return out.sort((a, b) => b.modified - a.modified);
}

/* ---------- load ---------- */
async function loadProject(dir) {
  const deck = await readJSON(path.join(dir, DECK_FILE));
  if (!deck || deck.type !== FILE_TYPE) throw new HttpError(404, `No presentation in ${dir} (deck.json is missing)`);

  const imagesDir = path.join(dir, "images");
  const imageFileById = new Map();
  for (const ent of await listDir(imagesDir)) {
    if (ent.isFile()) imageFileById.set(path.parse(ent.name).name, ent.name);
  }
  const imageCache = new Map();
  const loadImage = async (fileId) => {
    if (imageCache.has(fileId)) return imageCache.get(fileId);
    const name = imageFileById.get(fileId);
    if (!name) return null;
    const buf = await fs.readFile(path.join(imagesDir, name));
    const mimeType = EXT_TO_MIME[path.extname(name).slice(1).toLowerCase()] || "application/octet-stream";
    const file = { id: fileId, mimeType, dataURL: `data:${mimeType};base64,${buf.toString("base64")}`, created: Date.now() };
    imageCache.set(fileId, file);
    return file;
  };

  const slides = [];
  for (const entry of deck.slides || []) {
    if (!SAFE_ID.test(entry.id || "")) continue;
    const data = await readJSON(path.join(dir, "slides", `${entry.id}.excalidraw`), { elements: [] });
    const elements = (data.elements || []).filter((e) => !e.isDeleted);
    const files = {};
    for (const el of elements) {
      if (el.type === "image" && el.fileId && !files[el.fileId]) {
        const f = await loadImage(el.fileId);
        if (f) files[el.fileId] = f;
      }
    }
    slides.push({ id: entry.id, elements, files, background: data.appState?.viewBackgroundColor || "#ffffff" });
  }

  return {
    name: path.basename(dir),
    path: dir,
    style: deck.style || null,
    library: Array.isArray(deck.library) ? deck.library : [],
    slides,
  };
}

/* ---------- save ---------- */
// body: { style, library, slides: [{ id, background, elements }], files: { [fileId]: { mimeType, dataURL } } }
// `files` only needs the images the server doesn't have yet.
async function saveProject(dir, body) {
  if (!Array.isArray(body.slides)) throw new HttpError(400, "slides must be a list");
  for (const s of body.slides) if (!SAFE_ID.test(s.id || "")) throw new HttpError(400, `Bad slide id: ${s.id}`);

  const slidesDir = path.join(dir, "slides");
  const imagesDir = path.join(dir, "images");
  await fs.mkdir(slidesDir, { recursive: true });
  await fs.mkdir(imagesDir, { recursive: true });

  // New images: written once, never rewritten.
  const existingImages = new Map();
  for (const ent of await listDir(imagesDir)) if (ent.isFile()) existingImages.set(path.parse(ent.name).name, ent.name);
  for (const [fileId, f] of Object.entries(body.files || {})) {
    if (!SAFE_ID.test(fileId) || existingImages.has(fileId)) continue;
    const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(f.dataURL || "");
    if (!match) continue;
    const ext = MIME_TO_EXT[match[1]] || "bin";
    const buf = match[2] ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]));
    const name = `${fileId}.${ext}`;
    await writeAtomic(path.join(imagesDir, name), buf);
    existingImages.set(fileId, name);
  }

  // Slides: one standard .excalidraw file each, rewritten only when it changed.
  const usedImages = new Set();
  for (const s of body.slides) {
    const elements = (s.elements || []).filter((e) => !e.isDeleted);
    for (const el of elements) if (el.type === "image" && el.fileId) usedImages.add(el.fileId);
    const content = JSON.stringify(
      {
        type: "excalidraw",
        version: 2,
        source: "excali-slides",
        elements,
        appState: { viewBackgroundColor: s.background || "#ffffff", gridSize: 20 },
        files: {}, // images live in ../images
      },
      null,
      2
    );
    const file = path.join(slidesDir, `${s.id}.excalidraw`);
    const current = await fs.readFile(file, "utf8").catch(() => null);
    if (current !== content) await writeAtomic(file, content);
  }

  await writeAtomic(
    path.join(dir, DECK_FILE),
    JSON.stringify(
      {
        type: FILE_TYPE,
        version: 2,
        style: body.style || {},
        library: Array.isArray(body.library) ? body.library : [],
        slides: body.slides.map((s) => ({ id: s.id })),
      },
      null,
      2
    )
  );

  // Tidy up: slides that were deleted, and images no slide uses any more.
  const keepSlides = new Set(body.slides.map((s) => `${s.id}.excalidraw`));
  for (const ent of await listDir(slidesDir)) {
    if (ent.isFile() && ent.name.endsWith(".excalidraw") && !keepSlides.has(ent.name)) {
      await fs.unlink(path.join(slidesDir, ent.name));
    }
  }
  for (const [fileId, name] of existingImages) {
    if (!usedImages.has(fileId)) {
      await fs.unlink(path.join(imagesDir, name)).catch(() => {});
      existingImages.delete(fileId);
    }
  }

  return { ok: true, savedAt: Date.now(), imageIds: [...existingImages.keys()] };
}

/* ---------- create ---------- */
async function createProject(dir, style) {
  const existing = await readJSON(path.join(dir, DECK_FILE)).catch(() => null);
  if (existing) return { path: dir, created: false };
  const entries = await listDir(dir);
  if (entries.some((e) => !e.name.startsWith("."))) {
    throw new HttpError(409, `${dir} already has files in it. Pick an empty or new folder.`);
  }
  await fs.mkdir(dir, { recursive: true });
  const id = Math.random().toString(36).slice(2, 10);
  await saveProject(dir, {
    style: style || {},
    library: [],
    slides: [{ id, background: style?.viewBackgroundColor || "#ffffff", elements: [] }],
  });
  return { path: dir, created: true };
}

/* ---------- HTTP ---------- */
const readBody = (req) => readJsonBody(req);

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

export async function handleProjectsApi(req, res, next) {
  const url = new URL(req.url, "http://localhost");
  try {
    checkRequest(req);
    if (req.method === "GET" && url.pathname === "/projects") {
      return send(res, 200, { root: PROJECTS_ROOT, projects: await listProjects() });
    }
    if (req.method === "GET" && url.pathname === "/project") {
      return send(res, 200, await loadProject(projectDir(url.searchParams.get("path"))));
    }
    if ((req.method === "PUT" || req.method === "POST") && url.pathname === "/project") {
      return send(res, 200, await saveProject(projectDir(url.searchParams.get("path")), await readBody(req)));
    }
    if (req.method === "POST" && url.pathname === "/project/new") {
      const body = await readBody(req);
      return send(res, 200, await createProject(projectDir(body.path), body.style));
    }
    next();
  } catch (e) {
    send(res, e.status || 500, { error: e.message });
  }
}

export function projectsApi() {
  return {
    name: "excali-slides-projects-api",
    configureServer(server) {
      server.middlewares.use("/api", handleProjectsApi);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api", handleProjectsApi);
    },
  };
}
