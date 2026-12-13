# Changelog

## [Unreleased]

### Fixed

- A failed read now retries after a pause that keeps a one-shot command alive, so `omp open-design status` reports an unreachable daemon instead of exiting with no answer.

### Added

- New `@oh-my-pi/open-design` package: shared daemon contract, server-side proxy router and browser client for the local Open Design daemon.
- Generate image, video and audio project assets through the daemon with explicit confirmation of possible provider charges. Wait for task progress, file metadata or a classified failure without resubmitting.
- `OpenDesignClient` calls the daemon URL and token its host resolves from operator-trusted sources (`openDesign.daemonUrl` / `openDesign.apiToken`, then a non-project-dotenv `OD_DAEMON_URL` / `OD_API_TOKEN`), defaulting to `http://127.0.0.1:7456` with no token; it reads no environment variable itself, and categorizes failures as unreachable, timeout, request rejection, or invalid response without echoing credentials.
- `createOpenDesignRouter` mounts the daemon behind one proxy prefix: allowlisted routes plus the two preview-capability routes, writes (`POST`/`DELETE`) gated by a host `authorizeWrite` hook, streaming passthrough for previews, exports and event streams, unconditional `Content-Security-Policy: sandbox allow-scripts` on preview/scope/export responses and `X-Content-Type-Options: nosniff` on proxied responses, and a browser client (`/browser`) with typed calls and an SSE helper.
- Multi-file previews: `POST /projects/:id/preview-scope` mints a short-lived, project-bound scope (32 random bytes, 30 minutes, in-memory LRU at 256) and `GET /preview/:scope/<path>` serves that project's files read-only without a header, so a sandboxed iframe can load its entry page and sibling assets. Browser code mints with `createOpenDesignBrowserClient(...).createPreviewScope(projectId, entry?)`.
- Bounded transport: 30-second body-idle reads, 120-second raw/scoped preview deadlines (both injectable), 16 MiB request JSON, 100 MiB ZIP uploads, 64 MiB decoded success JSON, 64 KiB daemon error bodies, and JSON content-type enforcement that rejects `text/plain` and form bodies. Slow non-idempotent writes get 600 seconds and expose `outcomeUnknown` instead of being replayed. `filePreview` streams raw PDF/Markdown/text/code/media and uses structured preview only for DOCX/PPTX/XLSX.
