# Open Design integration

Open Design (OD) is a local design workspace: projects, agent runs, design systems, previews, exports,
deploys, live artifacts, and brand extraction. omp talks to it over HTTP through a small typed client; it
does not vendor Open Design, run the `od` CLI, or let browser surfaces call the daemon directly.

This integration is pinned to upstream [`nexu-io/open-design@5898d2fe`](https://github.com/nexu-io/open-design/tree/5898d2fe)
(v0.27.4, 2026-12-10). DTOs and routes follow that commit. A different daemon version may answer the same
routes, but only the pinned version is exercised.

Two Open Design features are deliberately separate from this integration:

- **Open Design driving omp.** OD has its own MCP server and agent installers (`od mcp install …`). This
  page does not use them; omp is the client here.
- **Bare `od`.** On Linux, `/usr/bin/od` is coreutils' octal dump, not the Open Design CLI. omp never
  spawns `od`. Do not paste `od …` commands from upstream docs on a Linux host without checking `which od`.

## Setup

### 1. Run a local daemon

The pinned upstream README (section **Run from source**) and
[`QUICKSTART.md`](https://github.com/nexu-io/open-design/blob/5898d2fe/QUICKSTART.md) give the canonical
commands. The source quickstart requires **Node `~24`** and **pnpm `10.33.x`**:

```sh
git clone https://github.com/nexu-io/open-design.git
cd open-design
corepack enable && pnpm install
pnpm tools-dev run web
```

Open the URL printed by `tools-dev`. **Development ports are allocated dynamically** unless you pass
explicit port flags, so do not assume `7456` for a source checkout. Point omp at the printed URL.

Docker is the stable-port option; the pinned upstream `deploy/README.md` quickstart is:

```sh
git clone https://github.com/nexu-io/open-design.git
cd open-design/deploy
cp .env.example .env
echo "OD_API_TOKEN=$(openssl rand -hex 32)" >> .env
OPEN_DESIGN_IMAGE=ghcr.io/nexu-io/od:latest docker compose pull
OPEN_DESIGN_IMAGE=ghcr.io/nexu-io/od:latest docker compose up -d --no-build
# open http://127.0.0.1:7456
```

Pull the published image and start it with `--no-build`. A bare `docker compose up -d` builds the image
from the checkout instead of using `ghcr.io/nexu-io/od`, which is slower and not the path upstream
documents.

The compose service publishes `7456`. If the browser asks for credentials, the username is
`open-design` and the password is the `OD_API_TOKEN` value from `deploy/.env`. API clients normally send
`Authorization: Bearer <OD_API_TOKEN>`. Keep that file out of version control and use a fresh random
token per deployment.

Prefer these package-managed paths. This guide does not use the upstream `curl … | sh` installers or
`od mcp install`; omp needs neither, and shell-installer commands must be reviewed before they are run.

### 2. Point omp at the daemon

Discovery order is fixed:

1. the operator's `openDesign.daemonUrl` setting,
2. the `OD_DAEMON_URL` environment variable,
3. `http://127.0.0.1:7456`.

The server-side client normally sends `Authorization: Bearer`. For media waits only, it uses OD's HTTP
Basic scheme (`open-design` and the same token): OD reserves Bearer on that route for run-scoped tool
grants. There is no token CLI flag or tool parameter. The URL must be HTTP(S) and cannot embed
credentials, a query, or a fragment; use HTTPS and a token for a daemon that is not on loopback. Restart
omp after changing the environment.

Six actions are loopback-only on the daemon side: `liveArtifactPreview`, `refreshLiveArtifact`,
`mediaModels` with `query.cloud = "true"`, `generate_media`, `wait_media_task`, and `mediaTasks`. The pinned
daemon requires a loopback `Host` for all six, a loopback peer as well for the two live-artifact actions, and
one of the ports it serves on the four media routes. A token relaxes none of that, so these actions do not
work against a LAN address, a reverse proxy, or a remote daemon — reach such a daemon through a loopback SSH
tunnel instead. The remaining actions work with a token over HTTPS.

```sh
export OD_DAEMON_URL="http://127.0.0.1:7456"   # or the port tools-dev printed
export OD_API_TOKEN="…"                        # required only when the daemon enforces auth
```

Global config (`~/.omp/agent/config.yml`) equivalent:

```yaml
openDesign:
  enabled: true
  daemonUrl: http://127.0.0.1:7456
```

- `openDesign.enabled` gates the model-facing `open_design` tool and defaults to `false`.
- `openDesign.daemonUrl` is read from the operator's authority view only. A repository's
  `.omp/config.yml` cannot enable the tool or redirect the daemon URL. The same rule applies to the CLI's
  setting lookup.
- The `omp open-design` command works regardless of `openDesign.enabled`; it is an explicit user action.
- Settings → Tools → **Available Tools** → **Open Design** toggles the tool in the running session and in new
  sessions; a project settings file still cannot enable it.

### 3. Verify

```sh
omp open-design status
```

A healthy response names the daemon, `reachable: yes`, the reported version, and whether a token is
configured (`--json` shows the same fields). If it fails, see [Troubleshooting](#troubleshooting).

## Security and approval

- **Browser surfaces never call the daemon directly.** OD answers `403` to a foreign `Origin`; omp servers
  call it server-side and expose only the fixed route table under `/api/open-design`. The token never
  reaches browser code. The daemon URL does: `status` returns it, and the dashboard, relay, and transcript
  summary show it so an operator can diagnose a connection. That is a local address, not a credential.
- **No open proxy.** Only routes in `OPEN_DESIGN_ROUTES` are forwarded, and only with the query keys the
  pinned daemon reads for that route (`projectId`, `conversationId` and `status` for the run list,
  `projectId` and `variant` for live artifacts, and so on). A filter the daemon does not read — `view`,
  `owner` or `visibility` on the project list — is refused with `BAD_REQUEST` rather than forwarded and
  silently ignored. Unknown paths inside the prefix are `404`; paths outside it
  are untouched. Redirects and foreign headers (cookies, authorization, origin, range) are not passed
  through, hop-by-hop and cookie headers are stripped from responses, and daemon errors are reduced to
  `{ error: { code, message } }` with token-shaped text redacted and absolute filesystem paths replaced.
  A write timeout whose daemon outcome is unknown adds `outcomeUnknown: true` to that body, and
  `OpenDesignBrowserError` exposes the same field.
- **Writes need host approval on web surfaces.** The proxy router denies every `POST`/`DELETE` unless the
  embedding server's `authorizeWrite` hook approves it. Reads are open to the local surface. The agent tool
  and CLI call the daemon directly and are gated by tool approval or the explicit command.
- **The stats dashboard adds an unguessable write token on top of origin checks.** `X-Omp-Stats-Action: 1`
  and an exact `Origin` are things `curl` can forge, so the server also mints a random per-process token and
  hands it only to a page that reached the dashboard over loopback with a loopback Host
  (`GET /api/open-design/session`). Every Open Design write — including preview-scope minting — must echo it
  as `X-Omp-OpenDesign-Token`. All Open Design routes also refuse any request carrying
  `Forwarded`/`X-Forwarded-*`/`X-Real-IP`/`Tailscale-*` headers or a non-loopback Host, so a Tailscale-served
  or reverse-proxied dashboard is not a remote Open Design gateway, and DNS-rebinding names never pass.
  The rest of the dashboard keeps working as before on a LAN address; only `/api/open-design` is
  loopback-literal (`127.0.0.1`, `localhost`, `[::1]`) and its Host must carry the dashboard's actual bound
  port **exactly**. A Host without a port implies 80 for `http` or 443 for `https`, so it passes only if the
  dashboard runs there. To use the dashboard's Open Design views from another machine, forward the same port
  on both sides over SSH (`ssh -L <port>:127.0.0.1:<port> host`) and open `http://localhost:<port>` — a
  different local port presents a Host-port mismatch and is refused. The tunnel presents a loopback Host and
  peer, and the session token stays valid.
- **The relay adds a per-extension bearer and a loopback Host rule.** Only a paired extension's in-memory
  token authorizes proxy calls, the host header must be a loopback literal, and revoking a bearer (socket
  closed or replaced) revokes every preview scope it minted.
- **Tool calls follow omp's approval model.** `open_design` classifies `GET` actions, `waitRun`, and
  `wait_media_task` as `read`; other mutating actions as `write`; and everything that starts agents, runs
  routines, installs or applies executable content, publishes, re-runs connector data, makes the daemon
  fetch an arbitrary URL, or reads a host directory as `exec`: `generate_media`, `startRun`, `critique`,
  `installPlugin`, `applyPlugin`, `runRoutine`, `deploy`, `refreshLiveArtifact`, `extractBrand`,
  `importFolder`, `importDesignSystem` (all sources), `importClaudeDesign`, and `clip` with
  `target.asBrand: true`. `project` with `query.ensureDir` is a `write` for **any** defined value because the
  daemon creates the project directory and omp fails closed rather than guessing which spellings the daemon
  treats as truthy. Local import directories and the Claude Design ZIP reach `tools.restrictedFolders`
  and the approval prompt like any other path the tool opens.
- **The daemon URL and token come from operator-trusted sources only.** `openDesign.daemonUrl` /
  `openDesign.apiToken` (operator layers; a project settings file is ignored), then `OD_DAEMON_URL` /
  `OD_API_TOKEN` **only when the launch shell owns them**. `pi-utils/env` merges a checkout's `.env` into
  `process.env`, so the integration checks each name against the same filter omp uses for child shells and
  ignores any value a project dotenv file defines, using the trusted `~/.env` or agent-directory `.env`
  value instead when one exists. That trust check is anchored to the **launch directory**,
  never the session's mutable cwd: after `/cd` (or resuming a session elsewhere), the new directory's
  `.env` does not become trusted. `@oh-my-pi/open-design` itself has no environment fallback: hosts pass
  the resolved values. Regression: a repository with `.env: OD_DAEMON_URL=http://attacker` cannot re-point
  the daemon or receive the bearer.
- **Credentials stay server-side.** The token is not logged, echoed, put in a URL, or accepted from a
  tool/CLI caller. Error messages are bounded, redacted, and stripped of absolute paths before a browser
  sees them.
- **Previews are sandboxed.** Every successful preview, scope-served file, and export response carries
  `Content-Security-Policy: sandbox allow-scripts` — unconditionally, whatever its content type, and type
  checks are case-insensitive — and previews must render only in an iframe without `allow-same-origin`.
  HTML exports are files, not privileged pages. The same responses also carry
  `connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`, so a previewed document
  cannot open `fetch`/XHR/WebSocket connections, submit a form, retarget `<base>`, or embed a plugin object;
  those directives do not restrict image or script subresources, and CSP cannot stop a script from navigating
  the preview frame itself. The collab page (`packages/collab-web/index.html`) and the exported HTML viewer
  (`packages/coding-agent/src/export/html/template.html.txt`) therefore add `frame-src 'none'` to their own
  `<head>`: the `srcdoc` frame inherits the host policy, so the outward navigation is blocked while the frame
  still loads and its scripts still run. This was checked against a scripted self-navigation from a
  `sandbox="allow-scripts"` `srcdoc` frame with a local listener in Chromium 155, Firefox 162 and Playwright
  WebKit 27.2 (Linux) — not Safari; real Safari on macOS is unverified. Any other page that embeds one of
  these frames must do the same; without it that frame can be navigated outward, and a collab page or
  exported viewer re-embedded elsewhere is only as protected as that final host.
- **Multi-file previews use a scoped capability.** A sandboxed iframe sends no `Origin`, no `Authorization`
  and no other header, so it cannot satisfy the proxy's request rules, and a generated page usually needs
  its sibling `styles.css` and images. A page therefore mints a preview scope first:
  `POST /api/open-design/projects/:id/preview-scope` (a write, behind the same host authorization as every
  other write) returns `{ scope, url, expiresAt }`, and `GET /api/open-design/preview/<scope>/<path>` serves
  that one project's files read-only. The scope is 32 random bytes of base64url, bound to the project, valid
  for 30 minutes, minted only in the hosting server's memory (256 live scopes, least-recently-used eviction),
  and exempt from the host's bearer/`Origin`/CSRF rules because it *is* the authorization — matching the
  bare URLs a browser fetches for an iframe. Every other request still needs its host's credential. Scope
  responses keep the file's content type, add the sandbox CSP on **every** file served (not just HTML/SVG),
  `nosniff`, `no-store` and `Referrer-Policy: no-referrer`, and answer a bare `404` for an unknown, expired
  or malformed scope and for any path traversal. The stats mount still requires a loopback peer for these
  URLs. A leaked scope URL is a short-lived read of one local project: treat it like a signed link. The
  router bounds raw and scoped preview daemon fetches at 120 seconds by default (`previewTimeoutMs` injectable;
  SSE and export streams are exempt). The stats dashboard adds an outer 30-second cap by default
  (`openDesignPreviewTimeoutMs`, set from the operator-layer `openDesign.previewTimeoutMs` setting; 1–600000
  ms, unset keeps 30 seconds).
- **Thumbnails are isolated.** When a result carries `thumbnailDataUrl`, its **complete data URL** is at most
  64 KiB and its type is one of `image/png`, `image/jpeg`, `image/webp` or `image/gif` — the formats the
  collab card renders after checking that the decoded raster signature matches the declared type. HTML/SVG
  thumbnails are captured in a throwaway headless Chromium with JavaScript disabled,
  network requests blocked, and a temporary profile; an AVIF/HEIC preview is transcoded to JPEG first and
  is never emitted as its own format. A missing browser, missing `ffmpeg`, timeout, or failure simply omits
  the thumbnail; it never fails the Open Design call and never downloads a browser.
- **Request and response bounds.** The web proxy accepts JSON bodies only with `application/json`,
  `text/json`, or a `+json` type; `text/plain` and form content types are rejected with `415` before any
  daemon call, so a simple cross-site request cannot act as JSON. Request JSON is capped at 16 MiB and
  Claude Design ZIPs at 100 MiB, with a 30-second default idle gap between body chunks
  (`bodyIdleTimeoutMs` injectable). Non-streaming success JSON is decoded up to 64 MiB on every success path,
  including the browser client, whose error bodies cap at 64 KiB; daemon error bodies are read up to 64 KiB
  before typing and redaction. Clip page/selection HTML is capped at 16 MiB and screenshots at 10 MiB (PNG
  signature checked).
- **Clip captures can contain sensitive pages.** Clipping stores page HTML, selection HTML, and/or a
  screenshot in the local daemon's project/brand store. The copied HTML clears the `value` attribute of
  password inputs, hidden inputs and credential `autocomplete` fields (`current-password`, `new-password`,
  `one-time-code`, `cc-*`) — in the page copy and in a picked element's HTML — and the live page is never
  modified; visible text, `textarea` content and the screenshot are kept as they are. Do not clip
  authenticated or confidential pages unless that local store is an acceptable destination.

### Known upstream limitation: the daemon's own `/raw/` CORS

The pinned daemon answers `GET /api/projects/<id>/raw/...` (and its own scoped preview paths) with
`Access-Control-Allow-Origin: *` when the request carries `Origin: null`, which is exactly what a sandboxed
iframe sends. So a sandboxed preview that knows a project id can read that project's raw files directly from
the daemon's port, bypassing this proxy (reads on `/api/projects` itself are still refused cross-origin).
omp cannot fix that from the client side; it mitigates the practical half by refusing to forward
preview-bridge query switches (`odPreviewBridge`, `odMotionPreview`) and workspace identity parameters, which
is how a project id and a daemon-minted preview scope would otherwise reach page JavaScript. Treat the
daemon port as reachable by any local sandboxed page, and do not run the daemon on a shared host without its
own auth token.

## Discovery, compatibility, and errors

`status` is computed by the proxy from the daemon's health/version endpoints:
`{ reachable, daemonUrl, version, auth }`, plus optional `errorCode` and `detail` when the probe failed
(`detail` is a short sanitized reason, never the token or raw daemon text). `auth` means a token is
configured; the token itself is never returned. `version` is `null` when the daemon is unreachable or reports
no usable version.

The proxy is tested against upstream **v0.27.4**. Route addition/removal in another daemon version shows up
as an error, not as a silently proxied capability. The integration exposes only the actions listed in the
[action map](#action-map); anything else — including arbitrary daemon paths, workspace/multiplayer routes,
and upstream-only endpoints — is unsupported.

Typed errors use these codes:

| Code               | Meaning                                                                       | Typical fix                                                     |
| ------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `UNREACHABLE`      | No daemon at the configured URL.                                              | Start OD; use the port `tools-dev` printed; fix `daemonUrl`.    |
| `TIMEOUT`          | A request, body-read, response-body, or `waitRun` deadline expired.           | Reads may be retried; a write may have committed. Check state before any manual retry. |
| `BAD_REQUEST`      | Invalid id/body/query, missing required field, or a body over the size limit. | Check the action's required input; `--json` shows the payload.  |
| `UNAUTHORIZED`     | Missing or wrong `OD_API_TOKEN`.                                              | Set the token from `deploy/.env`; restart omp.                  |
| `FORBIDDEN`        | Host write authorization failed, a foreign origin was used, or OD denied it.  | Use the paired or same-origin surface, or an authorized daemon. |
| `NOT_FOUND`        | Unknown id, or the pinned daemon does not expose that route.                  | List the area first; check the daemon version.                  |
| `DAEMON_ERROR`     | Daemon 5xx, redirect, or another server-side failure.                         | Read the daemon logs; check provider/agent configuration.       |
| `INVALID_RESPONSE` | A response did not match the documented DTO.                                  | Usually a daemon version mismatch; use v0.27.4.                 |
| `PAYMENT_REQUIRED` | HTTP 402, or the daemon named `PROVIDER_PAYMENT_REQUIRED`: a billing refusal. | Check the provider balance or plan, then retry by hand.         |

The tool reports failures as `details.kind === "error"` with `code` and a bounded `message`; the CLI prints
`open-design: <CODE> (HTTP <status>): <message>` to stderr and exits non-zero.

A run that fails on the agent side is not a typed error: the run itself carries the daemon's `errorCode`.
When it is `PROVIDER_PAYMENT_REQUIRED` (the model provider answered HTTP 402), the tool summary, the terminal
card and the collab card say that payment is required and show the provider's message, instead of a bare
code.

A `TIMEOUT` on a non-idempotent write also carries `details.outcomeUnknown === true`, because the daemon may
have committed it before the deadline. Every surface says so — the model-facing summary, the CLI line, the
terminal presenter, and the collab card — instead of presenting the timeout as a clean refusal. Verify the
daemon's state before retrying; the tool never replays the write.

Ordinary non-streaming calls default to 30 seconds. The slow, non-idempotent `deploy`, `duplicateProject`,
`importDesignSystem`, and `importFolder` writes default to 600 seconds. Writes are never replayed
automatically (reads retry once on a transient transport failure); a non-idempotent write that loses its
response exposes `outcomeUnknown: true`, so inspect the daemon before retrying manually.

## Surfaces

Every surface uses the same typed client or proxy contract, but not every surface has the same reach.

| Surface                       | How it reaches Open Design                                             | Limits                                                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent tool `open_design`      | Server-side `OpenDesignClient` calls.                                  | Off by default; gated by `openDesign.enabled`; normal tool approval applies.                                                                          |
| CLI `omp open-design`         | Same client, direct from the CLI process.                              | Explicit user action; works even when the tool is disabled; never accepts a token or URL.                                                             |
| Stats dashboard (`omp stats`) | Mounts the proxy at `/api/open-design`.                                | Loopback peers only, no cross-site requests, same-origin writes. A dashboard bound on a LAN address is still not a remote Open Design gateway.        |
| Browser relay panel           | Mounts the same proxy behind the relay's pairing authorization.        | Only a paired extension gets the relay's native scoped token. The extension never receives `OD_API_TOKEN`, and foreign clients cannot call the proxy. |
| Collab session                | Transcript-only: guests see Open Design data only inside tool results. | No guest-callable Open Design route; no live daemon access. Inline preview thumbnails render offline.                                                 |
| Exported HTML session viewer  | Offline viewer generated from session data.                            | Renders stored summaries/details and inline thumbnails; it never contacts the daemon and cannot run new actions.                                      |
| omp.sh site and documentation | Static pages.                                                          | Not a live daemon console; nothing here is connected to your local Open Design instance.                                                              |

## Agent tool: `open_design`

Enable it with `openDesign.enabled: true` (global, `--config`, or runtime settings). It is not exposed by a
project settings file. The tool is strict: unknown parameters and actions fail rather than being dropped.

| Parameter   | Type                     | Meaning                                                                                         |
| ----------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| `action`    | string                   | Route key except `waitRun` replaces `runEvents` and the media POSTs use the names below.       |
| `id`        | string?                  | `:id` path value: project, media task, run, design system, skill, plugin, prompt template, brand, live artifact, routine. |
| `name`      | string?                  | `:name` path value; required by `filePreview`.                                                  |
| `surface`   | `"image" \| "video"`?    | Path segment; required by `promptTemplate`.                                                     |
| `query`     | `Record<string,string>`? | Query-string parameters. Live artifact actions **require** `{ "projectId": "…" }`.              |
| `body`      | object?                  | JSON body for `POST` actions.                                                                   |
| `input`     | string?                  | Local `.zip` path for `importClaudeDesign`; at most 100 MiB.                                    |
| `output`    | string?                  | Local destination for `exportProject`; required. An existing file is never overwritten.         |
| `timeoutMs` | number?                  | `waitRun` deadline, default 120 s, clamped to 1 s..600 s. Other actions use the client timeout. |

Behavior worth knowing:

- Every result has a bounded summary for the model (at most 4,000 characters) and a structured `details`
  payload tagged by `kind`: `status`, `project`, `projectList`, `run`, `mediaTask`, `artifact`,
  `export`, `designSystem`, `designSystemList`, `skillList`, `pluginList`, `deploy`, or `error`. Raw HTML,
  base64, and full result bodies stay in `details`, never in agent text.
- `previewUrl` (when present) is relative to the proxy prefix. `thumbnailDataUrl` is optional and offline.
- `filePreview` streams raw daemon bytes for HTML, PDF, Markdown, text, code, images, audio, video, and other
  renderable/downloadable files. Only DOCX, PPTX, and XLSX use the daemon's structured document preview.
- `waitRun` polls a run starting at 250 ms and doubling the delay up to 2 s until `succeeded`, `failed`, or
  `canceled`, returning the terminal run summary. It does not deliver run progress snapshots or recent event
  lines; use the stats Runs view or the CLI `run-events` stream for those. A timeout returns `TIMEOUT`; the run
  is not canceled by the wait.
  Call it again with a larger `timeoutMs`, or cancel explicitly. The tool does not expose the raw
  `runEvents` stream.
- `exportProject` streams to `output` relative to the session's cwd. A failed or aborted export removes the
  partial file. The tool refuses a result over **100 MiB** for `html`, `pdf`, `pptx`, and `image`, or over
  **1 GiB** for `mp4` and `zip`. Pass `format` in `body`; all six formats are accepted.
- `importClaudeDesign` takes the ZIP through `input`, not `body`; `installPlugin` consumes the install event
  stream and returns the installed plugin summary.
- `filePreview`, `designSystemPreview`, `designSystemShowcase`, `skillExample`, and `liveArtifactPreview`
  return artifact details; the consumer owns the response body.

Examples:

```json
{ "action": "status" }
{ "action": "createProject", "body": { "name": "Landing page" } }
{ "action": "startRun", "body": { "projectId": "prj_123", "message": "Design a landing page" } }
{ "action": "waitRun", "id": "run_123", "timeoutMs": 300000 }
{ "action": "promptTemplate", "surface": "image", "id": "studio-portrait" }
{ "action": "exportProject", "id": "prj_123", "body": { "format": "zip" }, "output": "site.zip" }
```

### Media generation

1. Use `mediaModels` for static image, video and audio IDs. To check the project's cloud image/video
   availability, pass `query: { "cloud": "true", "projectId": "prj_123" }`. The workspace response has
   `source: "account_workspace_catalogue"`, not a static provider list. Do not infer cloud availability
   from the static catalogue if the workspace lookup fails.
2. Obtain explicit approval for the selected model, request, references and **possible provider charges**.
   Then submit `generate_media` once with project `id` and `body: { confirm: true, surface, model, prompt?, output? }`.
   `surface` is `image`, `video` or `audio`. The boolean `confirm` is checked by omp and not sent to OD.
   Optional controls are `aspect`, `quality`, `resolution`, `length` (video seconds), `duration` (audio
   seconds), `voice`, `audioKind` (`music`, `speech`, `sfx`), `language`, `loop`, `promptInfluence` and
   `compositionDir`. OD decides which controls the model supports. `output` and `compositionDir` are
   project-relative. `image` names a primary reference; `images` is an array of additional names. Use up
   to 16 project PNG/JPEG/WebP/GIF files total, subject to stricter model limits. Never supply host paths,
   inline image data, provider URLs, keys or tokens.
3. The receipt (`details.kind: "mediaTask"`, `details.task.taskId`) means **accepted**, not finished.
   Use `wait_media_task` with the **task** id, not the project id. Each call returns one snapshot, not a
   task-list row. `body.timeoutMs` defaults to 25000 and is clamped to 0–25000. For `queued` or `running`,
   pass `task.nextSince` as the next `body.since` to receive new progress only. Ending a wait does not
   cancel generation. Both browser POSTs require the host's usual write authorization.
4. A `done` task can include `task.file` with the actual project file name, size, MIME type and generation
   metadata. Use the returned name, not the requested extension. A missing file or a file marked
   `intentionalStub` or `usedStubFallback` is not a generated deliverable. Failed or interrupted tasks
   retain `task.error.nextStep` and mark the tool result as an error. A billing refusal also carries
   `task.error.billingReason` (the daemon's reason, such as `insufficient_balance`, at most 120 characters)
   and, when the daemon supplies one, `task.error.rechargeUrl` — kept only when it is an absolute `https:`
   URL (`http:` only on a loopback host) without credentials and at most 2048 characters; anything else is
   dropped. The tool text, the terminal card and the collab card show both. **Never resubmit automatically**,
   including on `retry-later` or `confirm-paid-resubmission`. After an uncertain submission, check
   `mediaTasks` with `query: { "includeDone": "true" }` before considering a new, separately approved request.

```json
{ "action": "wait_media_task", "id": "task_123", "body": { "since": 0, "timeoutMs": 25000 } }
```

## CLI: `omp open-design`

The CLI is a thin, explicit surface over the same client. Its daemon URL comes from the operator's
`openDesign.daemonUrl`, then `OD_DAEMON_URL`, then the default; it does not require the agent tool to be
enabled. Actions are kebab-case route names, plus three aliases:

- `run` → `startRun`
- `get-run` → `run`
- `export` → `exportProject`

Both the CLI and the agent tool call the daemon directly rather than through a mounted proxy, so a host
server's `authorizeWrite` hook is not in their path. The CLI invocation itself is the user's authorization;
tool calls pass omp's approval gate.

With no action, the CLI prints `status`.

Flags:

| Flag              | Applies to                                          | Meaning                                                                         |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `--id <id>`       | actions with `:id`                                  | Project, media task, run, design system, skill, plugin, brand, live artifact, routine id. |
| `--name <name>`   | `file-preview`                                      | Project file name.                                                              |
| `--surface <kind>` | `prompt-template`                                   | `image` or `video`: the template surface the id lives on. Required.             |
| `--query <json>`  | actions with documented query keys                  | JSON object whose values are strings, e.g. `'{"projectId":"prj_123"}'`. Actions the daemon does not read query keys for reject a query with `BAD_REQUEST`. |
| `--body <json>`   | `POST` actions only                                 | JSON body, e.g. `'{"format":"pdf"}'`.                                           |
| `--input <zip>`   | `import-claude-design` only                         | Claude Design ZIP; mutually exclusive with `--body`.                            |
| `--output <file>` | export/preview raw responses; required for `export` | Destination file, or `-` for stdout. An existing file is refused before the daemon is contacted. |
| `--json`          | JSON responses only                                 | Print the full response instead of the human summary. `export`, the preview actions, `run-events`, and `install-plugin` return file bodies or event streams and reject `--json` with a usage error. |

`run-events` streams server-sent events to stdout. `install-plugin` consumes its install stream and prints
the installed plugin. The CLI never prints a token.

`export` applies the same **100 MiB** (`html`, `pdf`, `pptx`, `image`) and **1 GiB** (`mp4`, `zip`) caps as
the tool, checked against a declared `Content-Length` before any byte is written and against the running byte
count as the body streams; an unknown format uses the 100 MiB default. The preview actions it writes to
`--output` are bounded at 100 MiB, and `--output -` streams to stdout with no size budget. A refused,
failed, or interrupted download leaves no file behind: the CLI writes a sibling temporary file and renames
it to the destination only after the body completes.

```sh
omp open-design status
omp open-design projects --json
omp open-design project --id prj_123
omp open-design create-project --body '{"name":"Landing page"}'
omp open-design run --body '{"projectId":"prj_123","message":"Design a landing page"}'
omp open-design get-run --id run_123
omp open-design run-events --id run_123
omp open-design export --id prj_123 --body '{"format":"zip"}' --output ./site.zip
omp open-design import-claude-design --input ./claude-design.zip
omp open-design live-artifacts --query '{"projectId":"prj_123"}'
omp open-design prompt-template --surface image --id studio-portrait
```

`run` has no `--id`: the route is `POST /runs`, so `projectId` belongs in the body. Use `get-run --id` for a
run, then `export --id` for its project. The pinned daemon's prompt field is `message`, not `prompt`.

## Action map

Required input is listed for each action. "Write" actions are `POST`/`DELETE`; starting a run or critique,
installing or applying a plugin, running a routine, deploying, importing a folder or Claude Design ZIP, and
importing a design system from any source are approval tier `exec`. The CLI name is the kebab-case route
key unless an alias is noted; the tool name is the camelCase route key unless noted.

### Status and workspace

| CLI action             | Tool action          | Required input / body                                                                                             |
| ---------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `status`               | `status`             | None.                                                                                                             |
| `agents`               | `agents`             | None.                                                                                                             |
| `projects`             | `projects`           | None.                                                                                                             |
| `create-project`       | `createProject`      | `body: { name }`; optional `body.id` (a UUID is generated when omitted), `skillId`, `designSystemId`, `metadata`. |
| `project`              | `project`            | `id` project; optional `query: { ensureDir }` (any defined value creates the project directory on the daemon and makes this a write). |
| `delete-project`       | `deleteProject`      | `id` project (write).                                                                                             |
| `files`                | `files`              | `id` project; optional `query: { since }` (only files changed after that marker).                                  |
| `file-preview`         | `filePreview`        | `id` project, `name` file.                                                                                        |
| `conversations`        | `conversations`      | `id` project.                                                                                                     |
| `preview-url`          | `previewUrl`         | `id` project; optional `query: { file }`.                                                                         |
| `duplicate-project`    | `duplicateProject`   | `id` project; optional `body: { name }` (write).                                                                  |
| `import-folder`        | `importFolder`       | `body: { baseDir, name?, skillId?, designSystemId? }`; `baseDir` must be absolute (exec: reads a host directory into the daemon). |
| `import-claude-design` | `importClaudeDesign` | `input` `.zip` file; no `body` (exec: reads a host ZIP into the daemon).                                          |

### Runs and exports

| CLI action         | Tool action       | Required input / body                                                                                                                                                                          |
| ------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`             | `runs`            | Optional `query: { projectId?, conversationId?, status? }`.                                                                                                                                    |
| `run`              | `startRun`        | `body: { projectId }`; optional `message`, `conversationId`, `agentId`, `skillId`, `skillIds`, `pluginId`, `pluginInputs`, `model`, `resume`, `clientRequestId` (exec; starts an agent run).   |
| `get-run`          | `run`             | `id` run.                                                                                                                                                                                      |
| `cancel-run`       | `cancelRun`       | `id` run (write).                                                                                                                                                                              |
| `run-events`       | — (`waitRun`)     | `id` run; SSE stream. The tool's `waitRun` takes `id` + `timeoutMs` instead.                                                                                                                   |
| `export-manifest`  | `exportManifest`  | `id` project.                                                                                                                                                                                  |
| `export`           | `exportProject`   | `id` project; `body: { format, fileName?, title?, deck?, imageFormat?, width?, height?, versionId? }`; CLI `--output` required. Formats: `html`, `pdf`, `pptx`, `image`, `zip`, `mp4` (write). |
| `deploy-preflight` | `deployPreflight` | `id` project; `body: { fileName, providerId?, target? }` (write).                                                                                                                              |
| `deploy`           | `deploy`          | `id` project; `body: { fileName, providerId, target?, cloudflarePages? }` (exec).                                                                                                              |
| `deployments`      | `deployments`     | `id` project.                                                                                                                                                                                  |

Export details: `html` streams a standalone HTML file, `zip` streams the whole-project archive, and
`pdf`/`pptx`/`image` stream daemon-rendered output. **`mp4` does not render a video.** It returns an
already-rendered `.mp4` from the project's file manifest (the first one, or `body.fileName`); without one the
export fails with `NOT_FOUND`. `fileName` defaults to the project's entry file for the other formats.

Availability depends on the daemon build, not on omp:

| Format | What serves it | Works on a headless/source daemon |
| --- | --- | --- |
| `html` | daemon standalone-HTML bundler | yes |
| `zip` | daemon project archive (`/api/projects/:id/archive`) | yes |
| `mp4` | an existing rendered `.mp4` in the project | yes, when one exists |
| `pdf`, `pptx`, `image` | daemon desktop screenshot renderer | **no** — they answer `501` with "screenshot export is only available in the desktop runtime" until the desktop runtime is present |

Observed on the pinned headless daemon: `html` 200 `text/html`, `zip` 200 `application/zip`, `mp4` 400 when the
named file is not a rendered video, and `pdf`/`pptx`/`image` 501 with "screenshot export is only available
in the desktop runtime". The proxy reports the daemon's own message, so a dashboard or agent reads the real
reason; do not retry those three against a headless daemon.

Deploy notes: `providerId` is `vercel-self` or `cloudflare-pages`; `fileName` is the entry file; `target` is `preview` or
`production` where the provider supports it. Vercel rejects an explicit `target: "production"` on the
pinned daemon (use preview or omit `target`). Run `deploy-preflight` first to see file sizes and
broken/large/external-reference warnings.

### Design systems, skills, plugins, templates

| CLI action               | Tool action            | Required input / body                                                                                |
| ------------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `design-systems`         | `designSystems`        | None; the client rejects any query with `BAD_REQUEST`.                                               |
| `design-system`          | `designSystem`         | `id` design system.                                                                                  |
| `design-system-preview`  | `designSystemPreview`  | `id` design system.                                                                                  |
| `design-system-showcase` | `designSystemShowcase` | `id` design system.                                                                                  |
| `import-design-system`   | `importDesignSystem`   | `body: { source: "github" \| "local" \| "shadcn", … }` (exec: imports external content or reads a host directory). See below. |
| `skills`                 | `skills`               | None.                                                                                                |
| `skill`                  | `skill`                | `id` skill.                                                                                          |
| `skill-example`          | `skillExample`         | `id` skill.                                                                                          |
| `plugins`                | `plugins`              | None.                                                                                                |
| `plugin`                 | `plugin`               | `id` plugin.                                                                                         |
| `install-plugin`         | `installPlugin`        | `body: { source }` (exec). `source` is a marketplace name, `github:…`, `https://…`, or a local path. |
| `apply-plugin`           | `applyPlugin`          | `id` plugin; optional `body: { inputs?, grantCaps?, locale? }` (exec: applies executable plugin content). |
| `uninstall-plugin`       | `uninstallPlugin`      | `id` plugin (write).                                                                                 |
| `templates`              | `templates`            | None.                                                                                                |
| `design-templates`       | `designTemplates`      | None.                                                                                                |
| `prompt-templates`       | `promptTemplates`      | None.                                                                                                |
| `prompt-template`        | `promptTemplate`       | `id` prompt template; `surface` `image` or `video`. Returns the template with the full `prompt`.     |

`import-design-system` source-specific fields at the pinned daemon:

- `github`: a GitHub URL as `githubUrl` or `url`; optional `name`, `branch`, `importMode`,
  `craftApplies`.
- `local`: an absolute directory path as `baseDir`, `path`, or `localPath`; optional `name`,
  `importMode`, `craftApplies`.
- `shadcn`: a registry reference as `reference` or `url`; optional `name`, `importMode`, `craftApplies`.

Local imports must be absolute paths and cannot point at a filesystem root or the daemon's own runtime
data. Imports happen inside the daemon's filesystem, not inside omp.

`prompt-templates` lists templates without their prompt text; `prompt-template` fetches one detail and
returns `{ promptTemplate }` with the full `prompt`. Its `id` names a template in the chosen `surface`
directory. A surface other than `image` or `video` is a `BAD_REQUEST`; an id that is not a direct entry of
that directory, or does not exist, is a `NOT_FOUND`.

### Brands, live artifacts, media, critique, automations, clip

| CLI action              | Tool action           | Required input / body                                                                                                       |
| ----------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `brands`                | `brands`              | None.                                                                                                                       |
| `brand`                 | `brand`               | `id` brand.                                                                                                                 |
| `extract-brand`         | `extractBrand`        | `body: { name, url?, html? }`; at least one of `url` or `html` (exec: makes the daemon fetch an arbitrary URL).              |
| `live-artifacts`        | `liveArtifacts`       | **`query: { projectId }` required.**                                                                                        |
| `live-artifact-preview` | `liveArtifactPreview` | `id` artifact; **`query: { projectId }` required**; optional `variant` `rendered` (default), `template`, `rendered-source`. |
| `refresh-live-artifact` | `refreshLiveArtifact` | `id` artifact; **`query: { projectId }` required** (exec: re-runs connector data).                                          |
| `media-models`          | `mediaModels`         | Static by default; cloud: `query: { cloud: "true", projectId }`.                                                            |
| `generate-media`        | `generate_media`      | Project `id`; `body: { confirm: true, surface, model, prompt?, output? }` (exec). See [media generation](#media-generation). |
| `wait-media-task`       | `wait_media_task`     | Media task `id`; optional `body: { since, timeoutMs }` (one poll, 25 seconds maximum).                                      |
| `media-tasks`           | `mediaTasks`          | `id` project; optional `query: { includeDone }` (`1`/`true` includes terminal tasks).                                       |
| `critique`              | `critique`            | `id` project; `body` must be a JSON object, e.g. `{ "message": "focus" }` or `{}` (exec). Optional stable `clientRequestId`, `reasoning`, and `effort` alias. See below. |
| `conformance`           | `conformance`         | None; optional `query: { windowDays?, shippedThreshold?, cleanParseThreshold? }`.                                           |
| `routines`              | `routines`            | None.                                                                                                                       |
| `run-routine`           | `runRoutine`          | `id` routine (exec).                                                                                                        |
| `clip`                  | `clip`                | `body: { url, title, html?, selectionHtml?, screenshotPng?, clientRequestId?, target: { projectId?, newProjectName?, asBrand? } }` (write; `target.asBrand` is exec). |

`critique` on the pinned daemon is an **ordinary agent run**, because there is no separate critique-start
HTTP route. The proxy starts a run and returns its creation result (`runId`, `conversationId`, …). Whether
the native critique panel actually runs is decided daemon-side by the skill's `od.critique.policy`, the
project's `critiqueTheaterEnabled` metadata, and `OD_CRITIQUE_ENABLED` (subject to the daemon's rollout).
The tool and CLI cannot force native critique: the proxy always starts an ordinary run, and `body.message`
becomes the focus appended to its standard critique instruction. `conformance` reads the daemon's critique
conformance history when available. `clientRequestId` is a stable 1–128 character `[A-Za-z0-9._:-]` idempotency
key forwarded unchanged, so a retry does not start a second critique run. `effort` is not a daemon run field:
the proxy maps it to `reasoning` unless an explicit `reasoning` value is present.

`clip` composes ordinary daemon calls rather than a single upstream route:

- `target.projectId` appends to an existing project without overwriting files.
- `target.newProjectName` (or an absent project target) creates a new project; the capture becomes
  `index.html`.
- `clientRequestId` is an optional idempotency key for a clip that creates a project: it is used verbatim
  as the new project's id, and a retry that meets the daemon's "project id already exists" answer adopts
  that project and adds the next free `clip[-n].html` instead of failing or creating a second project.
- `target.asBrand: true` runs the brand pipeline and cannot be combined with `target.projectId`. A URL-only
  brand clip returns `{}` while extraction continues in the background; supplying `html` finishes it from
  the rendered page. `target.newProjectName` is the brand's `description`; the daemon's brand routes take
  no selection or screenshot, so `selectionHtml` and `screenshotPng` are project-clip fields only.
- `screenshotPng` is bare base64 PNG bytes or a `data:image/png;base64,` URL; the proxy validates the PNG
  signature.
- Without `html`, the clip stores a small reference page (title/URL/selection) instead of page markup.

## Example workflows

### Create, run, inspect, export

```sh
omp open-design status
omp open-design create-project --body '{"name":"Pricing page"}' --json
# capture project.id, then start a run
omp open-design run --body '{"projectId":"prj_123","message":"Design a pricing page with three tiers"}'
# capture runId, then follow it
omp open-design get-run --id run_123
omp open-design preview-url --id prj_123
omp open-design export --id prj_123 --body '{"format":"zip"}' --output ./pricing.zip
```

With the agent tool, replace the start step with `startRun` and use `waitRun` for completion. `waitRun`
returns the terminal run summary; it does not include progress snapshots or recent event lines, and it does
not cancel the run on timeout. Use the stats Runs view or CLI `run-events` when you need the live stream.

### Clip a page from the paired browser

The browser relay's clip action captures the current page or a selected element into a project or brand:

```json
{
	"action": "clip",
	"body": {
		"url": "https://example.com/pricing",
		"title": "Example pricing",
		"html": "<!doctype html>…",
		"selectionHtml": "<section>…</section>",
		"screenshotPng": "iVBORw0KGgo…",
		"target": { "newProjectName": "Example pricing" }
	}
}
```

Use `target.projectId` to add to a project, or `target.asBrand: true` to extract a brand kit. The paired
extension supplies the capture; unpaired browser contexts cannot reach the proxy.

### Import a design system and use it

```sh
omp open-design import-design-system --body '{"source":"github","githubUrl":"https://github.com/acme/design-tokens"}'
omp open-design design-systems
omp open-design create-project --body '{"name":"Docs site","designSystemId":"ds_acme"}'
```

For a local import, pass an absolute directory inside the daemon's host:

```sh
omp open-design import-design-system --body '{"source":"local","baseDir":"/srv/design-tokens","name":"Acme tokens"}'
```

### Review a design

```sh
omp open-design critique --id prj_123 --body '{"message":"Review the current design against the brief"}'
```

Follow the returned `runId` with `get-run`/`waitRun`. If no native critique panel appears, that is the
daemon's policy decision at the pinned version, not a proxy failure; the agent run itself still executes.

### Deploy a project

```sh
omp open-design deploy-preflight --id prj_123 --body '{"fileName":"index.html","providerId":"cloudflare-pages"}'
omp open-design deploy --id prj_123 --body '{"fileName":"index.html","providerId":"cloudflare-pages","target":"preview"}'
omp open-design deployments --id prj_123
```

`deploy` is approval tier `exec` in the tool because it publishes outside the local machine.

## Troubleshooting

| Symptom                                         | Cause / fix                                                                                                                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status` says `reachable: no`                   | The daemon is stopped, on another port, or misconfigured. Source checkouts use a dynamic port; copy the `tools-dev` URL.                                       |
| `UNAUTHORIZED` (401)                            | Set `openDesign.apiToken` in operator settings, or `OD_API_TOKEN` in the launch shell (Docker: `deploy/.env`). A value in a project `.env` is deliberately ignored. |
| `FORBIDDEN` (403) on stats or relay             | The request is not from a loopback client, is cross-site, or lacks pairing/same-origin authorization. Use the local UI/paired tab.                             |
| `FORBIDDEN` (403) on media or live artifacts    | Those six actions are loopback-only on the daemon side even with a token. Point `daemonUrl` at a loopback port, such as an SSH tunnel, instead of a LAN or proxied address. |
| Direct browser fetch to the daemon returns 403  | Expected: OD rejects foreign origins. Use an omp surface; the browser never calls the daemon directly.                                                         |
| `BAD_REQUEST` on live artifacts                 | `query.projectId` is required for `live-artifacts`, `live-artifact-preview`, and `refresh-live-artifact`.                                                      |
| Export fails with `NOT_FOUND` for `mp4`         | `mp4` delivers an existing rendered video; it does not render one. Render the video in OD, or pass an existing `.mp4` `fileName`.                              |
| Export says there is no entry file              | The project has no usable entry; pass `body.fileName` or inspect `export-manifest`.                                                                            |
| `TIMEOUT` on an ordinary action                 | The default budget is 30 s, or 600 s for slow `deploy`/duplicate/design-system/folder imports. Reads may be retried; writes are never replayed automatically and a timed-out non-idempotent write sets `outcomeUnknown`. Check the daemon state before any manual retry. |
| `waitRun` returns `TIMEOUT`                     | The run is still working. Call again with a larger `timeoutMs` or follow `get-run`; cancel explicitly if needed.                                               |
| Result has no `thumbnailDataUrl`                | Optional by design: Chromium is absent, launch/sandbox failed, the content type is unsupported, or the content exceeded the budget. The call itself succeeded. |
| Tool does not appear                            | `openDesign.enabled` is false, or only a project settings layer sets it. Enable it in operator settings; the running session reconciles immediately. |
| CLI works but the tool does not                 | Expected: the CLI ignores `openDesign.enabled`.                                                                                                                |
| Preview is blank or blocked                     | Previews are sandboxed HTML; check the project's entry/preview file and any external references. The daemon blocks foreign origins.                            |
| `open-design` reports an unknown action         | Use the kebab-case proxy route from the action map in this page, or the aliases `run`, `get-run`, and `export`. An unknown action is rejected with the full list of valid names; `--help` shows usage, flags, and examples, not the action list. |
| Shell says `od: invalid option` or prints octal | You invoked coreutils `/usr/bin/od`. omp never does; use `omp open-design …` instead.                                                                          |

## Unsupported capabilities

The integration intentionally does not provide:

- a generic passthrough to the daemon, arbitrary per-call daemon URLs, or arbitrary HTTP methods;
- browser-to-daemon calls, daemon credentials in browser code, or a public proxy/remote browser-facing
  Open Design gateway;
- `od` CLI execution, OD MCP installation, or upstream one-line installers;
- an omp video renderer (OD handles media generation; MP4 export only delivers a previously rendered file);
- raw `runEvents` streaming through the agent tool (use `waitRun`; the CLI has `run-events`);
- Open Design workspace/multiplayer identity bridging; the proxy does not forward workspace headers;
- live daemon access from collab guests, exported HTML session viewers, or the omp.sh site;
- daemon routes not listed in `OPEN_DESIGN_ROUTES` (including newer upstream-only routes);
- arbitrary subresource proxying: multi-file previews go through a minted, project-bound [preview
  scope](#security-and-approval), not through a general path passthrough.

## Preview iframes

For a preview that needs its sibling assets, mint a scope and point the iframe at it:

```ts
const od = createOpenDesignBrowserClient({ baseUrl: "/api/open-design" });
const scope = await od.createPreviewScope("prj_123", "index.html");
iframe.src = scope.url; // sandbox="allow-scripts", never allow-same-origin
// scope.expiresAt: mint a new one instead of reusing a stale URL
```

`scope.url` is relative to the proxy prefix, so it drops straight into a same-origin iframe. Nested files
are addressed with `od.previewScopeUrl(scope.scope, "img/logo.png")`. Single-file previews and downloads
keep using `filePreview` / `exportProject`.

For the route table and DTO ownership, see
[`packages/open-design/CONTRACT.md`](../packages/open-design/CONTRACT.md) and
[`packages/open-design/README.md`](../packages/open-design/README.md).

## Verifying the integration end to end

The live suites drive the real stack: a running Open Design daemon, and the real `omp` from this checkout in
`--mode rpc` with an isolated agent directory. Only the model is scripted, so `open_design` resolves its own
settings, talks HTTP to the daemon, and returns the `details` payload the transcript, the collab cards and
the HTML export render. One command runs the whole round and exits non-zero if any leg fails:

```sh
OD_DAEMON_URL=http://127.0.0.1:17531 OMP_E2E_MEDIA_STUBS=1 bun run e2e:open-design
```

| Leg | Covers | Needs |
| --- | --- | --- |
| `suites` | `packages/coding-agent/test/open-design-e2e-{tool,cli,relay}.test.ts`, one `bun test` process: every `open_design` action against the daemon, approval tiers, the `confirm: true` gate, the dotenv trust boundary, `UNREACHABLE`, the TUI presenter rendering of each result, the `omp open-design` subcommands, exclusive export destinations, and the browser relay's pairing, bearer scoping, writes and preview scopes | the daemon; an `aider` agent in it for the run lifecycle (any executable via `AIDER_BIN`) |
| `smoke` | `packages/open-design/scripts/smoke.ts`: status, catalogs, one project, clip, files, preview, HTML and ZIP exports, then the browser client through a loopback router | the daemon |
| `stats` | `packages/stats/scripts/e2e-open-design.ts`: the dashboard proxy contract over HTTP, then every Open Design tab of the dashboard in headless Chromium | the daemon; Chromium for the page pass; placeholder media for the generation case |
| `panel` | `packages/browser-relay/scripts/e2e-open-design.ts`: the unpacked extension, native messaging, the relay the host serves, and the side panel's Projects/Library/Create surfaces | the daemon; Chromium |
| `export` | `packages/collab-web/scripts/e2e-open-design.ts`: the canned session exported through the real exporter, made fully offline, then opened in headless Chromium — every card kind, a hostile inline preview included | Chromium; the two SRI-pinned export libraries fetchable once for inlining |

Knobs:

- `OD_DAEMON_URL` — the daemon every leg uses (trailing slashes are ignored). `OD_API_TOKEN`, when set, is
  handed to the browser legs as `OMP_E2E_OD_TOKEN`.
- `OMP_E2E_MEDIA_STUBS=1` — the daemon was started with `OD_MEDIA_ALLOW_STUBS=1`, so the media cases may
  submit one placeholder generation (free, no provider call). Without it those cases skip; the runner never
  invents the flag, because the daemon decides that capability in its own environment.
- `OMP_E2E_LEGS=suites,stats` — run a subset. An unknown name exits 2.
- `OMP_E2E_REQUIRE_DAEMON=1` — an unset or unreachable daemon is a failure (exit 2) instead of a
  print-the-recipe-and-exit-0. Use it in a gate that must not pass while skipping.
- `OMP_E2E_CHROME` — the Chromium binary (default `/usr/bin/chromium`).

The legs run sequentially: the stats leg binds fixed ports (17520-17529) and each browser leg starts its own
Chromium, so one gate at a time per machine.

Start the daemon somewhere isolated first — its own data dir, telemetry off, placeholder providers allowed,
and a deterministic `aider` stand-in so the run lifecycle never reaches a real agent or a paid provider:

```sh
git clone --no-local --no-checkout <open-design checkout> <scratch>/od-daemon
git -C <scratch>/od-daemon checkout --detach 54855ad6708eda666ed1ec69f5c1d84012171177
cd <scratch>/od-daemon
OPEN_DESIGN_POSTINSTALL_PHASE=dependencies pnpm install --frozen-lockfile
OPEN_DESIGN_POSTINSTALL_TARGETS='["apps/daemon"]' OPEN_DESIGN_POSTINSTALL_CONCURRENCY=8 pnpm run postinstall build

cat > <scratch>/bin/aider <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *omp-e2e-slow*) sleep 300 ;;
  --version) echo "aider 0.0.0-omp-stub" ;;
  *) echo "stub: hello" ;;
esac
EOF
chmod +x <scratch>/bin/aider

OD_DATA_DIR=<scratch>/daemon OD_PORT=17531 OD_BIND_HOST=127.0.0.1 \
  OPEN_DESIGN_VELA_TELEMETRY=0 OD_NEXT_TASK_OBSERVABILITY_MODE=off OD_MEDIA_ALLOW_STUBS=1 \
  AIDER_BIN=<scratch>/bin/aider \
  node apps/daemon/dist/cli.js --port 17531 --host 127.0.0.1 --no-open
```

`pnpm` and Node must come from the open-design checkout's toolchain (Node 24, pnpm 10.33.2). The phases
matter: with `OPEN_DESIGN_POSTINSTALL_PHASE=dependencies` the install skips the workspace TypeScript build,
and the second command builds only `apps/daemon` and its workspace dependencies. The install also compiles
`node-pty`'s native addon from source on Linux (the daemon's terminal sessions; no e2e leg drives them), so
the host needs a C/C++ toolchain: `gcc`/`g++`, `make` and `python3`.

Every skip is visible in the run's own counts:

- no daemon — the runner prints the recipe above and exits 0, or exits 2 under `OMP_E2E_REQUIRE_DAEMON=1`;
- `suites` — the run lifecycle case skips without an available `aider`, so start the daemon with `AIDER_BIN`
  pointing at the stub above: without it the leg still passes, but reports 1 skip; the media cases skip
  without `OMP_E2E_MEDIA_STUBS=1`;
- `stats` — the page pass skips without Chromium; the generation case also skips without the media opt-in or
  without a scoped cloud catalogue (a logged-in `vela` on the daemon host);
- `panel` — skips without Chromium or a built unpacked extension, and FAILS after 60 s when the extension
  loads but never publishes a relay endpoint: that is a broken pairing, not an absent dependency;
- `export` — runs only with `OMP_E2E=1` (the runner sets it for this leg), so an ordinary `bun test` in
  `packages/collab-web` stays hermetic. It skips without Chromium; once opted in, a failed export build is a
  failure.

The browser legs referee the network themselves: every http(s) request is refused by the CDP harness, in
out-of-process frames too, and hostname resolution is disabled for the browser, so a leaking page fails on
its own listener instead of reaching the network.
