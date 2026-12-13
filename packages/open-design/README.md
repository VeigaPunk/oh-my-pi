# Open Design

Shared contract and transport code for omp's Open Design integration in `@oh-my-pi/open-design`.

The package talks to a local Open Design (OD) daemon (pinned upstream `nexu-io/open-design@5898d2fe`,
v0.27.4). It contains no Open Design implementation of its own: it defines the DTOs and route table, a
server-side client for the daemon, a proxy router that omp servers mount, and a browser client for the
proxy.

| Module             | Runs in                               | Exports                                                                                                                                   |
| ------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `src/workspace.ts` | anywhere; types and pure helpers only | Workspace DTOs (projects, files, conversations, runs, export, deploy, critique, clip) and their OD source citations                       |
| `src/catalog.ts`   | anywhere; types and pure helpers only | Catalog and media DTOs (design systems, skills, plugins, templates, brands, live artifacts, media) and their OD source citations          |
| `src/contract.ts`  | anywhere; types and pure helpers only | Re-exports `./workspace` and `./catalog`, plus `OPEN_DESIGN_ROUTES`, `OPEN_DESIGN_PREFIX`, `OpenDesignToolDetails`, error codes           |
| `src/client.ts`    | Bun server side                       | `OpenDesignClient` (explicit `daemonUrl`/`token`, typed daemon calls)                                                                     |
| `src/router.ts`    | Bun server side                       | `createOpenDesignRouter(opts)` returning a `Request` handler                                                                              |
| `src/browser.ts`   | browser                               | `createOpenDesignBrowserClient({ baseUrl, fetch })`, `createPreviewScope`, SSE helper                                                     |
| `src/index.ts`     | —                                     | Server-side re-exports; import `@oh-my-pi/open-design/contract` for DTOs and routes and `@oh-my-pi/open-design/browser` for browser code  |

DTO field names follow the daemon responses at the pinned commit, and every shape in `src/workspace.ts` and
`src/catalog.ts` cites the OD source path it was taken from. [`CONTRACT.md`](./CONTRACT.md) maps the proxy
routes to the daemon routes they call.

## Why a proxy

The daemon answers `403` to foreign `Origin` headers (observed: `GET /api/projects` with
`Origin: http://evil.example`). Browser surfaces of omp therefore never call the daemon directly. Instead,
the omp web hosts that serve an Open Design UI — the stats dashboard and the browser relay — mount the
router from this package under `/api/open-design` and call the daemon server-side. Collab hosts do not
mount the router; collab guests render Open Design results only from stored tool details.

## Install

Inside the omp monorepo the package is a workspace member; other packages depend on it with
`"@oh-my-pi/open-design": "catalog:"`.

The package is registered in the repository release pipeline (`scripts/ci-release-publish.ts`) and install
smoke tests. After its first npm publication, install it with:

```sh
bun add @oh-my-pi/open-design
```

Until that release operation completes, use the workspace package from a source checkout rather than
expecting the registry version to exist. Trusted-publisher setup is likewise part of the release operation.

## Server usage

```ts
import { OpenDesignClient, createOpenDesignRouter } from "@oh-my-pi/open-design";

const openDesign = createOpenDesignRouter({
	client: new OpenDesignClient({ daemonUrl: "http://127.0.0.1:7456" }),
	authorizeWrite: request => isAuthenticatedWrite(request),
});

const response = await openDesign(request); // null when the path is outside /api/open-design
```

Mount the handler on the host server's own `fetch` pipeline under `/api/open-design`. Paths inside the
prefix that are not in the route table or the two preview-capability routes return `404`; paths outside the
prefix return `null` so the host continues routing them.

Writes (`POST` and `DELETE`) are denied unless the router's `authorizeWrite(request)` returns `true` (`PUT`
is not in the route table and returns `405`). Reads are open to the local surface. The router adds no
authorization model of its own: the embedding server supplies the check.

`OpenDesignClient` URL resolution:

1. The explicit `daemonUrl` option passed to `new OpenDesignClient(...)`,
2. `http://127.0.0.1:7456`.

This package reads no environment variable of its own: a project `.env` is writable by the repository, and
a daemon URL smuggled in there would receive the bearer token. Hosts resolve a trusted value (operator
settings `openDesign.daemonUrl` / `openDesign.apiToken`, then a non-project-dotenv `OD_DAEMON_URL` /
`OD_API_TOKEN` from the launch shell, `~/.env`, or the agent directory `.env`) and pass it in — see
`packages/coding-agent/src/tools/open-design-config.ts`.

