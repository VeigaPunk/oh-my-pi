# @oh-my-pi/collab-web

Web client for [omp collab sessions](../../docs/collab.md). Paste a `/collab` link into the browser and you get the same live session guests see in the TUI: streaming transcript, tool-call cards, subagent panel with live transcripts, and a composer that prompts (or interrupts) the host agent.

## Quick start

```sh
# dev server (Bun HTML dev server with HMR) — http://localhost:3000
bun run dev

# offline demo: local relay + scripted mock host; prints a ws://localhost link
bun run mock-host
```

Host a session from any omp instance (`/collab`, or `/collab ws://localhost:7466` to use the mock relay), then paste the printed link into the connect screen. Deep links work too: `http://localhost:3000/#<roomId>.<key>` auto-connects on load.

## Build & deploy

```sh
bun run build   # static site in dist/
```

`dist/` is a fully static SPA — host it anywhere. JS/CSS bundles are content-hashed; favicons, `manifest.webmanifest`, `robots.txt`, `sitemap.xml`, and `og-image.png` come from `public/` and are emitted at the site root under stable names (canonical URL: `https://my.omp.sh/`). Two runtime requirements:

- **Secure context**: room keys are unwrapped with WebCrypto (`crypto.subtle`), which browsers expose only on `https://` or `localhost`.
- **Relay reachability**: the client connects straight to the relay over WebSocket (`wss://` for anything that isn't localhost). The default relay is `wss://my.omp.sh`; bare `<roomId>.<key>` links resolve against it (legacy `<roomId>#<key>` and `%23`-mangled links still parse).

The room key never leaves the URL fragment — it is not sent to the relay or any server.

## Architecture

- `src/lib/` — vendored wire codec (`codec.ts` AES-256-GCM, `link.ts` envelope + link grammar), `socket.ts` reconnecting relay socket, `client.ts` guest session store (`GuestClient` + immutable snapshots for `useSyncExternalStore`). Shared protocol shapes come from `@oh-my-pi/pi-wire`.
- `src/components/` — `transcript/` (entries, markdown, tool cards), `agents/` (panel + transcript drawer), `shell/` (connect screen, header, composer, banners, toasts).
- `src/tool-render/` — per-tool React renderers shared with coding-agent HTML session exports: one view per built-in tool, common `ToolView` chrome, theme-adaptive `tv-` design tokens, and an `<omp-tool-view>` web-component wrapper. The `ToolRenderHost` seam lets hosts wire agent-id chips to a sub-session view (drawer here, sidebar navigation in exports).
- `scripts/` — `local-relay.ts` (content-blind relay on `Bun.serve`), `mock-host.ts` + `fixture.ts` (scripted host for offline dev), `build-export-viewer.ts` (bundles the tool/trace renderers, React, export shell and styles into a content-addressed JS file under `packages/coding-agent/export-assets/`; release CI publishes it to `build.stencil.so`), and `export-fixture.ts` (real CLI session export with this checkout's viewer and optional fully offline dependencies).

The package is intentionally standalone — no dependency on `@oh-my-pi/pi-coding-agent` at runtime or type level. Wire-shape drift is prevented by consuming the same `@oh-my-pi/pi-wire` contracts as the host, with sealed-frame interop still covered by `test/codec.test.ts`.

## Open Design

Collab guests and static HTML exports render `open_design` tool results as read-only, offline-capable rich cards. This is not a guest-side setting: when the host's `omp` agent calls the `open_design` tool, its structured `details` travel with the normal encrypted transcript (or exported session HTML) and the shared tool renderer picks them up. Guests get no Open Design mutation controls; interactive elements are limited to local expand/collapse, preview toggles, and external links when the producer reports a safe absolute `http(s)` URL. There is no collab host proxy mount for the daemon, and the renderer never requests `/api/open-design` or any daemon endpoint. Sessions shared after secret redaction have tool `details` removed, so those results fall back to plain result text instead of rich cards.

All thirteen `details.kind` values are covered:

| `kind` | Card |
| --- | --- |
| `status` | Daemon reachability badge, version, HTTP(S) endpoint and auth state. |
| `project` | Project name, id, design system, status and file count (the producer's real total when it reports one, otherwise the number of embedded rows); optional thumbnail, preview availability (a relative `previewUrl` is a host-only note; only an absolute `http(s)` URL becomes a link), and a file table (first 8 rows, expandable). |
| `projectList` | Table of name, id, status and design system (first 8 rows, expandable). |
| `run` | Run id, status badge, project id, artifact count and an error note. |
| `mediaTask` | Submission receipt or wait snapshot: task id, project, surface/model, progress lines, completed file name/size/MIME, explicit placeholder labels for stubs, and failure/interruption messages with the classified next step. |
| `artifact` | Name/id and optional thumbnail, plus an inline preview only when the result carries inline content. |
| `export` | Export file name, format badge and formatted byte size. |
| `designSystem` | Title, status, category, surface, source, summary, up to 8 palette swatches and up to 8 font names. Every swatch shows its raw value; hex, named, and functional CSS colors (for example `rgb()`, `hsl()`, and `oklch()`) are colored when accepted. |
| `designSystemList` | Table of name, category, palette and source (first 8 rows, expandable). |
| `skillList` | Table of skill, category, mode and description (first 8 rows, expandable). |
| `pluginList` | Table of plugin, version, trust and description (first 8 rows, expandable). |
| `deploy` | Project id, deployment status badge and the deployment URL when it is safe to link. |
| `error` | Error-code badge and message. |

Unrecognized or missing `details` fall back to the plain result text.

Safety and offline behavior:

- Card text is rendered by React and therefore escaped; model-authored HTML appears only inside the sandboxed artifact iframe.
- Only absolute `http(s)` URLs without userinfo become links. They open in a new tab with `rel="noopener noreferrer"`. A relative `previewUrl` is host-only: the guest shows a note instead of linking to it or fetching it.
- Thumbnails are limited to inline `data:image/(png|jpeg|webp|gif);base64,` payloads whose **complete data URL** is at most 64 KiB. The decoded bytes must have the raster signature matching the declared PNG, JPEG, WebP, or GIF type. SVG, AVIF, remote URLs, signature mismatches, and every other MIME type or scheme are rejected.
- An `artifact` card shows an inline preview only when inline content was captured. The preview is a manually expanded `<iframe sandbox="allow-scripts">` — never `allow-same-origin` — so scripts run in an **opaque origin**. Its CSP blocks every subresource request (`connect-src`, default-src), forms, `<base>` and objects while allowing only inline scripts and styles, `data:` fonts, and `data:`/`blob:` images and media. CSP cannot stop a script from navigating the preview frame itself, so the embedding host page adds `frame-src 'none'` (the collab page does; exported pages carry it too).
- The preview document starts with an explicit, parser-created `<head>` containing the CSP as a `<meta>` element; that head is closed before any authored markup, so malformed comments, foreign content, templates, body tags, and fake heads cannot relocate the policy. Authored `http-equiv` metas, including refresh pragmas and additional CSPs, are removed.
- Open Design cards never call the daemon or the proxy in static exports. The exported page's `frame-src 'none'` keeps a preview script from navigating its frame to a remote URL; standard session exports retain their existing `marked`/`highlight.js` downloads, and only an external link the user chooses to click adds another request.
- Media task cards never submit generation or poll the daemon; they render only the receipt or wait snapshot stored in the tool result. Outputs flagged `intentionalStub` or `usedStubFallback` are labeled as placeholders and never presented as generated deliverables.

To explore the cards without a daemon, run `bun run mock-host` and `bun run dev`: the scripted host includes a built-in gallery of captured reference-daemon-style results covering most kinds above.

To exercise the same renderers in a real exported session, keep `omp` on `PATH` and run:

```sh
# Optional: verify a viewer build without touching the normal generated manifest.
bun run gen:export-viewer -- --out-dir ./build/collab/export-build

# Export the fixture and inline the local viewer plus SRI-verified shared libraries.
bun scripts/export-fixture.ts --offline ./build/collab/collab-fixture-offline.html
```

The offline export makes no network requests when opened. Generation downloads the two pinned shared libraries once and verifies their existing SRI hashes before inlining them. The HTML, viewer build, and screenshots are development artifacts; do not commit them.
