# open_design

> Operate the local Open Design daemon through omp's server-side proxy: projects, runs, exports, deploys, design systems, skills, plugins, templates, brands, live artifacts, media, imports, critique, automations, and browser clips.

## Source

- Entry: `packages/coding-agent/src/tools/open-design.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/open-design.md`
- Key collaborators:
   - `packages/open-design/src/client.ts` — `OpenDesignClient`: daemon discovery (`openDesign.daemonUrl` → `OD_DAEMON_URL` → `http://127.0.0.1:7456`), bearer token (`OD_API_TOKEN`), timeouts, typed errors, and the per-action daemon route table.
   - `packages/open-design/src/contract.ts` — `OPEN_DESIGN_ROUTES` (one entry per action), `OpenDesignToolDetails` (the result payload every call carries), and the error codes.
   - `packages/open-design/src/workspace.ts` / `catalog.ts` — DTOs as the pinned daemon (`nexu-io/open-design@5898d2fe`) sends them, with upstream citations.
   - `packages/open-design/src/router.ts` — the proxy the web surfaces mount under `/api/open-design`; allowlisted routes only, writes behind the host's auth.
   - `packages/open-design/src/exports.ts` / `clip.ts` — composed adapters for `exportProject` and `clip`/`extractBrand`.
   - `packages/coding-agent/src/tools/open-design-details.ts` — narrows each daemon answer into `OpenDesignToolDetails` (counts, ids, preview URL, ≤64 KiB thumbnail).
   - `packages/coding-agent/src/tools/open-design-thumbnail.ts` — raster thumbnails for HTML/SVG/image previews via the isolated Chromium; never HTML/SVG or base64 HTML in details.
   - `packages/coding-agent/src/ui/tools/open-design.tsx` / `packages/coding-agent/src/ui/styles/tools/open-design.ts` — transcript presenter and look.
   - `docs/open-design.md` — setup, security model, surface matrix, and troubleshooting for the whole integration.

## Availability and approval

- `openDesign.enabled` defaults to `false`. The tool is created only when the operator enables it; the flag is read from the operator's layers only (`grantAuthority()`), so a project settings file cannot turn it on.
- `openDesign.daemonUrl` points at the daemon; empty means `OD_DAEMON_URL`, then `http://127.0.0.1:7456`. No parameter overrides the URL or supplies a token.
- Approval tiers: GET actions are **read**; state-changing POST/DELETE actions and the local export write are **write**; `startRun`, `installPlugin`, `applyPlugin`, `runRoutine`, `deploy`, `critique`, `refreshLiveArtifact`, `extractBrand`, `importFolder`, and `importDesignSystem` with `source: "local"` are **exec** (they start or apply work, publish, re-run connector data, make the daemon fetch a URL, or read a host directory).
- `generate_media` is **exec** and requires explicit `body.confirm: true` for each submission. The configured provider may charge for it. `wait_media_task` is **read** in the agent; both browser POSTs still require host write authorization.
- `exportProject` writes exactly one local file, never overwrites, and applies `tools.restrictedFolders`. `waitRun` polls instead of holding a stream.

## Inputs

| Field       | Type                      | Required | Description                                                                                                                |
| ----------- | ------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `action`    | action name               | Yes      | See **Actions**. The two media POSTs use `generate_media` and `wait_media_task` in the agent.                             |
| `id`        | `string`                  | Per call | Project, media task, run, design-system, skill, plugin, brand, live-artifact, or routine id. Required for `:id`.          |
| `name`      | `string`                  | Per call | Project-relative file name, used by `filePreview`.                                                                         |
| `query`     | `Record<string, string>`  | Per call | Query-string parameters. Live artifacts require `{ projectId }`.                                                           |
| `body`      | `Record<string, unknown>` | Per call | JSON body for POST actions, in the daemon's own shape (for example `{ name }`, `{ format, fileName }`, `{ source }`).      |
| `input`     | `string`                  | Per call | Local `.zip` path for `importClaudeDesign` (≤100 MiB).                                                                     |
| `output`    | `string`                  | Per call | Local destination for `exportProject`; an existing file is refused.                                                        |
| `timeoutMs` | `number`                  | No       | `waitRun` deadline, 1000–600000 ms (default 120000). Other actions use the client's timeout.                               |

