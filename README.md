# Excali Slides

Presentations where every slide is an editable Excalidraw canvas. Each presentation is a folder
(`deck.json`, `slides/*.excalidraw`, `images/`).

![The editor: slides on the left, the current slide as a full Excalidraw canvas](docs/screenshot-editor.png)

![Present mode, with the laser pointer trail](docs/screenshot-present.png)

## Features

- **Every slide is a full Excalidraw canvas.** Shapes, arrows, text, images and libraries all work.
- **One shared style.** Theme, colours, fonts and arrow type carry over to every slide, new ones included.
  Dark theme and elbow arrows by default.
- **Present mode.** Full screen, opens at 250% zoom (F fits the slide), ← → ↑ ↓ change slides,
  a red laser pointer whose trail shows only on fast movement, D to draw, two-finger pan.
- **Plain files on disk.** Every save writes standard `.excalidraw` files, and images are stored once.
- **Edit with Claude.** A switch connects the slides to a local Excalidraw MCP canvas, so Claude can
  edit one slide or the whole presentation.

## How it works

```mermaid
flowchart TB
    subgraph Browser
        UI["React app<br/>slide list + presenter"]
        EX["Excalidraw<br/>one canvas per slide"]
        UI --- EX
    end
    subgraph Server["Node server"]
        API["/api/projects<br/>/api/project"]
        BR["/api/claude<br/>bridge"]
    end
    subgraph Disk["Project folder"]
        D1["deck.json"]
        D2["slides/*.excalidraw"]
        D3["images/"]
    end
    MCP["Excalidraw MCP<br/>canvas server"]
    CL(["Claude"])

    UI -- "load / save (JSON)" --> API
    API --> D1 & D2 & D3
    UI -- "push / pull" --> BR
    BR --> MCP
    MCP -. "change events (WebSocket)" .-> UI
    CL -- "MCP tools" --> MCP

    classDef browser fill:#1c3d5a,stroke:#a5d8ff,color:#fff
    classDef server fill:#1f4d2b,stroke:#b2f2bb,color:#fff
    classDef disk fill:#4d3d10,stroke:#ffec99,color:#fff
    classDef mcp fill:#4a2d5c,stroke:#eebefa,color:#fff
    class UI,EX browser
    class API,BR server
    class D1,D2,D3 disk
    class MCP,CL mcp
```

### Saving

```mermaid
sequenceDiagram
    autonumber
    participant You
    participant App as Browser app
    participant API as Node server
    participant Disk as Project folder
    You->>App: Draw on a slide
    App->>App: Collect changes (400 ms)
    App->>API: PUT /api/project (slides + new images only)
    API->>Disk: Write new images once
    API->>Disk: Rewrite only the slides that changed
    API->>Disk: Write deck.json, remove unused files
    API-->>App: Saved
```

### Editing with Claude

```mermaid
sequenceDiagram
    participant App as Slides app
    participant Canvas as MCP canvas server
    participant Claude
    App->>Canvas: Push slides (one frame per slide in "All slides" mode)
    Claude->>Canvas: describe_scene / create / update elements
    Canvas-->>App: Change event (WebSocket)
    App->>Canvas: Pull elements
    App->>App: Route each change to its slide by frame
    App->>App: Save to disk
```

## Development

```bash
npm install
npm run dev          # http://localhost:5173, reloads as you edit
```

## Production

Build once, then start the production server (no Vite involved at runtime):

```bash
npm ci
npm run build
npm start            # http://127.0.0.1:4173
```

Or as a command:

```bash
npm install -g .     # after npm run build
excali-slides --port 4173 --dir ~/Documents/Slides
```

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `4173` | Port to listen on (`--port`) |
| `HOST` | `127.0.0.1` | Address to listen on (`--host`). This machine only by default. |
| `SLIDES_DIR` | `~/Documents/Slides` | Projects folder (`--dir`) |
| `SLIDES_PASSWORD` | none | Password for the whole site (browser login prompt, any user name). **Required** when `HOST` is not a local address. |
| `SLIDES_ALLOWED_HOSTS` | none | Extra host names accepted on a local-only server, comma separated |
| `SLIDES_ONLY_ROOT` | off | `1` = presentations must be inside `SLIDES_DIR`. Always on when the server is reachable from a network. |
| `SLIDES_MAX_BODY_MB` | `200` | Largest save request accepted |
| `EXCALIDRAW_CANVAS_URL` | `http://127.0.0.1:3000` | Excalidraw MCP canvas server, for the Claude switch |

`GET /healthz` answers `ok` (no password needed) for load balancers and container health checks.

### Security

The server reads and writes folders on disk, so:

- It refuses to listen on a network address without `SLIDES_PASSWORD`, and then only allows
  presentations inside `SLIDES_DIR`.
- Requests from other websites are refused, writes must be JSON, and a local-only server only
  answers local host names (blocks DNS rebinding).
- The password is sent with every request, so put a public server behind HTTPS
  (a reverse proxy such as Caddy or nginx, or your platform's load balancer).

### Docker

```bash
docker build -t excali-slides .
docker run -d -p 4173:4173 \
  -v "$HOME/Documents/Slides:/data" \
  -e SLIDES_PASSWORD=change-me \
  excali-slides
```

Presentations are stored in the `/data` volume.

### Claude (Excalidraw MCP) switch

This works when the browser, this server and the MCP canvas server are on the same machine:
the browser connects to the canvas server's WebSocket directly. On a remote server or in Docker,
the rest of the app works, and the Claude switch shows the canvas as offline.
