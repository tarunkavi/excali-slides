// Production server: serves the built app (dist/) and the same /api routes the Vite dev server has.
// Start it with `npm start` or the `excali-slides` command (bin/excali-slides.js), after `npm run build`.
//
// Settings (environment variables):
//   PORT                  port to listen on (default 4173)
//   HOST                  address to listen on (default 127.0.0.1, this machine only)
//   SLIDES_DIR            projects folder (default ~/Documents/Slides)
//   SLIDES_PASSWORD       password for the whole site (HTTP Basic, any user name). Required when
//                         HOST is not a local address.
//   SLIDES_ALLOWED_HOSTS  extra host names to accept on a local-only server, comma separated
//   SLIDES_ONLY_ROOT      1 = presentations must be inside SLIDES_DIR (forced on when public)
//   EXCALIDRAW_CANVAS_URL Excalidraw MCP canvas server (default http://127.0.0.1:3000)
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { isLoopback } from "./security.js";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|wasm)|image\/svg)/;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "SAMEORIGIN",
};

function sameSecret(given, expected) {
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function authorized(req, password) {
  if (!password) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return false;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  return sameSecret(pass, password);
}

async function serveStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end("Bad path");
    return;
  }
  let file = path.join(DIST, path.normalize(rel));
  if (!file.startsWith(DIST + path.sep) && file !== DIST) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  let stat = await fsp.stat(file).catch(() => null);
  if (!stat || stat.isDirectory()) {
    // Unknown paths get the app (it reads ?project= itself); missing assets get a 404.
    if (rel.startsWith("/assets/") || path.extname(rel)) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    file = path.join(DIST, "index.html");
    stat = await fsp.stat(file);
  }

  const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": type,
    // Built assets have a content hash in their name, so they can be cached for good.
    "Cache-Control": file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
    Vary: "Accept-Encoding",
  };
  const stream = fs.createReadStream(file);
  if (COMPRESSIBLE.test(type) && stat.size > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.writeHead(200, { ...headers, "Content-Encoding": "gzip" });
    if (req.method === "HEAD") return res.end();
    stream.pipe(zlib.createGzip({ level: 6 })).pipe(res);
  } else {
    res.writeHead(200, { ...headers, "Content-Length": stat.size });
    if (req.method === "HEAD") return res.end();
    stream.pipe(res);
  }
}

// Runs `handler(req, res, next)` with req.url relative to `prefix`, like a Connect middleware.
function mount(prefix, handler) {
  return (req, res) =>
    new Promise((resolve) => {
      const original = req.url;
      req.url = req.url.slice(prefix.length) || "/";
      Promise.resolve(
        handler(req, res, () => {
          req.url = original;
          resolve(false);
        })
      ).then(
        () => resolve(res.writableEnded || res.headersSent),
        (e) => {
          console.error(e);
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Server error" }));
          resolve(true);
        }
      );
    });
}

export async function startServer({
  port = Number(process.env.PORT || 4173),
  host = process.env.HOST || "127.0.0.1",
  password = process.env.SLIDES_PASSWORD || "",
} = {}) {
  const local = isLoopback(host);
  if (!local) {
    if (!password) {
      throw new Error(
        `Refusing to listen on ${host} without a password: anyone who can reach it could read and change your files.\n` +
          "Set SLIDES_PASSWORD, or leave HOST unset to listen on this machine only."
      );
    }
    process.env.SLIDES_ONLY_ROOT = "1";
    process.env.SLIDES_PUBLIC = "1";
  }
  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    throw new Error(`No built app in ${DIST}. Run "npm run build" first.`);
  }

  // Imported here so SLIDES_DIR and the settings above are in place first.
  const { handleProjectsApi, PROJECTS_ROOT } = await import("./projectsApi.js");
  const { handleClaudeBridge, CANVAS_URL } = await import("./claudeBridge.js");
  const claudeApi = mount("/api/claude", handleClaudeBridge);
  const projectsApi = mount("/api", handleProjectsApi);

  const server = http.createServer(async (req, res) => {
    try {
      const p = req.url.split("?")[0];
      // Health check for load balancers and Docker; open, and reveals nothing.
      if (p === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
        return;
      }
      if (!authorized(req, password)) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Excali Slides", charset="UTF-8"' }).end("Password required");
        return;
      }
      if (p === "/api/claude" || p.startsWith("/api/claude/")) {
        if (await claudeApi(req, res)) return;
      } else if (p === "/api" || p.startsWith("/api/")) {
        if (await projectsApi(req, res)) return;
      }
      if (p.startsWith("/api")) {
        res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405).end("Method not allowed");
        return;
      }
      await serveStatic(req, res);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Server error");
    }
  });
  server.requestTimeout = 5 * 60 * 1000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });

  const shownHost = host.includes(":") ? `[${host}]` : host;
  console.log(`Excali Slides is running at http://${shownHost === "0.0.0.0" ? "localhost" : shownHost}:${port}`);
  console.log(`  Projects folder: ${PROJECTS_ROOT}${process.env.SLIDES_ONLY_ROOT === "1" ? " (presentations must be inside it)" : ""}`);
  console.log(`  Excalidraw MCP canvas: ${CANVAS_URL}`);
  console.log(`  Password: ${password ? "on" : "off (local only)"}`);

  const stop = (signal) => {
    console.log(`\n${signal} received, stopping…`);
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  return server;
}
