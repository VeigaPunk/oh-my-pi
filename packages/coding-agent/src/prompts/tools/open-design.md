# Open Design

`open_design` operates the local Open Design (OD) daemon directly from this host. It lists and creates
projects, starts and watches runs, saves exports, deploys, imports, and manages design systems, skills,
plugins, templates, brands, live artifacts, media, critique, automations, and browser clips.

The daemon URL and token are operator settings (settings, then a launch-shell variable); a project
`.env` cannot set either. Never ask for, paste, or invent a daemon URL or credential: there is
deliberately no parameter for either. These calls do not pass through omp's browser-facing proxy: the
tool resolves the operator connection and calls the daemon in-process, so the tool's approval tiers are
the authorization boundary on this path.

## Call shape

- `action` (required): one of the actions below. `waitRun` polls a run; the daemon's raw run-event stream
  is not exposed.
- `id`: the opaque project, media task, run, design-system, skill, plugin, brand, live-artifact, or routine id, as
  returned by an earlier call.
- `name`: the project-relative file name for `filePreview` only.
- `surface`: `image` or `video` for `promptTemplate` only.
- `query`: query-string parameters as a `Record<string, string>`.
- `body`: the JSON request body for POST actions. Pass exactly the daemon-shaped object described below;
  do not wrap it in another envelope.
- `input`: local path to a `.zip` for `importClaudeDesign`.
- `output`: local destination path for `exportProject`.
- `timeoutMs`: `waitRun` deadline only (default 120000, clamped to 1000..600000).

`body` must be a JSON object, never a string containing JSON. Binary data does not go in `body`: the only
file upload is `importClaudeDesign` via `input`, and the only file download is `exportProject` via `output`.

## Approvals and local files

- GET-backed actions and `wait_media_task` are **read** calls. The one exception is `project` with
  `query.ensureDir` present at all: **any** value is **write** because it creates the project directory on
  the daemon host, and the daemon may treat any value as truthy.
- State-changing POST/DELETE actions and the local export write are **write** calls. They change daemon
  project state or write one local file.
- **Exec** calls are `startRun`, `generate_media`, `installPlugin`, `applyPlugin`, `runRoutine`, `deploy`,
  `critique`, `refreshLiveArtifact`, `extractBrand`, `importFolder`, `importDesignSystem` (every source),
  and `clip` with `body.target.asBrand: true`. They start agents, install or apply executable plugin
  content, publish externally, fetch arbitrary URLs, re-run data sources, or read a host directory into the
  daemon.
- `generate_media` requires explicit approval for the submission and possible provider charges before
  setting `body.confirm` to `true`. Never infer consent from an earlier submission.
- `exportProject` requires `output`, writes a new file, and refuses to overwrite an existing path. Relative
  paths resolve against the session working directory. A failed or aborted download leaves no partial file.
- `importClaudeDesign` reads the `.zip` named by `input` (maximum 100 MiB) and refuses other file types.
- `tools.restrictedFolders` applies to the input ZIP, the export destination, and the host directories named
  by `importFolder` and local `importDesignSystem` imports. If an approval is denied, report the denial;
  never retry around it.

## Runs

`startRun` is asynchronous. It returns a `runId` (the response also names the resolved conversation and
assistant message when known). Follow it with `waitRun`; do not poll `run` by hand or call the event stream.

`waitRun` polls until the run reaches a real terminal status (`succeeded`, `failed`, or `canceled`) or its
`timeoutMs` deadline expires. A timeout is an error result: inspect the reported status, then either call
`waitRun` again with a larger `timeoutMs` or `cancelRun`. A succeeded run can still have no valid
deliverable; read the run's deliverable fields before claiming the project is finished.

## Actions

### Status and agents

- `status`: daemon reachability, version, and whether a token is configured. Use it first when another
  action reports an unreachable daemon.
- `agents`: installed OD agent definitions and their availability/auth diagnostics.

### Projects, files, and runs

- `projects`: list projects. The pinned daemon's list route reads no filter, so it takes no `query`.
- `createProject`: requires `body.name`. `body.id` may be omitted — the client generates a UUID. Other
  fields include `skillId`, `designSystemId`, `pendingPrompt`, `metadata`, `customInstructions`, and
  `skipDiscoveryBrief`. Returns the project and any seeded conversation.
