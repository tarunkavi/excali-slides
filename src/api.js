// Talks to the local server (server/projectsApi.js), which reads and writes project folders.
async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) throw new Error(data?.error || `Server error ${res.status}`);
  return data;
}

const q = (path) => `?path=${encodeURIComponent(path)}`;

export const api = {
  listProjects: () => request("GET", "/api/projects"),
  loadProject: (path) => request("GET", `/api/project${q(path)}`),
  saveProject: (path, deck) => request("PUT", `/api/project${q(path)}`, deck),
  createProject: (path, style) => request("POST", "/api/project/new", { path, style }),
};
