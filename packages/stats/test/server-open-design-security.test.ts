import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import type { Server } from "bun";
import { logger } from "@oh-my-pi/pi-utils";
import type { StatsJudgeProvider } from "../src/frustration";
import {
	OPEN_DESIGN_TOKEN_HEADER,
	OPEN_DESIGN_TOKEN_STALE_HEADER,
	STATS_ACTION_HEADER,
	type StatsServerHandle,
	isLoopbackAddress,
	isLoopbackHostname,
	startServer,
} from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-open-design-security-");

const DAEMON_TOKEN = "daemon-bearer-token";

interface DaemonRequest {
	method: string;
	path: string;
	authorization: string | null;
}

let daemon: Server<undefined> | undefined;
let requests: DaemonRequest[] = [];
let hangPreview = false;

beforeAll(() => {
	daemon = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async req => {
			const url = new URL(req.url);
			const record: DaemonRequest = {
				method: req.method,
				path: url.pathname,
				authorization: req.headers.get("authorization"),
			};
			requests.push(record);
			if (
				hangPreview &&
				(url.pathname.endsWith("/raw/index.html") || url.pathname.endsWith("/files/index.html/preview"))
			) {
				return new Promise(() => {});
			}
			if (url.pathname === "/api/projects" && req.method === "POST") {
				const body = (await req.json()) as { name?: string };
				if (body.name === "Daemon refusal") {
					return Response.json({ error: { code: "FORBIDDEN", message: "daemon denied" } }, { status: 403 });
				}
			}
			if (url.pathname === "/api/health") {
				return Response.json({ version: "0.27.4" });
			}
			if (url.pathname.endsWith("/wait")) {
				return Response.json({
					taskId: "task-1",
					status: "done",
					startedAt: 1,
					endedAt: 2,
					progress: [],
					nextSince: 0,
				});
			}
			if (url.pathname.endsWith("/media/generate")) {
				return Response.json({ taskId: "task-1", status: "running", startedAt: 1 });
			}
			if (url.pathname.endsWith("/raw/index.html")) {
				return new Response("<p>scoped</p>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			if (url.pathname.endsWith("/files/index.html/preview")) {
				return new Response("<p>file preview</p>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			return Response.json({ error: { code: "NOT_FOUND", message: "upstream stub" } }, { status: 404 });
		},
	});
});

afterAll(() => {
	daemon?.stop(true);
	daemon = undefined;
});

function daemonUrl(): string {
	if (!daemon) throw new Error("daemon not started");
	return `http://127.0.0.1:${daemon.port}`;
}

function resetRequests(): void {
	requests = [];
}

/** A port nothing holds right now. The dashboard must bind it explicitly for the reuse path to apply. */
async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
	const port = probe.port;
	await probe.stop(true);
	if (port === undefined) throw new Error("probe server did not report a port");
	return port;
}

/** Mint a preview scope through the write-authorized route; returns the 43-char scope. */
async function mintScope(base: string, token: string): Promise<string> {
	const response = await fetch(`${base}/api/open-design/projects/p1/preview-scope`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: base,
			[STATS_ACTION_HEADER]: "1",
			[OPEN_DESIGN_TOKEN_HEADER]: token,
		},
		body: JSON.stringify({ entry: "index.html" }),
	});
	expect(response.status).toBe(200);
	const body = (await response.json()) as { scope: string };
	return body.scope;
}

/** A fresh session token, as the dashboard page obtains it. */
async function sessionToken(base: string): Promise<string> {
	const response = await fetch(`${base}/api/open-design/session`);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { token: string };
	return body.token;
}

