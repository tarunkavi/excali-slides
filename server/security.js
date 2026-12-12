// Checks shared by every /api route, in development (Vite) and production (server/prod.js).
//
// The API reads and writes folders on disk, so it must only answer this app's own page:
//  - Requests sent from another website are refused (their Origin doesn't match the Host).
//  - Writes must be JSON. A browser can't send JSON to another site without asking first,
//    so a page elsewhere can't quietly post to this server.
//  - On a server bound to this machine only, the Host header must be a local name, which
//    blocks "DNS rebinding" (a website pointing its own domain name at 127.0.0.1).
import path from "node:path";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const isLoopback = (host) => LOCAL_HOSTS.has(host) || /\.localhost$/.test(host);

const hostname = (hostHeader) => {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return "";
  }
};

// Extra host names (comma separated) allowed when the server only listens on this machine,
// for example a name in /etc/hosts.
const extraHosts = () =>
  new Set((process.env.SLIDES_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function checkRequest(req) {
  const host = req.headers.host || "";
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {}
    if (originHost !== host) throw new HttpError(403, "Requests from other websites are not allowed");
  } else if (origin === "null") {
    throw new HttpError(403, "Requests from other websites are not allowed");
  }

  if (process.env.SLIDES_PUBLIC !== "1") {
    const name = hostname(host).toLowerCase();
    if (!isLoopback(name) && !extraHosts().has(name)) {
      throw new HttpError(403, `Unknown host "${host}". Add it to SLIDES_ALLOWED_HOSTS to allow it.`);
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    const type = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new HttpError(415, "Send JSON (Content-Type: application/json)");
  }
}

// When SLIDES_ONLY_ROOT=1, presentations can only live inside the projects folder.
export function checkInsideRoot(dir, root) {
  if (process.env.SLIDES_ONLY_ROOT !== "1") return;
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new HttpError(403, `On this server, presentations must be inside ${root}`);
  }
}

// Reads a JSON request body, refusing anything bigger than `limit` bytes.
export async function readJsonBody(req, limit = Number(process.env.SLIDES_MAX_BODY_MB || 200) * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Request is too large");
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "Body is not valid JSON");
  }
}