- `project`: `id`; returns the project detail plus its resolved working directory when present.
- `deleteProject`: `id`; destructive, removes the project and its files.
- `duplicateProject`: `id`; optional `body.name`; copies project files into a new project.
- `files`: `id`; lists project files with kind, size, and mime.
- `filePreview`: `id` + `name`; returns a preview artifact for that project file.
- `conversations`: `id`; lists the project's conversations.
- `previewUrl`: `id`; returns the project's short-lived preview URL metadata.
- `runs`: list runs, optionally filtered by `query.projectId`, `query.conversationId`, or `query.status`.
- `startRun`: requires `body.projectId`; commonly `body.message` (the user prompt), plus optional
  `conversationId`, `agentId`, `skillId`/`skillIds`, `pluginId`, `pluginInputs`, `model`, and `resume`.
  Returns a `runId`; follow with `waitRun`.
- `run`: `id`; one run snapshot.
- `cancelRun`: `id`; requests cancellation of a queued/running run.
- `waitRun`: `id` + optional `timeoutMs`; returns the terminal run snapshot and its details.

### Export and deploy

- `exportManifest`: `id`; the project's export manifest (entry file, included files, artifacts).
- `exportProject`: `id` + `output`; `body.format` is required and must be `html`, `pdf`, `pptx`, `mp4`,
  `zip`, or `image`. Optional body knobs: `fileName` (source entry file; the export manifest entry is used
  when omitted), `title`, `deck`, `imageFormat` (`png`/`jpeg`), `width`, `height`, `versionId`. The download
  is streamed to `output`; the result reports format, file name, and byte count. `html`, `zip` and `mp4`
  work against any daemon (with `mp4` only when the project already has a rendered video); `pdf`, `pptx`
  and `image` need the daemon's desktop runtime and answer `501` on a headless daemon — report that and do
  not retry.
- `deployPreflight`: `id`; requires `body.fileName`; optional `providerId`, `target`. Validates the deploy
  file set, size, and warnings without publishing.
- `deploy`: `id`; requires `body.fileName`; optional `providerId` (`vercel-self` default or
  `cloudflare-pages`), `target` (`preview`/`production`), and provider options. Publishes externally.
  Vercel rejects an explicit `production` target.
- `deployments`: `id`; recent deployments and their URLs/status.

### Design systems, skills, templates, plugins

- `designSystems`: list installed design systems.
- `designSystem`: `id`; detail with the design-system body.
- `designSystemPreview` / `designSystemShowcase`: `id`; preview artifacts.
- `importDesignSystem`: `body.source` selects `github`, `local`, or `shadcn`. GitHub takes `body.url` or
  `body.githubUrl` (optional `branch`); local takes an absolute `body.path`/`body.baseDir` directory on
  the daemon host; shadcn takes `body.reference` (or `body.url`). Optional `body.name`, `importMode`, and
  `craftApplies` pass through. Creates a local design system.
- `skills`: list skills. `skill`: `id`, detail with the SKILL.md body. `skillExample`: `id`, preview HTML.
- `plugins`: list installed plugins. `plugin`: `id`, one plugin.
- `installPlugin`: requires `body.source` (marketplace name, `github:owner/repo`, `https://…`, or a local
  path). The daemon answers with a progress stream; the tool returns the installed plugin only after the
  terminal success event. HTTP 200 alone is not success, and an error event is surfaced as the tool error.
- `applyPlugin`: `id`; applies a plugin snapshot. Pass `body.inputs` for plugin-declared inputs, optional
  `body.grantCaps` for extra capability grants, and optional `body.locale`.
- `uninstallPlugin`: `id`; removes installed plugin content.
- `templates`, `designTemplates`, `promptTemplates`: template catalogs; `promptTemplates` omits each
  template's prompt text.
- `promptTemplate`: `surface` plus `id`; returns the template record and its full prompt (bounded to 4000
  characters). Use it when the user wants the actual prompt text, not just the catalog row.

### Brands, live artifacts, media

- `brands`: list saved brands. `brand`: `id`, brand detail.
- `extractBrand`: `body.name`, plus `body.url` or `body.html`; extracts brand colors, typography, logo, and
  voice. It is exec-tier because the daemon fetches the supplied URL. Not a deploy: nothing is published.
- `liveArtifacts`: requires `query.projectId`; lists that project's live artifacts.
- `liveArtifactPreview`: `id` + `query.projectId`; preview of one live artifact.
- `refreshLiveArtifact`: `id` + `query.projectId`; re-renders the artifact and mutates project state.
- `mediaModels`: static image, video and audio model IDs. Use `query: { "cloud": "true", "projectId": "…" }`
  for the project's cloud catalogue; never infer cloud availability from the static list.