## Actions

- **Status and catalog**: `status`, `agents`, `designSystems`, `designSystem`, `designSystemPreview`, `designSystemShowcase`, `skills`, `skill`, `skillExample`, `plugins`, `plugin`, `templates`, `designTemplates`, `promptTemplates`, `brands`, `brand`, `mediaModels`, `routines`, `conformance`.
- **Projects and files**: `projects`, `createProject`, `project`, `deleteProject`, `files`, `filePreview`, `conversations`, `previewUrl`, `duplicateProject`, `mediaTasks`, `refreshLiveArtifact`, `liveArtifacts`, `liveArtifactPreview`.
- **Runs**: `runs`, `startRun`, `run`, `cancelRun`, `waitRun` (polls `run` until a terminal status or the deadline; the raw `runEvents` stream is not exposed to the model).
- **Media**: `generate_media` (project `id`, `body: { confirm: true, surface, model, prompt?, output? }`) and `wait_media_task` (task `id`, optional `body: { since, timeoutMs }`). See [media generation](../open-design.md#media-generation) for reference paths, model options, and the provider approval rule.
- **Export and deploy**: `exportManifest`, `exportProject` (`html` | `pdf` | `pptx` | `image` | `zip` | `mp4`), `deployPreflight`, `deploy`, `deployments`. `html`/`zip` work on any daemon, `mp4` delivers an existing rendered video, and `pdf`/`pptx`/`image` need the daemon's desktop runtime (they answer `501` on a headless daemon).
- **Mutating catalog operations**: `importDesignSystem` (`{ source: "github" | "local" | "shadcn", … }`), `installPlugin`, `applyPlugin`, `uninstallPlugin`, `extractBrand`, `runRoutine`.
- **Import, critique, clip**: `importClaudeDesign`, `importFolder`, `critique`, `clip`.

## Results

Every result carries `details: OpenDesignToolDetails`, a tagged union by `kind`: `status`, `project`,
`projectList`, `run`, `mediaTask`, `artifact`, `export`, `designSystem`, `designSystemList`, `skillList`, `pluginList`,
`deploy`, `error`. Details hold ids, counts, a `previewUrl` relative to `/api/open-design`, and a ≤64 KiB
`thumbnailDataUrl` when a raster preview could be produced, so transcripts and the HTML export viewer
render without daemon access. Model-visible text stays a short summary: binary bodies, full HTML, and
base64 never enter the transcript.

`mediaTask` contains a `task` receipt or a wait snapshot. Acceptance is not completion. While queued or
running, call `wait_media_task` again with `body.since` set to `task.nextSince`. Each wait lasts at most
25 seconds; stopping it does not cancel the provider task. A done snapshot can include the actual project
`task.file`. Failed or interrupted tasks retain `task.error.nextStep` and set `isError`; transport errors
use `kind: "error"`. Never retry generation automatically.

## Notes

- Daemon versions: routes and DTOs follow `nexu-io/open-design@5898d2fe` (v0.27.4). A newer daemon may add
  fields; unknown fields are ignored, and an action the daemon no longer serves surfaces as `kind: "error"`.
- `mp4` export delivers an already-rendered `.mp4` from the project; rendering video is the daemon's job.
- Errors are typed: `UNREACHABLE`, `TIMEOUT`, `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`,
  `DAEMON_ERROR`, `INVALID_RESPONSE`. A `403` from the daemon usually means a foreign `Origin` reached it
  directly, or the daemon denied the operation. The agent tool and the CLI call the daemon server-side
  directly; only browser surfaces go through a mounted proxy.
