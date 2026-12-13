# Open Design integration — shared contract

Upstream pinned: `nexu-io/open-design@5898d2fe` (v0.27.4, 2026-12-10; daemon routes in
`apps/daemon/src/routes/**` plus the single-file `brand-routes.ts`, `import-export-routes.ts` and
`connectors/routes.ts`, and DTOs in `packages/contracts/src/api/`). `apps/daemon/src/server.ts` itself
registers only a handful of top-level routes (`/api/health`, `/api/ready`, `/api/version`, …).

## Why a proxy

The Open Design (OD) daemon answers `403` to foreign `Origin` headers (observed: `GET /api/projects` with
`Origin: http://evil.example` → 403). Browser surfaces of omp therefore never call the daemon directly.
Each omp web host that serves an Open Design UI (the stats dashboard and the browser relay) mounts one
router from `@oh-my-pi/open-design` under the prefix `/api/open-design`, which calls the daemon
server-side. (Known upstream limitation: the pinned daemon answers `Access-Control-Allow-Origin: *` on
`GET /api/projects/:id/raw/*` for `Origin: null`; see `docs/open-design.md`.)

## Package `@oh-my-pi/open-design` (`packages/open-design`)

| Module | Runs in | Exports |
| --- | --- | --- |
| `src/workspace.ts` | anywhere, types + pure helpers only | Workspace DTOs (projects, files, conversations, runs, export, deploy, critique, clip) and OD source citations |
| `src/catalog.ts` | anywhere, types + pure helpers only | Catalog and media DTOs (design systems, skills, plugins, templates, brands, live artifacts, media models/tasks/generation) and OD source citations |
| `src/contract.ts` | anywhere, types + pure helpers only | Re-exports `./workspace` and `./catalog`, plus proxy-only types (`OPEN_DESIGN_ROUTES`, `OPEN_DESIGN_PREFIX`, `OpenDesignToolDetails`, `OpenDesignPreviewScope`, error codes) and the action classifiers `isStreamAction`/`requiresProjectId` |
| `src/errors.ts` | anywhere, browser-safe | `OpenDesignError` (the typed failure the client, router, adapters and stream helpers throw) |
| `src/export-policy.ts` | anywhere, browser-safe | `EXPORT_BYTE_LIMITS` (100 MiB documents, 1 GiB `mp4`/`zip`) and `exportByteLimit(format)` |
| `src/stream.ts` | anywhere, browser-safe | `readBoundedBody(body, limit, signal?)`, `sinkBoundedBody(body, limit, write, signal?)` — cancel the reader past the limit or on abort and throw `OpenDesignError` |
| `src/client.ts` | Bun server side | `OpenDesignClient` (explicit `daemonUrl`/`token`, typed calls to the daemon) |
| `src/router.ts` | Bun server side | `createOpenDesignRouter({ client, authorizeWrite, previewScopes?, scopeOwner?, previewTimeoutMs?, bodyIdleTimeoutMs? }) => (req: Request) => Promise<Response \| null>` |
| `src/browser.ts` | browser | `createOpenDesignBrowserClient({ baseUrl, fetch })`, typed calls to the proxy, `createPreviewScope`, SSE helper |
| `src/index.ts` | — | Re-exports of the server side; browser code imports `@oh-my-pi/open-design/browser` and `/contract` |

### Client options and host resolution

`OpenDesignClient` deliberately reads **no** environment variables of its own: it takes explicit
`daemonUrl` (defaulting to `http://127.0.0.1:7456`) and `token` (defaulting to no `Authorization` header).

Hosts resolve connection settings from operator-trusted sources and pass them into `OpenDesignClient`
(see `resolveOpenDesignConnection` in `packages/coding-agent/src/tools/open-design-config.ts`):

1. Operator-layer settings `openDesign.daemonUrl` and `openDesign.apiToken` (project config files are ignored).
2. `OD_DAEMON_URL` and `OD_API_TOKEN` from the launch environment only when no dotenv file of the **launch directory** defines them (values from the shell, `~/.env`, or the agent directory `.env` count; a repository `.env` is ignored). The check never follows the session's mutable cwd, so `/cd` does not trust a new directory's `.env`.
3. Default `http://127.0.0.1:7456` with no token.

When `token` is set, the client sends `Authorization: Bearer <token>`, except for media task waits
(`POST /api/media/tasks/:id/wait`), where the pinned daemon reserves Bearer for run-scoped tool grants.
Media task waits use HTTP Basic with username `open-design` and the same API token, server-side only.
Never log or echo either credential.

