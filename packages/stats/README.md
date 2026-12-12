# @oh-my-pi/omp-stats

Local observability dashboard for AI usage statistics.

## Features

- **Session log parsing**: Reads JSONL session logs from `~/.omp/agent/sessions/`
- **SQLite aggregation**: Stats storage in `bun:sqlite`, with hourly rollups so any range queries in milliseconds
- **Live web dashboard**: Opens instantly, ingests sessions in the background (newest first) and streams progress and updates to the page
- **Incremental sync**: Only processes new/modified log entries; a watcher re-syncs transcripts as they are written

## Metrics Tracked

| Metric                  | Calculation                                                                |
| ----------------------- | -------------------------------------------------------------------------- |
| Tokens/s                | `output_tokens / (duration / 1000)`                                        |
| Cache Rate              | `cache_read / (input + cache_read) * 100`                                  |
| Cache Savings           | `(uncached prompt cost - actual prompt cost) / uncached prompt cost * 100` |
| Error Rate              | `count(stopReason=error) / total_calls * 100`                              |
| API-equivalent estimate | Sum of token usage priced with the matching public API rate card           |
| Avg Latency             | Mean of `duration`                                                         |
| TTFT                    | Mean of `ttft` (time to first token)                                       |

Subscription-backed models use matching public API prices when an exact public model exists; these values estimate API-equivalent usage rather than the user's bill. Subscription-only models without a public price are reported as N/A and excluded from dollar totals.

## Usage

### Via CLI

```bash
# Start dashboard server (default: http://localhost:3847)
omp stats

# Custom port
omp stats --port 8080

# Print summary to console
omp stats --summary

# Output as JSON (for scripting)
omp stats --json
```

The dashboard answers to its `--host` name, IP addresses, `localhost`, single-label names, and `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, `.home`, `.corp`, `.localdomain` and Tailscale `.ts.net` names. Any other host name (for example a reverse proxy's or tunnel's domain) is refused to block DNS rebinding unless listed in `OMP_STATS_ALLOWED_HOSTS`; a `*.` entry allows that domain's subdomains:

```bash
OMP_STATS_ALLOWED_HOSTS=stats.example.com,*.trycloudflare.com omp stats --host 0.0.0.0
```

### Programmatic

```typescript
import { getDashboardStats, syncAllSessions } from "@oh-my-pi/omp-stats";

// Sync session logs to database
const { processed, files } = await syncAllSessions();

