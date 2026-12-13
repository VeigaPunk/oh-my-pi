# open_design

> Operate the local Open Design daemon through omp's typed server-side client (browser surfaces go through omp's mounted proxy): projects, runs, exports, deploys, design systems, skills, plugins, templates, brands, live artifacts, media, imports, critique, automations, and browser clips.

## Source

- Entry: `packages/coding-agent/src/tools/open-design.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/open-design.md`
- Key collaborators:
   - `packages/coding-agent/src/tools/open-design-config.ts` — `resolveOpenDesignConnection`: resolves operator-layer `openDesign.daemonUrl` and `openDesign.apiToken`, then non-project-dotenv `OD_DAEMON_URL` / `OD_API_TOKEN` from the launch shell, `~/.env`, or the agent directory `.env`, falling back to `http://127.0.0.1:7456` with no token.
   - `packages/open-design/src/client.ts` — `OpenDesignClient`: explicit `daemonUrl`/`token` (deliberately no environment fallback), timeouts, typed errors, query allowlist (`QUERY_KEYS`), and the per-action daemon route table.
   - `packages/open-design/src/contract.ts` — `OPEN_DESIGN_ROUTES` (one entry per action), `OpenDesignToolDetails` (the result payload every call carries), and the error codes.
   - `packages/open-design/src/workspace.ts` / `catalog.ts` — DTOs as the pinned daemon (`nexu-io/open-design@5898d2fe`) sends them, with upstream citations.
   - `packages/open-design/src/router.ts` — the proxy the web surfaces (stats dashboard and browser relay) mount under `/api/open-design`; allowlisted routes plus preview-capability routes only, writes behind the host's auth.
   - `packages/open-design/src/exports.ts` / `clip.ts` — composed adapters for `exportProject` and `clip`/`extractBrand`.
   - `packages/coding-agent/src/tools/open-design-details.ts` — narrows each daemon answer into `OpenDesignToolDetails` (counts, ids, preview URL, optional thumbnail whose complete data URL is ≤64 KiB).
   - `packages/coding-agent/src/tools/open-design-thumbnail.ts` — raster thumbnails for HTML/SVG/image previews via the isolated Chromium; never HTML/SVG or base64 HTML in details.
   - `packages/coding-agent/src/ui/tools/open-design.tsx` / `packages/coding-agent/src/ui/styles/tools/open-design.ts` — transcript presenter and look.
   - `docs/open-design.md` — setup, security model, surface matrix, and troubleshooting for the whole integration.

## Availability and approval

- `openDesign.enabled` defaults to `false`. The tool is created only when the operator enables it; the flag is read from the operator's layers only (`grantAuthority()`), so a project settings file cannot turn it on. Toggling it in operator settings reconciles the tool in the running session.
- The tool's `loadMode` is `discoverable`: when `tools.commands` is enabled, omp mounts it as a bash command instead of sending its schema on every request. It needs `bash` to be active.
- `openDesign.daemonUrl` and `openDesign.apiToken` are read from operator layers only (`grantAuthority()`); when empty, they fall back to `OD_DAEMON_URL` / `OD_API_TOKEN` from the launch shell, `~/.env`, or the agent directory's `.env`, then `http://127.0.0.1:7456` with no token. A name a checkout's `.env` defines is ignored, and the trusted `~/.env` or agent-directory `.env` value is used instead. This trust check never follows the session's mutable cwd, so `/cd` does not trust a new directory's `.env`. No parameter overrides the URL or supplies a token. The token is sent as `Authorization: Bearer`, except `wait_media_task` (`POST /api/media/tasks/:id/wait`), which uses OD's HTTP Basic scheme (`open-design:<token>`).
- Approval tiers:
   - **read**: `GET` actions (except `project` with `query.ensureDir` present), `waitRun`, and `wait_media_task`.
   - **write**: `project` with `query.ensureDir` (**any** defined value, because the daemon may treat any value as truthy and creates the project directory on disk; omp fails closed instead of parsing spellings), other state-changing `POST`/`DELETE` actions (including `clip` without `target.asBrand: true`), and the local `exportProject` write.
   - **exec**: `generate_media`, `startRun`, `installPlugin`, `applyPlugin`, `runRoutine`, `deploy`, `critique`, `refreshLiveArtifact`, `extractBrand`, `importFolder`, `importDesignSystem` (all sources), `importClaudeDesign`, and `clip` with `target.asBrand: true` (they incur provider charges, start or apply work, publish, re-run connector data, make the daemon fetch a URL, import external content, or read a host file/directory).
