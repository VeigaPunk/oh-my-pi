# Changelog

## [Unreleased]

### Added

- New `@oh-my-pi/open-design` package: shared daemon contract, server-side proxy router and browser client for the local Open Design daemon.
- `OpenDesignClient` discovers the daemon (`openDesign.daemonUrl`, then `OD_DAEMON_URL`, then `http://127.0.0.1:7456`), authenticates with `OD_API_TOKEN`, and categorizes failures as unreachable, timeout, request rejection, or invalid response without echoing credentials.
- `createOpenDesignRouter` mounts the daemon behind one proxy prefix: allowlisted routes only, writes gated by a host `authorizeWrite` hook, streaming passthrough for previews, exports and event streams, sandbox CSP and `nosniff` on executable markup, and a browser client (`/browser`) with typed calls and an SSE helper.