Six actions reach daemon routes that the pinned daemon admits only from its own loopback origin:
`liveArtifactPreview`, `refreshLiveArtifact`, `mediaModels` with `cloud=true`, `generateMedia`,
`waitMediaTask` and `mediaTasks` (the daemon's `requireLocalDaemonRequest`/`isLocalSameOrigin` guards).
A token does not lift that gate: a daemon reached over a LAN address or a reverse proxy answers `403` for
those six even when everything else works, so keep the daemon on loopback (an SSH tunnel counts).

Never shell out to `od`: on Linux `/usr/bin/od` is coreutils octal dump.

## Proxy routes (all under `/api/open-design`)

Reads are open to the local surface; writes require `POST` or `DELETE` plus the host server's own
auth/CSRF rule (`PUT` is not in the route table and returns `405`). `GET /projects/:id?ensureDir=1`
materializes a project directory on the daemon, so the router treats that exact GET as a write and runs
the same `authorizeWrite` gate (presence of `ensureDir` decides, not its value). The router serves only
the 55 routes
in `OPEN_DESIGN_ROUTES` plus the two preview-capability routes below (`POST /projects/:id/preview-scope`
and `GET /preview/:scope/*path`); any other path under the prefix returns `404` (no generic passthrough).

| Area | Routes | OD daemon routes used |
| --- | --- | --- |
| status | `GET /status` → `{ reachable, daemonUrl, version, auth }` | `/api/health`, `/api/version` |
| agents | `GET /agents` | `/api/agents` |
| projects | `GET /projects`, `POST /projects`, `GET /projects/:id`, `DELETE /projects/:id`, `GET /projects/:id/files`, `GET /projects/:id/files/:name/preview`, `GET /projects/:id/conversations`, `GET /projects/:id/preview-url` (returns `{ url, file }` on the proxy's file route; the daemon's scope metadata is dropped), `POST /projects/:id/duplicate` | `/api/projects*`; `filePreview` uses `/files/:name/preview` only for DOCX/PPTX/XLSX and `/raw/*` for HTML, PDF, Markdown, text, code, images, audio, video, and other media |
| runs | `GET /runs`, `POST /runs`, `GET /runs/:id`, `POST /runs/:id/cancel`, `GET /runs/:id/events` (SSE passthrough) | `/api/runs*` |
| export | `GET /projects/:id/export/manifest`, `POST /projects/:id/export` body `{ format: "html" \| "pdf" \| "pptx" \| "mp4" \| "zip" \| "image", fileName? }` | `POST /api/projects/:id/export` (`html`, `pdf`, `pptx`, `image`; defaults `fileName` from manifest `entryFile`; `pdf`/`pptx`/`image` return `501` on a headless daemon), `GET /api/projects/:id/archive` (`zip`), `GET /api/projects/:id/raw/*` (`mp4`, consulting manifest when `fileName` is omitted) |
| deploy | `POST /projects/:id/deploy/preflight`, `POST /projects/:id/deploy`, `GET /projects/:id/deployments` | `/api/projects/:id/deploy*` |
| design systems | `GET /design-systems`, `GET /design-systems/:id`, `GET /design-systems/:id/preview`, `GET /design-systems/:id/showcase`, `POST /design-systems/import` body `{ source: "github" \| "local" \| "shadcn", … }` | `/api/design-systems*` |
| skills | `GET /skills`, `GET /skills/:id`, `GET /skills/:id/example` | `/api/skills*` |
| plugins | `GET /plugins`, `GET /plugins/:id`, `POST /plugins/install`, `POST /plugins/:id/apply`, `POST /plugins/:id/uninstall` | `/api/plugins*` |
| templates | `GET /templates`, `GET /design-templates`, `GET /prompt-templates`, `GET /prompt-templates/:surface/:id` (detail, carries `prompt`) | `/api/templates`, `/api/design-templates`, `/api/prompt-templates`, `/api/prompt-templates/:surface/:id` |
| brands | `GET /brands`, `GET /brands/:id`, `POST /brands/extract` body `{ url? , html? , name }` | `/api/brands*` |
| live artifacts | `GET /live-artifacts`, `GET /live-artifacts/:id/preview`, `POST /live-artifacts/:id/refresh` (all three require `?projectId=`; it is refused locally before any daemon call) | `/api/live-artifacts*` |
| media | `GET /media/models` (optional `cloud=true&projectId=…`), `GET /projects/:id/media/tasks` (optional `includeDone=true`) | `/api/media/models`, `/api/projects/:id/media/tasks` |
| media generation | `POST /projects/:id/media/generate` body `GenerateMediaRequest` with `confirm: true` → 202 `GenerateMediaResponse` | `/api/projects/:id/media/generate` (confirmation consumed by omp) |
| media wait | `POST /media/tasks/:id/wait` body `{ since?, timeoutMs? }` → `WaitMediaTaskResponse` | `/api/media/tasks/:id/wait` |
| import | `POST /import/claude-design` (zip body), `POST /import/folder` | `/api/import*` |
| critique | `POST /projects/:id/critique`, `GET /critique/conformance` | `POST /api/runs` (composed ordinary run; pinned daemon has no critique-start route), `GET /api/critique/conformance`; accepts a stable `clientRequestId` and forwards `effort` as `reasoning` |
| automations | `GET /routines`, `POST /routines/:id/run` | `/api/routines*` |
| clip | `POST /clip` body `{ url, title, html?, selectionHtml?, screenshotPng?, clientRequestId?, target: { projectId? , newProjectName? , asBrand? } }` | composed: `/api/brands` extract-from-html or project create + file upload (`clientRequestId` provides create idempotency) |
| preview scope *(beside table)* | `POST /projects/:id/preview-scope` body `{ entry? }` → `{ scope, url, expiresAt }` | none (capability minted by the proxy) |
| preview files *(beside table)* | `GET /preview/:scope/*path` → one project file, read-only | `/api/projects/:id/raw/*` through the scope's project |

Preview bodies (`…/preview`, export downloads) stream through unchanged with their content type, carrying
`Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`
and `X-Content-Type-Options: nosniff`; the surfaces render HTML previews only in
`<iframe sandbox="allow-scripts">` without `allow-same-origin`, and each embedding host page adds a
`frame-src` policy so a preview script cannot navigate its own frame to another origin. A `srcDoc`
preview needs `frame-src 'none'` (the collab page and exported template use it); a host that frames
same-origin proxy URLs needs `frame-src 'self'`, which still blocks the cross-origin navigation.

### Bounds and deadlines

- The proxy accepts JSON request bodies only with `application/json`, `text/json`, or a `+json` media type;
  `text/plain` and form content types are rejected with `415` before any daemon call.
- Request JSON is capped at 16 MiB and Claude Design ZIPs at 100 MiB. Request-body reads allow a 30-second
  idle gap between chunks by default (`bodyIdleTimeoutMs` injectable).
- Non-streaming success JSON is decoded up to 64 MiB; daemon error bodies are read up to 64 KiB before
  typing and redaction.
- Ordinary non-streaming calls default to 30 seconds. The slow, non-idempotent `deploy`, `duplicateProject`,
  `importDesignSystem`, and `importFolder` writes default to 600 seconds. Writes are never replayed
  automatically; a timed-out non-idempotent write carries `outcomeUnknown: true`.
- Raw and scoped preview daemon fetches default to 120 seconds (`previewTimeoutMs` injectable); SSE and
  export streams are exempt. The stats dashboard adds an outer 30-second cap by default.

### Project media

Both media POSTs require host write authorization before body reads. `generateMedia` additionally
requires an explicit JSON boolean `confirm: true` acknowledging provider use and possible charges for
this submission. Missing or false confirmation returns `400 BAD_REQUEST` without daemon dispatch.
Generation is never automatically retried. The daemon owns provider selection, credentials and execution.
`image` and `images` name project-relative PNG/JPEG/WebP/GIF files, at most 16 references combined;
individual models may impose lower limits.

The generation receipt `{ taskId, status, startedAt }` is acceptance, not completion. `waitMediaTask`
polls once with a non-negative `since` cursor and `timeoutMs` clamped to 0–25000 ms (default 25000).
Its snapshot contains new `progress` and `nextSince`, unlike a task-list row's `progressCount`.
Pass `nextSince` as the following wait's `since`. Stopping a wait does not cancel the provider task.
Use the returned project `file` metadata for completed outputs; `intentionalStub` and
`usedStubFallback` identify placeholders. On failure or interruption preserve `error.nextStep`;
never automatically resubmit, even for `confirm-paid-resubmission`. A billing refusal may add
`error.billingReason` (open daemon string, cut to 120 characters, redacted like `message`) and
`error.rechargeUrl`, which is validated rather than redacted: it survives only as an absolute `https:` URL
(`http:` only on a loopback host) without credentials and at most 2048 characters, and is dropped otherwise.

HTTP 402 and a daemon error envelope coded `PROVIDER_PAYMENT_REQUIRED` map to `PAYMENT_REQUIRED` in both the
server client and the browser client. A run's own `errorCode` stays an open string;
`PROVIDER_PAYMENT_REQUIRED` and `PAYMENT_REQUIRED_HINT` are exported for surfaces that explain it.

### Preview scopes (multi-file previews)

A single-file preview cannot carry its sibling assets, and a sandboxed iframe sends no `Origin`, no
`Authorization` and no other header. Multi-file previews therefore use a capability:

- `POST /projects/:id/preview-scope` is a write (it goes through the host's `authorizeWrite`, the relay's
  paired-extension bearer, and the stats action/session checks like every other write). It mints
  `{ scope, url, expiresAt }`: `scope` is 32 random bytes as base64url, bound to that one project, valid for
  30 minutes, stored in an in-memory `PreviewScopeStore` (default 256 live scopes, LRU eviction), and `url`
  addresses the entry file (`{ entry }`, default `index.html`) as `<prefix>/preview/<scope>/<entry>`.
  Hosts can pass a custom `previewScopes` store and `scopeOwner(req)` hook so revoking a host credential
  revokes its minted scopes early via `PreviewScopeStore.revokeOwner` (the browser relay binds scopes to
  the paired extension bearer this way).
- `GET /preview/:scope/*path` is read-only and exempt from the host's bearer/`Origin`/CSRF rules — the
  unguessable scope is the authorization — but never from loopback binding. It serves the scope's project
  file at the project-relative path from the daemon's raw file route, preserving content type, with
  `Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`
  on every file it serves (unconditionally),
  `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
  Unknown, expired or malformed scopes and any unsafe path answer a bare `404` that confirms nothing.
- Browser code mints with `createOpenDesignBrowserClient(...).createPreviewScope(projectId, entry?)` and
  uses the returned `url` (or `previewScopeUrl(scope, path)`) as the iframe `src`. The agent tool keeps
  thumbnails and exports; it does not mint scopes.

DTO field names follow the OD daemon responses at the pinned commit; `src/workspace.ts` and
`src/catalog.ts` cite the OD source path for each DTO, while `src/contract.ts` defines proxy-only types
and `OPEN_DESIGN_ROUTES`.

## Agent tool `open_design` and its details payload

`packages/coding-agent` registers one tool, `open_design`, with an `action` discriminant covering the
areas above. Every result carries `details: OpenDesignToolDetails` (defined in `contract.ts`), a tagged
union by `kind`: `status`, `project`, `projectList`, `run`, `mediaTask`, `artifact`, `export`, `designSystem`,
`designSystemList`, `skillList`, `pluginList`, `deploy`, `error`. Previews are referenced by
`previewUrl` relative to the proxy prefix (when present) plus an optional inline `thumbnailDataUrl` whose
complete data URL is ≤ 64 KiB, so the collab transcript and the exported HTML viewer render without daemon
access. `OpenDesignRunDetails` carries only the daemon's `Run` DTO, which has no progress or event fields;
live run progress and event lines come from the stats Runs view or the CLI `run-events` stream. Local
`exportProject` files are bounded at 100 MiB for `html`/`pdf`/`pptx`/`image` and 1 GiB for `mp4`/`zip`
(`exportByteLimit` in `src/export-policy.ts` is the single source of truth for every consumer).

The agent actions `generate_media` (exec; project `id`) and `wait_media_task` (read; task `id`)
map to the `generateMedia` and `waitMediaTask` proxy actions. Results carry
`{ kind: "mediaTask", projectId?, task, summary? }`, with `task` either the submission receipt or
the wait snapshot. Failed/interrupted snapshots retain their classified error and set `isError`;
transport failures use `kind: "error"`. Collab and exported viewers render these stored details offline.

## Mount points

| Server | File | Mount |
| --- | --- | --- |
| stats dashboard (`omp stats`) | `packages/stats/src/server.ts` | `/api/open-design/*` (loopback-only) plus host-owned `GET /api/open-design/session` returning the per-process write token (`X-Omp-Stats-Action: 1` + `X-Omp-OpenDesign-Token` required for `authorizeWrite`) |
| browser relay (`omp browser-relay`) | `packages/coding-agent/src/tools/browser/relay/server.ts` | `/api/open-design/*` behind the relay's existing pairing auth, with `previewScopes`/`scopeOwner` bound to the extension bearer |
| collab host | none | guests receive OD data only inside tool results; no guest-callable OD route |
