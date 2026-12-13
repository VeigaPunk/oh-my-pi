# Changelog

## [Unreleased]

### Added

- New `@oh-my-pi/open-design` package: shared daemon contract, server-side proxy router and browser client for the local Open Design daemon.
- Generate image, video and audio project assets through the daemon with explicit confirmation of possible provider charges. Wait for task progress, file metadata or a classified failure without resubmitting.
- `OpenDesignClient` calls the daemon URL and token its host resolves from operator-trusted sources (`openDesign.daemonUrl` / `openDesign.apiToken`, then a non-project-dotenv `OD_DAEMON_URL` / `OD_API_TOKEN`), defaulting to `http://127.0.0.1:7456` with no token; it reads no environment variable itself, and categorizes failures as unreachable, timeout, request rejection, or invalid response without echoing credentials.
- `createOpenDesignRouter` mounts the daemon behind one proxy prefix: allowlisted routes plus the two preview-capability routes, writes (`POST`/`DELETE`, and the state-changing `GET /projects/:id?ensureDir=1`) gated by a host `authorizeWrite` hook, streaming passthrough for previews, exports and event streams, a shared preview CSP (`sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'`) on preview/scope/export responses and `X-Content-Type-Options: nosniff` on proxied responses, and a browser client (`/browser`) with typed calls and an SSE helper.
- `promptTemplate` fetches one prompt template's body (`GET /prompt-templates/:surface/:id`); the list route omits it.
- Shared export policy (`EXPORT_BYTE_LIMITS`, `exportByteLimit`) and bounded stream readers (`readBoundedBody`, `sinkBoundedBody`) for every export/preview consumer, plus `isStreamAction`/`requiresProjectId` action classifiers.
- Multi-file previews: `POST /projects/:id/preview-scope` mints a short-lived, project-bound scope (32 random bytes, 30 minutes, in-memory LRU at 256) and `GET /preview/:scope/<path>` serves that project's files read-only without a header, so a sandboxed iframe can load its entry page and sibling assets. Browser code mints with `createOpenDesignBrowserClient(...).createPreviewScope(projectId, entry?)`.
- Bounded transport: 30-second body-idle reads, 120-second raw/scoped preview deadlines (both injectable), 16 MiB request JSON, 100 MiB ZIP uploads, 64 MiB decoded success JSON, 64 KiB daemon error bodies, and JSON content-type enforcement that rejects `text/plain` and form bodies. Slow non-idempotent writes get 600 seconds and expose `outcomeUnknown` instead of being replayed. `filePreview` streams raw PDF/Markdown/text/code/media and uses structured preview only for DOCX/PPTX/XLSX.
- `PAYMENT_REQUIRED` error code for HTTP 402 and the daemon's `PROVIDER_PAYMENT_REQUIRED`, plus exported `PROVIDER_PAYMENT_REQUIRED` and `PAYMENT_REQUIRED_HINT` so surfaces can explain a run that failed for provider billing.
- Failed media tasks carry the daemon's `billingReason` (cut to 120 characters) and `rechargeUrl`; the link is kept only as an absolute `https:` URL (`http:` on loopback), without credentials and at most 2048 characters, and dropped otherwise.

### Fixed

- HTTP 402 from the daemon or the proxy is no longer reported as `BAD_REQUEST` by the server client or `DAEMON_ERROR` by the browser client; both report `PAYMENT_REQUIRED`.
- A failed read now retries after a pause that keeps a one-shot command alive, so `omp open-design status` reports an unreachable daemon instead of exiting with no answer.
- Media task lists validate every row (task id, status, timestamps, elapsed, progress and its count) and report a typed `INVALID_RESPONSE` instead of leaking a raw `TypeError` from a malformed progress entry.
- `mp4` exports pick the file referenced by an artifact, then an artifact-role file, then a video artifact, newest first, instead of the alphabetically first `.mp4`; an ambiguous project is refused with `BAD_REQUEST` asking for `fileName`, and a malformed export manifest is a typed `INVALID_RESPONSE`.
- Plugin installs time out after an idle event stream, and daemon/SSE error text is path-redacted, control-character-free and capped at 300 characters; the non-2xx body is read up to 64 KiB and always consumed.
- `previewUrl` returns only `{ url, file }`: the daemon's discarded preview-scope metadata (`csp`, `iframeSandbox`, `opaqueOrigin`, `expiresAt`) is no longer passed through.
- Live-artifact actions require `query.projectId` and are refused locally without it. Skill ids accept the author-chosen name alphabet (spaces, Unicode, `:`, up to 512 characters) while project, media and run ids keep the strict grammar.
- Successful JSON bodies are bounded by `bodyTextLimit` (64 MiB default, injectable) in the server client and by the browser client's success/error caps; the reader is cancelled as soon as the cap is crossed instead of buffering an unbounded response.
- `GET /projects/:id?ensureDir=1` materializes a directory on the daemon, so the proxy now runs the host write gate for it like a `POST`.
- Preview, scope-file and export responses carry `connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'` in addition to the sandbox, matching the daemon's own preview policy.