- `generate_media` is **exec** and requires explicit `body.confirm: true` for each submission. The configured provider may charge for it. `wait_media_task` is **read** in the agent; both browser POSTs still require host write authorization.
- `exportProject` writes exactly one local file, never overwrites, and applies `tools.restrictedFolders`. It refuses results over 100 MiB for `html`/`pdf`/`pptx`/`image` and over 1 GiB for `mp4`/`zip`; the CLI applies the same caps. `waitRun` polls instead of holding a stream and returns no progress or event-line payload.

## Inputs

| Field       | Type                      | Required | Description                                                                                                                |
| ----------- | ------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `action`    | action name               | Yes      | See **Actions**. The two media POSTs use `generate_media` and `wait_media_task` in the agent.                              |
| `id`        | `string`                  | Per call | Project, media task, run, design-system, skill, plugin, prompt-template, brand, live-artifact, or routine id. Required for `:id`. |
| `name`      | `string`                  | Per call | Project-relative file name, used by `filePreview`.                                                                         |
| `surface`   | `"image" \| "video"`      | Per call | Template surface; required by `promptTemplate`, because the route is `/prompt-templates/:surface/:id`.                     |
| `query`     | `Record<string, string>`  | Per call | Query-string parameters; only actions in `QUERY_KEYS` accept documented keys (unknown keys fail with `BAD_REQUEST`). Live artifacts require `{ projectId }`. |
| `body`      | `Record<string, unknown>` | Per call | JSON body for POST actions, in the daemon's own shape (for example `{ name }`, `{ format, fileName }`, `{ source }`).       |
| `input`     | `string`                  | Per call | Local `.zip` path for `importClaudeDesign` (≤100 MiB).                                                                     |
| `output`    | `string`                  | Per call | Local destination for `exportProject`; an existing file is refused. Results are capped at 100 MiB (`html`/`pdf`/`pptx`/`image`) or 1 GiB (`mp4`/`zip`). |
| `timeoutMs` | `number`                  | No       | `waitRun` deadline, 1000–600000 ms (default 120000). Other actions use the client's timeout.                               |

## Actions