// Get aggregated stats
const stats = await getDashboardStats();
console.log(stats.overall.totalCost);
console.log(stats.byModel[0].avgTokensPerSecond);
```

## API Endpoints

| Endpoint                    | Description                                                          |
| --------------------------- | -------------------------------------------------------------------- |
| `GET /api/stats`            | Overall stats with all breakdowns                                    |
| `GET /api/stats/models`     | Per-model statistics                                                 |
| `GET /api/stats/folders`    | Per-folder/project statistics                                        |
| `GET /api/stats/timeseries` | Hourly time series data                                              |
| `GET /api/events`           | Server-sent live status: sync progress, data version, rollup backlog |
| `GET /api/status`           | Current live status (same shape as the events)                       |
| `POST /api/sync`            | Start a background sync; progress arrives on `/api/events`           |
| `GET /api/open-design/session` | Loopback-only per-process Open Design write token (`{ token }`) |
| `/api/open-design/*`        | Loopback-only Open Design proxy; writes require exact Origin, `X-Omp-Stats-Action: 1`, and `X-Omp-OpenDesign-Token` |
| `GET /api/open-design/preview/<scope>/<path>` | Scoped, project-bound preview files; no bearer header, loopback peer still required |

## Open Design

The dashboard has an **Open Design** page (sidebar → Integrations, or <kbd>G</kbd> <kbd>D</kbd>) for a local [Open Design](https://github.com/nexu-io/open-design) workspace. Step between its tabs with <kbd>[</kbd> and <kbd>]</kbd>; the tab and the selected item live in the URL (for example `#/open-design?range=24h&od=projects%2Fprj_123`), so views are linkable. The app includes the current range and encodes `/` as `%2F` when it writes a link.

| Tab            | What it shows and does                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview       | Daemon reachability, URL, version and whether omp sends a token; setup steps when the daemon is unreachable; counts of projects, runs, design systems, skills, plugins and available agents (with the total); recent projects; critique conformance |
| Projects       | List, search, create; detail with a sandboxed file preview (HTML pages load their stylesheets, scripts and images; DOCX/PPTX/XLSX use the structured document view, while PDF, text, code and media stream raw), files, conversations, media tasks; export (HTML, PDF, PPTX, MP4, ZIP, image); deploy preflight, deploy to a chosen provider and target, and history; duplicate; critique; delete |
| Runs           | Run list with status filter; start a run (project, prompt, agent, model, skill, design system); live event stream; cancel                                                                                   |
| Design systems | Gallery with swatches, search, category and surface filters; showcase, preview and `DESIGN.md`; import from GitHub, a local folder or a shadcn registry; start a project from a system                    |
| Skills         | Search and filter skills; detail with triggers, example prompt, body and a sandboxed example                                                                                                                |
| Plugins        | Search installed plugins; install from a source with live progress; start a project with a plugin (Open Design creates the project, pins the plugin and runs the plugin's brief); uninstall                    |
| Templates      | Design templates, prompt templates and project templates                                                                                                                                                   |
| Brands         | Extract a brand from a website (the list refreshes itself while an extraction runs); brand status, provenance, colors and guide                                                                              |
| Live artifacts | A project's live artifacts with a sandboxed preview and refresh                                                                                                                                            |
| Media          | Project-scoped image, video and audio generation with an explicit per-submission charge confirmation, project-relative reference images, long-polled progress and a stop-watching action, Workspace Cloud and static catalogues, and the project's media tasks with placeholder and synthetic-media warnings |
| Agents         | Detected agent CLIs, their versions and models                                                                                                                                                              |
| Routines       | Routines with their schedule, last run and a run-now action                                                                                                                                                 |
| Import         | Claude Design `.zip` export or a local folder as a new project                                                                                                                                              |

### Enable

Run Open Design first. The **`omp stats`, `/stats`, and `/trace` dashboard hosts** resolve the daemon and token once at startup: operator-layer `openDesign.daemonUrl` and `openDesign.apiToken`, then `OD_DAEMON_URL` / `OD_API_TOKEN` from the launch environment only when no dotenv file of the **launch directory** defines them, then `http://127.0.0.1:7456` with no token. The check never follows a later session cwd. Set these in your launch shell, `~/.env`, or the agent directory `.env`; a checkout's `.env` is never trusted. Restart the dashboard after changing them.

The standalone `omp-stats` bin has no operator-settings layer: it resolves launch-environment `OD_DAEMON_URL` / `OD_API_TOKEN` explicitly with the same project-dotenv exclusion, then uses the loopback default. Programmatic embedders receive values through `StartServerOptions` (`openDesignDaemonUrl`, `openDesignToken`), and may set `openDesignPreviewTimeoutMs` (default 30 seconds). The page itself calls only the proxy. When the daemon is unreachable the Overview tab shows these steps and every other tab shows the connection error.

### Security

- Open Design API calls go through `/api/open-design/*` on the stats server, which forwards a fixed list of routes to the daemon; the token stays in the server process. Template thumbnail images supplied by the daemon may load directly from their reported HTTPS URL.
- Every write (including create, delete, duplicate, export, deploy, run, cancel, import, install, apply, uninstall, extract, refresh, media generation and waits, critique, run-now, clip, and preview-link minting) carries the `X-Omp-Stats-Action` header and the **single token minted per server process** from `GET /api/open-design/session`, so a cross-site page cannot trigger it.
- The server answers Open Design routes only over loopback (`localhost`, `127.0.0.1`, `[::1]`) and refuses proxied requests. The Host must be a loopback literal whose **effective port equals the dashboard's actual bound port exactly**. A Host without an explicit port implies 80 for `http` and 443 for `https`, so it passes only when the dashboard actually runs on that port. A dashboard opened through a LAN address or reverse proxy shows a notice on the Open Design page instead of data. To use it from another machine, forward the actual dashboard port over SSH with the **same local and remote port** (`ssh -L <port>:127.0.0.1:<port> <host>`) and open `http://localhost:<port>`; a different local forward port presents a Host-port mismatch and is refused. Use the port printed by `omp stats` (default `3847`, or a free port when that is occupied).
- Daemon HTML (file previews, showcases, examples, live artifacts) renders only in `<iframe sandbox="allow-scripts">` without `allow-same-origin`. Daemon strings render as text; colors pass a CSS color-literal check before they reach a `style`.
- An HTML file preview loads through a preview link the dashboard mints per project and entry file: it serves only that project's files, expires after 30 minutes (the page keeps it while valid and mints a new one shortly before it expires), and minting it is a write. The core router defaults raw/scoped preview daemon fetches to **120 seconds** (`previewTimeoutMs` injectable); this dashboard adds an outer **30-second** cap by default (`StartServerOptions.openDesignPreviewTimeoutMs` overrides it).
- Which export formats succeed depends on the daemon: a headless daemon exports HTML and ZIP; PDF, PPTX and image need Open Design's desktop runtime, and MP4 needs a rendered video file (the project has to contain one; the selected file does not have to be it). The page disables a format the selected file cannot produce, explains why, and shows the daemon's reason when an enabled format fails.
- A write whose token the dashboard no longer knows (the server restarted while the page stayed open) is retried once with a fresh token. Only the dashboard's own stale-token refusal is retried, so a change the daemon refused is never sent twice.

## Data Storage

- **Session logs**: `~/.omp/agent/sessions/` (JSONL files)
- **Stats database**: `~/.omp/stats.db` (SQLite)

Synchronization fetches file metadata and saved cursors in bounded batches and overlaps transcript reads, including on macOS without worker threads. Statistics and cursors commit atomically; unchanged files are skipped, and interrupted batches are retried without double-counting usage.

Full reconciliation replays scan every transcript. Unchanged transcripts retain their indexed rows while missing or stale records and unfinished links are repaired; modified transcripts are rebuilt. A temporarily unreadable transcript is retried on the next sync even if its size and modification time stay unchanged. Parsing discards message bodies after extracting statistics rather than retaining entire decoded transcripts.

Range queries read `message_rollup` / `tool_rollup` / `session_rollup`, maintained from the raw tables: triggers mark touched hours and transcripts dirty (from any omp process), and the dashboard re-rolls them newest-first in short transactions. Reads stay exact by aggregating the few dirty hours raw; during an initial build the header shows the indexing backlog.

## Dashboard

Pages: Overview, Models, Providers, Costs, Requests, Errors, Traces, Tools, Frustration, Projects, Gain, Spotlight, and Open Design (under Integrations). `1`–`8` pick the time range; `g` then a letter jumps to a page. Every page revalidates when the live data version moves, so there is no refresh button.

## License

MIT
