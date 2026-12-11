# Open Design integration — shared contract

Owner: the tower parent. Lanes change this file only through the parent.
Upstream pinned: `nexu-io/open-design@5898d2fe` (v0.27.4, 2026-12-10). Route inventory of that commit:
`/fast/scratch/opendesign/od-routes.tsv` (403 daemon routes). Live reference daemon for development:
`http://127.0.0.1:7456` (data dir `/fast/scratch/opendesign/data`, auth disabled).

## Why a proxy

The Open Design (OD) daemon answers `403` to any foreign `Origin` (observed: `GET /api/projects` with
`Origin: http://evil.example` → 403). Browser surfaces of omp therefore never call the daemon. Every omp
server that serves a web surface mounts one router from `@oh-my-pi/open-design` under the prefix
`/api/open-design`, which calls the daemon server-side.

## Package `@oh-my-pi/open-design` (`packages/open-design`)

| Module | Runs in | Exports |
| --- | --- | --- |
| `src/contract.ts` | anywhere, types + pure helpers only | DTOs, `OPEN_DESIGN_ROUTES`, `OpenDesignToolDetails`, error codes |
| `src/client.ts` | Bun server side | `OpenDesignClient` (discovery, auth, typed calls to the daemon) |
| `src/router.ts` | Bun server side | `createOpenDesignRouter(opts) => (req: Request) => Promise<Response \| null>` |
| `src/browser.ts` | browser | `createOpenDesignBrowserClient({ baseUrl, fetch })`, typed calls to the proxy, SSE helper |
| `src/index.ts` | — | re-exports of the server side; browser code imports `@oh-my-pi/open-design/browser` and `/contract` |

Discovery order: explicit option / setting `openDesign.daemonUrl` → env `OD_DAEMON_URL` → `http://127.0.0.1:7456`.
Auth: env `OD_API_TOKEN` (or setting secret) sent as `Authorization: Bearer`. Never log or echo it.
Never shell out to `od`: on Linux `/usr/bin/od` is coreutils octal dump.

## Proxy routes (all under `/api/open-design`)

Reads are open to the local surface; writes require `POST`/`PUT`/`DELETE` plus the host server's own
auth/CSRF rule. The router refuses any path not in this table (no generic passthrough).

| Area | Routes | OD daemon routes used |
| --- | --- | --- |
| status | `GET /status` → `{ reachable, daemonUrl, version, auth }` | `/api/health`, `/api/version` |
| agents | `GET /agents` | `/api/agents` |
| projects | `GET /projects`, `POST /projects`, `GET /projects/:id`, `DELETE /projects/:id`, `GET /projects/:id/files`, `GET /projects/:id/files/:name/preview`, `GET /projects/:id/conversations`, `GET /projects/:id/preview-url`, `POST /projects/:id/duplicate` | `/api/projects*` |
| runs | `GET /runs`, `POST /runs`, `GET /runs/:id`, `POST /runs/:id/cancel`, `GET /runs/:id/events` (SSE passthrough) | `/api/runs*`, `/api/chat` |
| export | `GET /projects/:id/export/manifest`, `POST /projects/:id/export` body `{ format: "html" \| "pdf" \| "pptx" \| "mp4" \| "zip" \| "image" }` | `/api/projects/:id/export*`, deck/pdf export |
| deploy | `POST /projects/:id/deploy/preflight`, `POST /projects/:id/deploy`, `GET /projects/:id/deployments` | `/api/projects/:id/deploy*` |
| design systems | `GET /design-systems`, `GET /design-systems/:id`, `GET /design-systems/:id/preview`, `GET /design-systems/:id/showcase`, `POST /design-systems/import` body `{ source: "github" \| "local" \| "shadcn", … }` | `/api/design-systems*` |
| skills | `GET /skills`, `GET /skills/:id`, `GET /skills/:id/example` | `/api/skills*` |
| plugins | `GET /plugins`, `GET /plugins/:id`, `POST /plugins/install`, `POST /plugins/:id/apply`, `POST /plugins/:id/uninstall` | `/api/plugins*` |
| templates | `GET /templates`, `GET /design-templates`, `GET /prompt-templates` | same names |
| brands | `GET /brands`, `GET /brands/:id`, `POST /brands/extract` body `{ url? , html? , name }` | `/api/brands*` |
| live artifacts | `GET /live-artifacts`, `GET /live-artifacts/:id/preview`, `POST /live-artifacts/:id/refresh` | `/api/live-artifacts*` |
| media | `GET /media/models`, `GET /projects/:id/media/tasks` | `/api/media*` |
| import | `POST /import/claude-design` (zip body), `POST /import/folder` | `/api/import*` |
| critique | `POST /projects/:id/critique`, `GET /critique/conformance` | `/api/critique*` |
| automations | `GET /routines`, `POST /routines/:id/run` | `/api/routines*` |
| clip | `POST /clip` body `{ url, title, html?, selectionHtml?, screenshotPng?, target: { projectId? , newProjectName? , asBrand? } }` | brands extract-from-html or project create + upload |
| preview scope | `POST /projects/:id/preview-scope` body `{ entry? }` → `{ scope, url, expiresAt }` | none (capability minted by the proxy) |
| preview files | `GET /preview/:scope/*path` → one project file, read-only | `/api/projects/:id/raw/*` through the scope's project |