describe("Open Design peer and Host guards", () => {
	it("classifies loopback peers and exact loopback hosts", () => {
		expect(isLoopbackAddress("127.0.0.1")).toBe(true);
		expect(isLoopbackAddress("127.0.1.2")).toBe(true);
		expect(isLoopbackAddress("::1")).toBe(true);
		expect(isLoopbackAddress("[::1]")).toBe(true);
		expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isLoopbackAddress("10.0.0.5")).toBe(false);
		expect(isLoopbackAddress("::ffff:10.0.0.5")).toBe(false);
		expect(isLoopbackAddress("127.999.0.1")).toBe(false);

		expect(isLoopbackHostname(new URL("http://127.0.0.1:3847/"), 3847)).toBe(true);
		expect(isLoopbackHostname(new URL("http://LOCALHOST:3847/"), 3847)).toBe(true);
		expect(isLoopbackHostname(new URL("http://[::1]:3847/"), 3847)).toBe(true);
		// An omitted port means the scheme default, not "any port".
		expect(isLoopbackHostname(new URL("http://localhost/"), 3847)).toBe(false);
		expect(isLoopbackHostname(new URL("http://localhost:80/"), 80)).toBe(true);
		expect(isLoopbackHostname(new URL("http://localhost:3848/"), 3847)).toBe(false);
	});

	it("answers every loopback Host form and refuses another port or proxy headers", async () => {
		resetRequests();
		const server = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		try {
			const base = `http://127.0.0.1:${server.port}`;
			for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`]) {
				const response = await fetch(`${base}/api/open-design/session`, { headers: { Host: host } });
				await response.body?.cancel();
				expect(response.status).toBe(200);
			}
			for (const headers of [
				{ Host: `localhost:${server.port + 1}` },
				{ Host: "localhost" },
				{ "X-Real-IP": "10.0.0.5" },
				{ "Tailscale-User-Login": "someone" },
				{ "CF-Connecting-IP": "203.0.113.7" },
				{ "True-Client-IP": "203.0.113.7" },
				{ "X-Client-IP": "203.0.113.7" },
				{ "X-Original-Forwarded-For": "203.0.113.7" },
			]) {
				const response = await fetch(`${base}/api/open-design/session`, { headers });
				await response.body?.cancel();
				expect(response.status).toBe(403);
			}
		} finally {
			server.stop();
		}
		expect(requests).toEqual([]);
	});
});

describe("Open Design writes and stale tokens", () => {
	it("stamps identity and hardening headers on session responses", async () => {
		const server = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const plain = await fetch(`${base}/api/open-design/session`);
			expect(plain.status).toBe(200);
			expect(plain.headers.get("cache-control")).toBe("no-store");
			expect(plain.headers.get("x-content-type-options")).toBe("nosniff");
			expect(plain.headers.get("x-omp-stats-dashboard")).toBe("3");
			await plain.body?.cancel();
			const token = await sessionToken(base);
			expect(token.length).toBeGreaterThanOrEqual(32);

			const forbidden = await fetch(`${base}/api/open-design/session`, { method: "POST" });
			expect(forbidden.status).toBe(405);
			expect(forbidden.headers.get("allow")).toBe("GET");
			expect(forbidden.headers.get("x-omp-stats-dashboard")).toBe("3");
			expect(forbidden.headers.get("x-content-type-options")).toBe("nosniff");
			await forbidden.body?.cancel();
		} finally {
			server.stop();
		}
	});

	it("refuses cross-site fetches and opaque origins without leaking the session token", async () => {
		const server = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		try {
			const base = `http://127.0.0.1:${server.port}`;
			for (const headers of [{ "Sec-Fetch-Site": "cross-site" }, { origin: "null" }]) {
				const response = await fetch(`${base}/api/open-design/session`, { headers });
				await response.body?.cancel();
				expect(response.status).toBe(403);
				const read = await fetch(`${base}/api/open-design/projects`, { headers });
				await read.body?.cancel();
				expect(read.status).toBe(403);
			}
			// Same-host reads need no Origin; a foreign one is refused.
			const admitted = await fetch(`${base}/api/open-design/projects`);
			await admitted.body?.cancel();
			expect(admitted.status).toBe(404);
		} finally {
			server.stop();
		}
	});

	it("forwards authorized writes with the configured bearer and marks only token refusals stale", async () => {
		resetRequests();
		const server = await startServer(0, undefined, {
			openDesignDaemonUrl: daemonUrl(),
			openDesignToken: DAEMON_TOKEN,
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const write = (tokenHeader?: string, name = "Security test") =>
				fetch(`${base}/api/open-design/projects`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: base,
						[STATS_ACTION_HEADER]: "1",
						...(tokenHeader === undefined ? {} : { [OPEN_DESIGN_TOKEN_HEADER]: tokenHeader }),
					},
					body: JSON.stringify({ name }),
				});

			const missing = await write();
			expect(missing.status).toBe(403);
			expect(missing.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");
			await missing.body?.cancel();

			const stale = await write("x".repeat(43));
			expect(stale.status).toBe(403);
			expect(stale.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");
			await stale.body?.cancel();

			const foreign = await fetch(`${base}/api/open-design/projects`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "http://evil.example",
					[STATS_ACTION_HEADER]: "1",
					[OPEN_DESIGN_TOKEN_HEADER]: token,
				},
				body: JSON.stringify({ name: "Security test" }),
			});
			expect(foreign.status).toBe(403);
			expect(foreign.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBeNull();
			await foreign.body?.cancel();

			for (const headers of [
				{ origin: base, [OPEN_DESIGN_TOKEN_HEADER]: token },
				{ [STATS_ACTION_HEADER]: "1", [OPEN_DESIGN_TOKEN_HEADER]: token },
			]) {
				const refused = await fetch(`${base}/api/open-design/projects`, {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({ name: "Security test" }),
				});
				expect(refused.status).toBe(403);
				expect(refused.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBeNull();
				await refused.body?.cancel();
			}

			const admitted = await write(token);
			expect(admitted.status).toBe(404);
			await admitted.body?.cancel();

			const daemonRefusal = await write(token, "Daemon refusal");
			expect(daemonRefusal.status).toBe(403);
			expect(daemonRefusal.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBeNull();
			await daemonRefusal.body?.cancel();
		} finally {
			server.stop();
		}
		expect(requests).toEqual([
			{ method: "POST", path: "/api/projects", authorization: `Bearer ${DAEMON_TOKEN}` },
			{ method: "POST", path: "/api/projects", authorization: `Bearer ${DAEMON_TOKEN}` },
		]);
	});

	it("gates an ensureDir project read as a write", async () => {
		resetRequests();
		const server = await startServer(0, undefined, {
			openDesignDaemonUrl: daemonUrl(),
			openDesignToken: DAEMON_TOKEN,
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const read = (query: string, headers: Record<string, string> = {}) =>
				fetch(`${base}/api/open-design/projects/p1${query}`, { headers });

			// `?ensureDir` materializes a directory on the daemon, so the read is a write:
			// without the dashboard's action header and token it must never leave the proxy.
			const bare = await read("?ensureDir=1");
			expect(bare.status).toBe(403);
			expect(bare.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBeNull();
			await bare.body?.cancel();

			const untokened = await read("?ensureDir=1", { origin: base, [STATS_ACTION_HEADER]: "1" });
			expect(untokened.status).toBe(403);
			expect(untokened.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");
			await untokened.body?.cancel();

			// Presence, not truthiness: the core router treats every `ensureDir` value as a write.
			const zero = await read("?ensureDir=0", {
				origin: base,
				[STATS_ACTION_HEADER]: "1",
				[OPEN_DESIGN_TOKEN_HEADER]: token,
			});
			expect(zero.status).toBe(404);
			await zero.body?.cancel();

			const admitted = await read("?ensureDir=1", {
				origin: base,
				[STATS_ACTION_HEADER]: "1",
				[OPEN_DESIGN_TOKEN_HEADER]: token,
			});
			expect(admitted.status).toBe(404);
			await admitted.body?.cancel();

			// A plain project read stays a read: the page may load it without a write token.
			const plain = await read("");
			expect(plain.status).toBe(404);
			await plain.body?.cancel();
		} finally {
			server.stop();
		}
		// Only the three authorized reads reached the daemon; the refused ones did not.
		expect(requests).toEqual([
			{ method: "GET", path: "/api/projects/p1", authorization: `Bearer ${DAEMON_TOKEN}` },
			{ method: "GET", path: "/api/projects/p1", authorization: `Bearer ${DAEMON_TOKEN}` },
			{ method: "GET", path: "/api/projects/p1", authorization: `Bearer ${DAEMON_TOKEN}` },
		]);
	});

	/**
	 * `/stats` and `/trace` start the dashboard from one process, so the second start finds the first handle by
	 * `host:port`. If the operator changed `openDesign.daemonUrl` in between, returning that handle keeps the old
	 * daemon — the dashboard must be replaced instead.
	 */
	it("replaces a dashboard whose Open Design connection changed between starts", async () => {
		const port = await freePort();
		const first = await startServer(port, "127.0.0.1", { openDesignDaemonUrl: daemonUrl() });
		expect(first.port).toBe(port);
		try {
			const replaced = await startServer(port, "127.0.0.1", { openDesignDaemonUrl: "http://127.0.0.1:1" });
			try {
				expect(replaced).not.toBe(first);
				const status = (await (await fetch(`http://127.0.0.1:${replaced.port}/api/open-design/status`)).json()) as {
					reachable?: boolean;
				};
				expect(status.reachable).toBe(false);
			} finally {
				replaced.stop();
			}
		} finally {
			first.stop();
		}
	});

	/**
	 * `launchStatsDashboard` refreshes the judge on a second launch with `{judge}` alone. Those omitted
	 * connection fields must mean "unchanged": the live dashboard keeps its daemon and token.
	 */
	it("keeps the live Open Design connection when a start only refreshes the judge", async () => {
		const port = await freePort();
		const first = await startServer(port, "127.0.0.1", {
			openDesignDaemonUrl: daemonUrl(),
			openDesignToken: DAEMON_TOKEN,
		});
		try {
			resetRequests();
			const judge: StatsJudgeProvider = () => Promise.reject(new Error("judge not exercised by this test"));
			const refreshed = await startServer(port, "127.0.0.1", { judge });
			expect(refreshed).toBe(first);

			const base = `http://127.0.0.1:${first.port}`;
			const statusResponse = await fetch(`${base}/api/open-design/status`);
			expect(statusResponse.status).toBe(200);
			const status = (await statusResponse.json()) as { reachable?: boolean };
			expect(status.reachable).toBe(true);

			const read = await fetch(`${base}/api/open-design/projects`);
			expect(read.status).toBe(404);
			await read.body?.cancel();
			expect(requests).toContainEqual({
				method: "GET",
				path: "/api/projects",
				authorization: `Bearer ${DAEMON_TOKEN}`,
			});
		} finally {
			first.stop();
		}
	});

	/** A handle stopped after its port was rebound must not evict the dashboard that replaced it. */
	it("a stopped handle leaves the dashboard that replaced it serving", async () => {
		const port = await freePort();
		const first = await startServer(port, "127.0.0.1", { openDesignDaemonUrl: "http://127.0.0.1:1" });
		try {
			const second = await startServer(port, "127.0.0.1", {
				openDesignDaemonUrl: daemonUrl(),
				openDesignToken: DAEMON_TOKEN,
			});
			try {
				expect(second).not.toBe(first);
				first.stop();

				const third = await startServer(port, "127.0.0.1", {
					openDesignDaemonUrl: daemonUrl(),
					openDesignToken: DAEMON_TOKEN,
				});
				try {
					expect(third).toBe(second);
					expect(third.reused).toBe(false);
					const statusResponse = await fetch(`http://127.0.0.1:${third.port}/api/open-design/status`);
					expect(statusResponse.status).toBe(200);
					const status = (await statusResponse.json()) as { reachable?: boolean };
					expect(status.reachable).toBe(true);
				} finally {
					third.stop();
				}
			} finally {
				second.stop();
			}
		} finally {
			first.stop();
		}
	});

	it("keeps a token issued by a previous dashboard process stale", async () => {
		const first = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		const oldToken = await sessionToken(`http://127.0.0.1:${first.port}`);
		first.stop();

		const second = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		try {
			const base = `http://127.0.0.1:${second.port}`;
			const response = await fetch(`${base}/api/open-design/projects`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: base,
					[STATS_ACTION_HEADER]: "1",
					[OPEN_DESIGN_TOKEN_HEADER]: oldToken,
				},
				body: JSON.stringify({ name: "Restarted" }),
			});
			expect(response.status).toBe(403);
			expect(response.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");
			await response.body?.cancel();
		} finally {
			second.stop();
		}
	});
});

describe("Open Design scoped previews", () => {
	it("serves project-bound files to headerless sandbox frames and refuses bad entries", async () => {
		resetRequests();
		const server = await startServer(0, undefined, { openDesignDaemonUrl: daemonUrl() });
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const scope = await mintScope(base, token);

			const admitted = await fetch(`${base}/api/open-design/preview/${scope}/index.html`);
			expect(admitted.status).toBe(200);
			expect(await admitted.text()).toBe("<p>scoped</p>");
			expect(admitted.headers.get("content-security-policy")).toBe(
				"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
			);
			expect(admitted.headers.get("referrer-policy")).toBe("no-referrer");
			expect(admitted.headers.get("cache-control")).toBe("no-store");

			// Opaque-origin subresources and no-cors fetches still reach the scope.
			const opaque = await fetch(`${base}/api/open-design/preview/${scope}/index.html`, {
				headers: { origin: "null" },
			});
			expect(opaque.status).toBe(200);
			await opaque.body?.cancel();

			const crossSite = await fetch(`${base}/api/open-design/preview/${scope}/index.html`, {
				headers: { "Sec-Fetch-Site": "cross-site" },
			});
			expect(crossSite.status).toBe(200);
			await crossSite.body?.cancel();

			for (const entry of ["../../secret", "/etc/passwd"]) {
				const mint = await fetch(`${base}/api/open-design/projects/p1/preview-scope`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: base,
						[STATS_ACTION_HEADER]: "1",
						[OPEN_DESIGN_TOKEN_HEADER]: token,
					},
					body: JSON.stringify({ entry }),
				});
				expect(mint.status).toBe(400);
				await mint.body?.cancel();
			}
		} finally {
			server.stop();
		}
		expect(requests.map(request => request.path)).toEqual([
			"/api/projects/p1/raw/index.html",
			"/api/projects/p1/raw/index.html",
			"/api/projects/p1/raw/index.html",
		]);
	});

	it("bounds a hung scoped preview and file preview instead of waiting forever", async () => {
		hangPreview = true;
		resetRequests();
		const server = await startServer(0, undefined, {
			openDesignDaemonUrl: daemonUrl(),
			openDesignPreviewTimeoutMs: 80,
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const scope = await mintScope(base, token);
			const startedAt = Date.now();
			const response = await fetch(`${base}/api/open-design/preview/${scope}/index.html`);
			expect(response.status).toBe(408);
			expect(Date.now() - startedAt).toBeLessThan(5_000);
			await response.body?.cancel();

			const filePreview = await fetch(`${base}/api/open-design/projects/p1/files/index.html/preview`);
			expect(filePreview.status).toBe(408);
			await filePreview.body?.cancel();
		} finally {
			server.stop();
			hangPreview = false;
		}
	});

	it("keeps the minted preview scope out of request logs", async () => {
		hangPreview = true;
		resetRequests();
		const debug = spyOn(logger, "debug").mockImplementation(() => {});
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		let server: StatsServerHandle | undefined;
		try {
			server = await startServer(0, undefined, {
				openDesignDaemonUrl: daemonUrl(),
				openDesignPreviewTimeoutMs: 80,
			});
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const scope = await mintScope(base, token);
			const response = await fetch(`${base}/api/open-design/preview/${scope}/index.html`);
			expect(response.status).toBe(408);
			await response.body?.cancel();

			// The timeout is logged by the router's onError hook, which must name the route shape only.
			const contexts = [...debug.mock.calls, ...warn.mock.calls]
				.map(call => call[1])
				.filter((context): context is Record<string, unknown> => typeof context === "object" && context !== null);
			const loggedPaths = contexts.flatMap(context => (typeof context.path === "string" ? [context.path] : []));
			expect(loggedPaths).toContain("/api/open-design/preview/:scope/*");
			for (const loggedPath of loggedPaths) expect(loggedPath).toBe("/api/open-design/preview/:scope/*");
			for (const context of contexts) expect(JSON.stringify(context)).not.toContain(scope);
		} finally {
			debug.mockRestore();
			warn.mockRestore();
			server?.stop();
			hangPreview = false;
		}
	});
});

describe("Open Design media proxy contract", () => {
	it("requires confirmation and the write token before daemon media calls", async () => {
		resetRequests();
		const server = await startServer(0, undefined, {
			openDesignDaemonUrl: daemonUrl(),
			openDesignToken: DAEMON_TOKEN,
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const token = await sessionToken(base);
			const body = JSON.stringify({
				confirm: true,
				surface: "image",
				model: "models/image-main",
				prompt: "a bridge",
				output: "out.png",
			});
			const unconfirmed = await fetch(`${base}/api/open-design/projects/p1/media/generate`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: base,
					[STATS_ACTION_HEADER]: "1",
					[OPEN_DESIGN_TOKEN_HEADER]: token,
				},
				body: JSON.stringify({ surface: "image", model: "models/image-main" }),
			});
			expect(unconfirmed.status).toBe(400);
			await unconfirmed.body?.cancel();

			const unauthorized = await fetch(`${base}/api/open-design/media/tasks/task-1/wait`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: base, [STATS_ACTION_HEADER]: "1" },
				body: JSON.stringify({ since: 0 }),
			});
			expect(unauthorized.status).toBe(403);
			expect(unauthorized.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");
			await unauthorized.body?.cancel();

			const generated = await fetch(`${base}/api/open-design/projects/p1/media/generate`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: base,
					[STATS_ACTION_HEADER]: "1",
					[OPEN_DESIGN_TOKEN_HEADER]: token,
				},
				body,
			});
			expect(generated.status).toBe(200);
			await generated.body?.cancel();

			const waited = await fetch(`${base}/api/open-design/media/tasks/task-1/wait`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: base,
					[STATS_ACTION_HEADER]: "1",
					[OPEN_DESIGN_TOKEN_HEADER]: token,
				},
				body: JSON.stringify({ since: 0 }),
			});
			expect(waited.status).toBe(200);
			await waited.body?.cancel();
		} finally {
			server.stop();
		}
		expect(requests.map(request => `${request.method} ${request.path}`)).toEqual([
			"POST /api/projects/p1/media/generate",
			"POST /api/media/tasks/task-1/wait",
		]);
		expect(requests[0]?.authorization).toBe(`Bearer ${DAEMON_TOKEN}`);
		expect(requests[1]?.authorization).toBe(`Basic ${Buffer.from(`open-design:${DAEMON_TOKEN}`).toString("base64")}`);
	});
});