Authentication: the host passes the daemon token as `token`. The client sends `Authorization: Bearer`
except on media waits (`POST /api/media/tasks/:id/wait`), where the daemon reserves Bearer for scoped tool
grants. That route uses OD's `open-design` HTTP Basic username and the same token. Credentials never belong
in URLs or browser calls.

## Browser usage

Browser code imports only the browser-safe entry points:

```ts
import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";

const od = createOpenDesignBrowserClient({ baseUrl: "/api/open-design", fetch });
const projects = await od.request("projects");
```

`src/browser.ts` performs typed calls against the proxy prefix and includes the SSE helper used to consume
run events. It has no daemon address and no credentials of its own.

### Project media

Use `od.mediaModels({ query: { cloud: "true", projectId } })` for the workspace catalogue. After explicit
approval of provider usage and possible charges, `od.generateMedia({ id: projectId, body })` requires
`body.confirm: true`, `surface` and `model`. References (`image`, `images`) are project-relative names.
The receipt is not a completed asset. Call `od.waitMediaTask({ id: taskId, body: { since, timeoutMs } })`
for one poll of at most 25 seconds, advancing `since` to `nextSince`. Both POSTs require host write
authorization. Do not retry generation automatically. See [media generation](../../docs/open-design.md#media-generation).

## Routes

`OPEN_DESIGN_ROUTES` is a const object keyed by action (`status`, `projects`, `runs`, `exportProject`, …);
each value is `{ method, path }` relative to `/api/open-design`. `OpenDesignAction` names the valid action
keys. Only those routes plus the two preview-capability routes below are served: there is no generic
passthrough.

Preview responses (`…/preview`) and export downloads stream through unchanged with their original content
type, carrying
`Content-Security-Policy: sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`
and `X-Content-Type-Options: nosniff`.

`filePreview` asks the daemon's structured document route only for DOCX, PPTX, and XLSX. HTML, PDF,
Markdown, text, code, images, audio, video, and other media stream from `/raw/` so the consumer receives the
bytes it renders or downloads.

Two capability routes sit beside the table: `POST /projects/:id/preview-scope` (a write) mints a
short-lived token bound to one project, and `GET /preview/:scope/<path>` serves that project's files
read-only without any header, which is what a sandboxed iframe needs. Mint from browser code with
`createOpenDesignBrowserClient(...).createPreviewScope(projectId, entry?)` (e.g., `od.createPreviewScope(...)`)
and use the returned `url` as the iframe `src`; server-side callers can `POST` to `previewScopePath(projectId)`
on the mounted proxy. The scope is the authorization for the file route only; every other request keeps its
host's credentials.

## Security

- **omp's browser surfaces never call the daemon directly.** All omp daemon requests originate from the
  host server, so foreign-`Origin` requests like `http://evil.example` remain blocked by the daemon.
  Note the known upstream limitation: the pinned daemon responds with `Access-Control-Allow-Origin: *` on
  `GET /api/projects/:id/raw/*` for `Origin: null` (sandboxed iframes), so treat the daemon port as
  reachable by local sandboxed pages and enable a daemon token on shared hosts — see
  [`docs/open-design.md`](../../docs/open-design.md#known-upstream-limitation-the-daemons-own-raw-cors).
- **No open proxy.** Only the routes in `OPEN_DESIGN_ROUTES` plus the two preview-capability routes
  (`POST /projects/:id/preview-scope` and `GET /preview/:scope/<path>`) are served; an unknown path inside
  the prefix is a `404`, and no path outside the prefix is touched.
- **Writes are denied by default.** `POST` and `DELETE` reach the daemon only when the embedding server's
  `authorizeWrite` check returns `true` (`PUT` returns `405`); reads stay on the local surface.
- **Credentials stay server-side.** The token is resolved by the host's Bun server code and handed to the
  client as `token`; browser bundles receive no daemon token. The status response reports the configured
  daemon address.
- **Previews render sandboxed.** HTML previews go into `<iframe sandbox="allow-scripts">` without
  `allow-same-origin`, so preview content cannot read cookies, storage, or the embedding document.
- **No `od` shell process.** The integration speaks HTTP. Never spawn `od` from this code: on Linux,
  `/usr/bin/od` is the coreutils octal dump, not the Open Design CLI.

## Development

```sh
bun run check   # oxlint, oxfmt --check, bun check
bun run fix     # oxlint --fix plus formatting
```

Keep `CONTRACT.md`, `src/workspace.ts`, `src/catalog.ts`, and `src/contract.ts` in sync when routes or DTOs
change.

`scripts/smoke.ts` is a development-only live probe. It reads `OD_DAEMON_URL` / `OD_API_TOKEN` itself and
passes them explicitly to `OpenDesignClient`; the library still has no environment fallback.