Preview bodies (`…/preview`, export downloads) stream through unchanged with their content type; the
surfaces render HTML previews only in `<iframe sandbox="allow-scripts">` without `allow-same-origin`.

### Preview scopes (multi-file previews)

A single-file preview cannot carry its sibling assets, and a sandboxed iframe sends no `Origin`, no
`Authorization` and no other header. Multi-file previews therefore use a capability:

- `POST /projects/:id/preview-scope` is a write (it goes through the host's `authorizeWrite`, the relay's
  paired-extension bearer, and the stats action header like every other write). It mints
  `{ scope, url, expiresAt }`: `scope` is 32 random bytes as base64url, bound to that one project, valid for
  30 minutes, minted in the router's memory (256 live scopes, LRU eviction), and `url` addresses the entry
  file (`{ entry }`, default `index.html`) as `<prefix>/preview/<scope>/<entry>`.
- `GET /preview/:scope/*path` is read-only and exempt from the host's bearer/`Origin`/CSRF rules — the
  unguessable scope is the authorization — but never from loopback binding. It serves the scope's project
  file at the project-relative path from the daemon's raw file route, preserving content type, with
  `Content-Security-Policy: sandbox allow-scripts` on HTML/SVG, `X-Content-Type-Options: nosniff`,
  `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Unknown, expired or malformed scopes and
  any unsafe path answer a bare `404` that confirms nothing.
- Browser code mints with `createOpenDesignBrowserClient().createPreviewScope(projectId, entry?)` and uses
  the returned `url` (or `previewScopeUrl(scope, path)`) as the iframe `src`. The agent tool keeps
  thumbnails and exports; it does not mint scopes.

DTO field names follow the OD daemon responses at the pinned commit; `contract.ts` cites the OD source
path for each DTO.

## Agent tool `open_design` and its details payload

`packages/coding-agent` registers one tool, `open_design`, with an `action` discriminant covering the
areas above. Every result carries `details: OpenDesignToolDetails` (defined in `contract.ts`), a tagged
union by `kind`: `status`, `project`, `projectList`, `run`, `artifact`, `export`, `designSystem`,
`designSystemList`, `skillList`, `pluginList`, `deploy`, `error`. Previews are referenced by
`previewUrl` relative to the proxy prefix plus an inline `thumbnailDataUrl` (≤ 64 KiB) so the collab
transcript and the exported HTML viewer render without daemon access.

## Mount points (owner: backend lane)

| Server | File | Mount |
| --- | --- | --- |
| stats dashboard (`omp stats`) | `packages/stats/src/server.ts` | `/api/open-design/*` |
| browser relay (`omp browser-relay`) | `packages/coding-agent/src/tools/browser/relay/server.ts` | `/api/open-design/*` behind the relay's existing pairing auth |
| collab host | none | guests receive OD data only inside tool results; no guest-callable OD route |

## Lane ownership

| Lane | Branch | Owns (writes only here) |
| --- | --- | --- |
| backend (m_ast) | `tower/opendesign/backend` | `packages/open-design/**` except this file, `packages/coding-agent/**`, `packages/stats/src/server.ts`, every `package.json`, root `package.json`, `bun.lock`, `docs/open-design.md`, `docs/` index entries |
| stats + site (m_opus) | `tower/opendesign/stats` | `packages/stats/src/client/**`, `packages/stats/CHANGELOG.md`, `packages/stats/README.md`, `site/**` |
| collab-web (m_k31) | `tower/opendesign/collab` | `packages/collab-web/src/**`, `packages/collab-web/scripts/**`, `packages/collab-web/CHANGELOG.md`, `packages/collab-web/README.md` |
| relay panel (m_k31) | `tower/opendesign/relay` | `packages/browser-relay/extension/**`, `packages/browser-relay/scripts/**`, `packages/browser-relay/CHANGELOG.md`, `packages/browser-relay/README.md` |

Generated bundles (`packages/stats/src/embedded-client.generated.txt`, the collab export viewer, the
embedded relay extension) are not committed by lanes; the parent regenerates them at integration.