- **Status and catalog**: `status`, `agents`, `designSystems`, `designSystem`, `designSystemPreview`, `designSystemShowcase`, `skills`, `skill`, `skillExample`, `plugins`, `plugin`, `templates`, `designTemplates`, `promptTemplates`, `promptTemplate` (one template's detail: `id` plus `surface`; the list omits `prompt`, the detail returns it as the result text, bounded to 4,000 characters), `brands`, `brand`, `mediaModels`, `routines`, `conformance`.
- **Projects and files**: `projects`, `createProject`, `project`, `deleteProject`, `files`, `filePreview`, `conversations`, `previewUrl`, `duplicateProject`, `mediaTasks`, `refreshLiveArtifact`, `liveArtifacts`, `liveArtifactPreview`. `filePreview` streams raw daemon bytes for HTML, PDF, Markdown, text, code, images, audio, and video; only DOCX/PPTX/XLSX use the structured document preview.
- **Runs**: `runs`, `startRun`, `run`, `cancelRun`, `waitRun` (polls `run` until a terminal status or the deadline, returning the run summary; it does not include progress or recent event lines, and the raw `runEvents` stream is not exposed to the model).
- **Media**: `generate_media` (project `id`, `body: { confirm: true, surface, model, prompt?, output? }`) and `wait_media_task` (task `id`, optional `body: { since, timeoutMs }`). See [media generation](../open-design.md#media-generation) for reference paths, model options, and the provider approval rule.
- **Export and deploy**: `exportManifest`, `exportProject` (`html` | `pdf` | `pptx` | `image` | `zip` | `mp4`), `deployPreflight`, `deploy`, `deployments`. `html`/`zip` work on any daemon, `mp4` delivers an existing rendered video, and `pdf`/`pptx`/`image` need the daemon's desktop runtime (they answer `501` on a headless daemon).
- **Mutating catalog operations**: `importDesignSystem` (`{ source: "github" | "local" | "shadcn", … }`; exec for every source), `installPlugin`, `applyPlugin`, `uninstallPlugin`, `extractBrand`, `runRoutine`.
- **Import, critique, clip**: `importClaudeDesign` (exec), `importFolder`, `critique`, `clip`.

## Results

Every result carries `details: OpenDesignToolDetails`, a tagged union by `kind`: `status`, `project`,
`projectList`, `run`, `mediaTask`, `artifact`, `export`, `designSystem`, `designSystemList`, `skillList`, `pluginList`,
`deploy`, `error`. Details hold ids, counts, an optional `previewUrl` relative to `/api/open-design`, and
an optional `thumbnailDataUrl` whose complete data URL is ≤64 KiB when a raster preview could be produced, so transcripts and the HTML
export viewer render without daemon access. Model-visible text stays a short summary: binary bodies, full
HTML, and base64 never enter the transcript.

`mediaTask` contains a `task` receipt or a wait snapshot. Acceptance is not completion. While queued or
running, call `wait_media_task` again with `body.since` set to `task.nextSince`. Each wait lasts at most
25 seconds; stopping it does not cancel the provider task. A done snapshot can include the actual project
`task.file`. Failed or interrupted tasks retain `task.error.nextStep` and set `isError`; transport errors
use `kind: "error"`. A billing refusal adds `task.error.billingReason` (bounded to 120 characters) and, when
safe, `task.error.rechargeUrl` (absolute `https:`, or `http:` on loopback, no credentials, at most 2048
characters; otherwise dropped); both reach the tool text and the cards. Never retry generation automatically.

## Notes

- Daemon versions: routes and DTOs follow `nexu-io/open-design@5898d2fe` (v0.27.4). A newer daemon may add
  fields; unknown fields are ignored, and an action the daemon no longer serves surfaces as `kind: "error"`.
- `mp4` export delivers an already-rendered `.mp4` from the project; rendering video is the daemon's job.
- The slow non-idempotent writes `deploy`, `duplicateProject`, `importDesignSystem`, and `importFolder` use a
  600-second default budget instead of 30 seconds. A timed-out non-idempotent write sets
  `outcomeUnknown: true`; writes are never retried automatically, so inspect the daemon before retrying.
- `critique` accepts a stable `clientRequestId` (1–128 characters from `[A-Za-z0-9._:-]`) and maps an
  `effort` value to the daemon's `reasoning` field; an explicit `reasoning` wins.
- Errors are typed: `UNREACHABLE`, `TIMEOUT`, `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
  `DAEMON_ERROR`, `INVALID_RESPONSE`, `PAYMENT_REQUIRED` (HTTP 402 or the daemon's
  `PROVIDER_PAYMENT_REQUIRED`). A run that fails with `run.errorCode` `PROVIDER_PAYMENT_REQUIRED` is
  summarized as a payment/billing problem, not a bad request. A `403` from the daemon usually means a
  foreign `Origin` reached it directly, or the daemon denied the operation. The agent tool and the CLI call
  the daemon server-side directly; only browser surfaces go through a mounted proxy.
