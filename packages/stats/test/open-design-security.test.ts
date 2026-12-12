import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Server } from "bun";
import { type StatsServerHandle, startServer } from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-open-design-security-");

/** Header the dashboard's own page echoes on every Open Design write. */
const TOKEN_HEADER = "X-Omp-OpenDesign-Token";
/** Header the stats dashboard requires on its spending/mutating POSTs. */
const ACTION_HEADER = "X-Omp-Stats-Action";

let server: StatsServerHandle | undefined;
/** Stand-in daemon: every proxy call ends here, so no test reaches a real Open Design process. */
let daemon: Server<undefined> | undefined;
let base = "";
let origin = "";

beforeAll(async () => {
	daemon = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: req =>
			req.headers.get("authorization") === "Bearer security-daemon-token"
				? new Response("upstream stub", { status: 200 })
				: new Response("missing daemon token", { status: 401 }),
	});
	server = await startServer(0, undefined, {
		openDesignDaemonUrl: `http://127.0.0.1:${daemon.port}`,
		openDesignToken: "security-daemon-token",
	});
	base = `http://127.0.0.1:${server.port}`;
	origin = base;
});

afterAll(() => {
	server?.stop();
	server = undefined;
	daemon?.stop(true);
	daemon = undefined;
});

function port(): number {
	if (!server) throw new Error("server not started");
	return server.port;
}

/** A fresh session token, as the dashboard page obtains it. */
async function sessionToken(): Promise<string> {
	const response = await fetch(`${base}/api/open-design/session`);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { token: string };
	expect(typeof body.token).toBe("string");
	return body.token;
}

/** Mint a preview scope through the write-authorized route; returns the 43-char scope. */
async function mintScope(token: string): Promise<string> {
	const response = await fetch(`${base}/api/open-design/projects/p1/preview-scope`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin,
			[ACTION_HEADER]: "1",
			[TOKEN_HEADER]: token,
		},
		body: JSON.stringify({ entry: "index.html" }),
	});
	expect(response.status).toBe(200);
	const body = (await response.json()) as { scope: string };
	return body.scope;
}

function previewPath(scope: string): string {
	return `/api/open-design/preview/${scope}/index.html`;
}

describe("Open Design session token", () => {
	it("hands the write token to a loopback page and refuses proxied or rebinding hosts", async () => {
		const plain = await fetch(`${base}/api/open-design/session`);
		expect(plain.status).toBe(200);
		expect(plain.headers.get("cache-control")).toBe("no-store");
		const body = (await plain.json()) as { token: string };
		expect(typeof body.token).toBe("string");
		expect(body.token.length).toBeGreaterThanOrEqual(32);

		// A rebinding page and a Tailscale-served dashboard both present a non-loopback Host.
		for (const host of [`box.tail1234.ts.net:${port()}`, `evil.local:${port()}`]) {
			const response = await fetch(`${base}/api/open-design/session`, { headers: { Host: host } });
			await response.body?.cancel();
			expect(response.status).toBe(403);
		}
		// A reverse proxy reaching the dashboard over loopback still identifies itself with these.
		for (const headers of [{ "X-Forwarded-For": "1.2.3.4" }, { Forwarded: "for=1.2.3.4" }]) {
			const response = await fetch(`${base}/api/open-design/session`, { headers });
			await response.body?.cancel();
			expect(response.status).toBe(403);
		}
	});

	it("denies a write that forges origin and action header but omits the session token", async () => {
		const token = await sessionToken();
		const write = (headers: Record<string, string>) =>
			fetch(`${base}/api/open-design/projects`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ name: "Security test" }),
			});

		const forged = await write({ origin, [ACTION_HEADER]: "1" });
		await forged.body?.cancel();
		expect(forged.status).toBe(403);
		expect(forged.headers.get("X-Omp-OpenDesign-Token-Stale")).toBe("1");

		const wrongToken = await write({ origin, [ACTION_HEADER]: "1", [TOKEN_HEADER]: "x".repeat(43) });
		await wrongToken.body?.cancel();
		expect(wrongToken.status).toBe(403);
		expect(wrongToken.headers.get("X-Omp-OpenDesign-Token-Stale")).toBe("1");

		// The marker status proves the configured daemon, not the default loopback daemon, received the write.
		const admitted = await write({ origin, [ACTION_HEADER]: "1", [TOKEN_HEADER]: token });
		expect(admitted.status).toBe(200);
		expect(await admitted.text()).toBe("upstream stub");
	});

	it("requires the session token to mint a preview scope", async () => {
		const token = await sessionToken();
		const mint = (headers: Record<string, string>) =>
			fetch(`${base}/api/open-design/projects/p1/preview-scope`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ entry: "index.html" }),
			});

		const denied = await mint({ origin, [ACTION_HEADER]: "1" });
		await denied.body?.cancel();
		expect(denied.status).toBe(403);
		expect(denied.headers.get("X-Omp-OpenDesign-Token-Stale")).toBe("1");

		const admitted = await mint({ origin, [ACTION_HEADER]: "1", [TOKEN_HEADER]: token });
		expect(admitted.status).toBe(200);
		const body = (await admitted.json()) as { scope: string; url: string; expiresAt: number };
		expect(body.scope).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(body.url).toBe(`/api/open-design/preview/${body.scope}/index.html`);
		expect(body.expiresAt).toBeGreaterThan(Date.now());
	});
});

describe("Open Design preview scope access", () => {
	it("serves a scope-addressed preview without a token or Origin, but not through a proxy", async () => {
		const scope = await mintScope(await sessionToken());
		const path = previewPath(scope);

		// A sandboxed iframe sends nothing but the scope itself.
		const admitted = await fetch(`${base}${path}`);
		expect(admitted.status).toBe(200); // the configured stub daemon received the scoped raw-file request
		expect(await admitted.text()).toBe("upstream stub");

		for (const headers of [
			{ Host: `box.tail1234.ts.net:${port()}` },
			{ "X-Forwarded-For": "1.2.3.4" },
			{ Forwarded: "for=1.2.3.4" },
		]) {
			const response = await fetch(`${base}${path}`, { headers });
			await response.body?.cancel();
			expect(response.status).toBe(403);
		}
	});

	it("keeps refusing a normal Open Design read with a foreign Origin or cross-site fetch metadata", async () => {
		for (const headers of [
			{ origin: "http://evil.example" },
			{ origin: "null" },
			{ "Sec-Fetch-Site": "cross-site" },
		]) {
			const response = await fetch(`${base}/api/open-design/projects`, { headers });
			await response.body?.cancel();
			expect(response.status).toBe(403);
		}
	});
});
