# Changelog

## [Unreleased]

### Added

- New `@oh-my-pi/open-design` package: shared daemon contract, server-side proxy router and browser client for the local Open Design daemon.
- Generate image, video and audio project assets through the daemon with explicit confirmation of possible provider charges. Wait for task progress, file metadata or a classified failure without resubmitting.
- `OpenDesignClient` calls the daemon URL and token its host resolves from operator-trusted sources (`openDesign.daemonUrl` / `openDesign.apiToken`, then a launch-shell `OD_DAEMON_URL` / `OD_API_TOKEN`), defaulting to `http://127.0.0.1:7456` with no token; it reads no environment variable itself, and categorizes failures as unreachable, timeout, request rejection, or invalid response without echoing credentials.
- `createOpenDesignRouter` mounts the daemon behind one proxy prefix: allowlisted routes only, writes gated by a host `authorizeWrite` hook, streaming passthrough for previews, exports and event streams, sandbox CSP and `nosniff` on executable markup, and a browser client (`/browser`) with typed calls and an SSE helper.
- Multi-file previews: `POST /projects/:id/preview-scope` mints a short-lived, project-bound scope (32 random bytes, 30 minutes, in-memory LRU at 256) and `GET /preview/:scope/<path>` serves that project's files read-only without a header, so a sandboxed iframe can load its entry page and sibling assets. Browser code mints with `createPreviewScope(projectId, entry?)`.
