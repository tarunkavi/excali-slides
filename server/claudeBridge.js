// Bridge between the slides app and the Excalidraw MCP's canvas server (mcp-excalidraw-server).
//
// Claude edits the MCP canvas through MCP tools. The slides app copies slides onto that canvas
// (push) and copies Claude's changes back into the slides (pull). These routes do the HTTP part
// on the Node side; the browser listens to the canvas's WebSocket for "something changed".
import fs from "node:fs/promises";
import path from "node:path";
import { expandElementsForExport } from "mcp-excalidraw-server/dist/core/expand-elements.js";
import { PROJECTS_ROOT } from "./projectsApi.js";
import { checkRequest, readJsonBody } from "./security.js";

// Before the slides app first replaces the MCP canvas, whatever was on it is saved here.
export const BACKUP_DIR = path.join(PROJECTS_ROOT, ".mcp-canvas-backups");

export const CANVAS_URL = (process.env.EXCALIDRAW_CANVAS_URL || "http://127.0.0.1:3000").replace(/\/$/, "");

async function canvas(method, path, body) {
  const res = await fetch(`${CANVAS_URL}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.error || `Canvas server error ${res.status}`);
  return data;
}

const readBody = (req) => readJsonBody(req);

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

export async function handleClaudeBridge(req, res, next) {
  const url = new URL(req.url, "http://localhost");
  try {
    checkRequest(req);
  } catch (e) {
    return send(res, e.status || 403, { error: e.message });
  }
  try {
    // Is the MCP canvas server running?
    if (req.method === "GET" && url.pathname === "/status") {
      try {
        await canvas("GET", "/health");
        const wsUrl = CANVAS_URL.replace(/^http/, "ws");
        return send(res, 200, { online: true, canvasUrl: CANVAS_URL, wsUrl });
      } catch (e) {
        return send(res, 200, { online: false, canvasUrl: CANVAS_URL, error: e.message });
      }
    }

    // Replace what's on the MCP canvas with these elements (and images).
    // body: { elements, files: [{ id, dataURL, mimeType, created }], snapshotName? }
    if (req.method === "POST" && url.pathname === "/push") {
      const body = await readBody(req);
      let backup = null;
      if (body.snapshotName) {
        // Keep a copy of whatever was on the canvas before we overwrite it:
        // as a canvas snapshot (restore_snapshot tool) and as a file on disk.
        const current = await canvas("GET", "/api/elements");
        if (current.elements?.length) {
          await canvas("POST", "/api/snapshots", { name: body.snapshotName });
          const { files = {} } = await canvas("GET", "/api/files").catch(() => ({}));
          await fs.mkdir(BACKUP_DIR, { recursive: true });
          backup = path.join(BACKUP_DIR, `${body.snapshotName}.excalidraw`);
          await fs.writeFile(
            backup,
            JSON.stringify({
              type: "excalidraw",
              version: 2,
              source: "excali-slides backup of the MCP canvas",
              elements: expandElementsForExport(current.elements),
              appState: { viewBackgroundColor: "#ffffff" },
              files,
            })
          );
        }
      }
      if (Array.isArray(body.files) && body.files.length) await canvas("POST", "/api/files", { files: body.files });
      await canvas("POST", "/api/elements/sync", { elements: body.elements || [], timestamp: new Date().toISOString() });
      return send(res, 200, { ok: true, backup });
    }

    // Read the MCP canvas back as real Excalidraw elements (labels and arrow bindings expanded).
    if (req.method === "GET" && url.pathname === "/pull") {
      const [{ elements = [] }, { files = {} }] = await Promise.all([
        canvas("GET", "/api/elements"),
        canvas("GET", "/api/files").catch(() => ({ files: {} })),
      ]);
      return send(res, 200, { elements: expandElementsForExport(elements), files });
    }

    next();
  } catch (e) {
    send(res, 502, { error: `Excalidraw MCP canvas: ${e.message}` });
  }
}

export function claudeBridge() {
  return {
    name: "excali-slides-claude-bridge",
    configureServer(server) {
      server.middlewares.use("/api/claude", handleClaudeBridge);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api/claude", handleClaudeBridge);
    },
  };
}