- `generate_media`: project `id`, `body: { confirm: true, surface, model, prompt?, output? }`.
  Use `image`, `video` or `audio` for `surface` and a model ID, not an endpoint. Optional model controls:
  `aspect`, `quality`, `resolution`, `length` (video seconds), `duration` (audio seconds), `voice`,
  `audioKind` (`music`, `speech`, `sfx`), `language`, `loop`, `promptInfluence`, `compositionDir`.
  `output` and `compositionDir` are project-relative. Supply references as `image` (one project file name)
  and/or `images` (an array of names), up to 16 PNG/JPEG/WebP/GIF references total. No URLs, host paths,
  inline bytes, credentials or provider settings. A receipt means accepted, not finished.
- `wait_media_task`: task `id`, optional `body: { since, timeoutMs }`. One poll (0–25000 ms, default 25000).
  On `queued` or `running`, wait again with `since` set to the returned `nextSince`. A timeout or stopping
  the wait does not cancel generation. On `done`, use the actual `file.name` and metadata; never claim
  a missing file or a placeholder as a generated deliverable. On `failed` or `interrupted`, report
  `error.nextStep` when present, and `error.billingReason` / `error.rechargeUrl` when the provider needs
  payment (point the user at the recharge link; never pay or retry on their behalf). Never automatically
  resubmit generation, even on `retry-later` or `confirm-paid-resubmission`.
- `mediaTasks`: project `id`; use `query: { "includeDone": "true" }` to reconcile a lost receipt or
  uncertain submission before considering another request.

### Import, critique, automations, clip

- `importClaudeDesign`: `input` must be a local `.zip` (≤ 100 MiB). The client uploads it as the Claude
  Design archive; `body` is not used.
- `importFolder`: `body.baseDir` must be an absolute directory path on the daemon host. Optional `body.name`,
  `skillId`, `designSystemId`. Links that folder as a project working directory.
- `critique`: `id`; the client starts an ordinary OD run whose message is a generated five-dimension
  critique brief. `body.message` becomes the brief's `Focus` (truncated). Follow the returned run id with
  `waitRun`.
- `conformance`: critique conformance history and ratchet decision.
- `routines`: list saved automation routines. `runRoutine`: `id`; runs a routine (exec) and returns its
  `agentRunId`; the result's id is that agent run id — follow it with `waitRun`.
- `clip`: `body.url`, `body.title`, optional `body.html`, `body.selectionHtml`, `body.screenshotPng`
  (base64 relay capture, no `data:` prefix), optional `body.clientRequestId` (idempotency key: becomes
  the new project's id, so a retried clip does not create a second project), and `body.target` (`{
  projectId?, newProjectName?, asBrand? }`). Creates a project and/or extracts a brand. Use this only
  with relay-captured content, never model-fabricated screenshots. `target.asBrand` makes the daemon
  fetch the clipped URL, so it is an exec-tier call, and it accepts only `html`: the picked selection and
  the screenshot are project-clip fields.

## Result handling

Tool results are bounded text plus structured `details`; previews expose a proxy-relative `previewUrl` and
possibly an inline thumbnail. Never copy raw HTML, base64 images, or full plugin/skill bodies into your
reply. Report ids, statuses, file paths, byte sizes, URLs, and warnings from `details`.

## Examples

Check the daemon, then list projects:
```json
{ "action": "status" }
```

```json
{ "action": "projects" }
```

Create a project and start a run; then wait for the real terminal state:
```json
{ "action": "createProject", "body": { "name": "Acme landing page", "pendingPrompt": "Design a landing page for Acme." } }
```

```json
{ "action": "startRun", "body": { "projectId": "<projectId>", "message": "Create a responsive landing page with a pricing section." } }
```

```json
{ "action": "waitRun", "id": "<runId>", "timeoutMs": 300000 }
```

Export a deck to PDF without overwriting anything:
```json
{ "action": "exportProject", "id": "<projectId>", "body": { "format": "pdf", "deck": true }, "output": "exports/acme-deck.pdf" }
```

Import a Claude Design archive:
```json
{ "action": "importClaudeDesign", "input": "imports/claude-design-export.zip" }
```

Install a plugin and inspect one live artifact:
```json
{ "action": "installPlugin", "body": { "source": "github:acme/design-plugin" } }
```

```json
{ "action": "liveArtifactPreview", "id": "<artifactId>", "query": { "projectId": "<projectId>" } }
```

Preview one project file by name:
```json
{ "action": "filePreview", "id": "<projectId>", "name": "index.html" }
```
