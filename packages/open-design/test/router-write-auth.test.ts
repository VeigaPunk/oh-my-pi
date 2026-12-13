import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignClient } from "../src/client";
import { createOpenDesignRouter, type OpenDesignRouter, type OpenDesignRouterOptions } from "../src/router";

interface DaemonRequest {
	method: string;
	path: string;
	search: string;
	headers: Headers;
}

const servers: Array<{ stop(force?: boolean): void }> = [];

function startDaemon(handler: (request: DaemonRequest) => Response | Promise<Response>): {
	url: string;
	requests: DaemonRequest[];
} {
	const requests: DaemonRequest[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: raw => {
			const url = new URL(raw.url);
			const request: DaemonRequest = {
				method: raw.method,
				path: url.pathname,
				search: url.search,
				headers: raw.headers,
			};
			requests.push(request);
			return handler(request);
		},
	});
	servers.push(server);
	return { url: server.url.origin, requests };
}

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

function routerFor(daemonUrl: string, authorizeWrite?: OpenDesignRouterOptions["authorizeWrite"]): OpenDesignRouter {
	const client = new OpenDesignClient({ daemonUrl, token: "daemon-secret" });
	return createOpenDesignRouter(authorizeWrite === undefined ? { client } : { client, authorizeWrite });
}

function proxyRequest(path: string, init?: RequestInit): Request {
	return new Request(`http://surface.local${path}`, init);
}

async function mustRespond(promise: Promise<Response | null>): Promise<Response> {
	const response = await promise;
	if (response === null) throw new Error("expected a proxy response, got null");
	return response;
}

function createWrite(): RequestInit {
	return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Demo" }) };
}

const REFUSAL = { authorized: false as const, headers: { "X-Test-Refusal": "1" } };

describe("createOpenDesignRouter write refusal headers", () => {
	it("carries the host refusal headers on a denied project write", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => REFUSAL);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBe("1");
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe("FORBIDDEN");
		expect(daemon.requests).toHaveLength(0);
	});

	it("carries the same refusal headers on the preview-scope capability route", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => REFUSAL);

		const response = await mustRespond(
			router(proxyRequest("/api/open-design/projects/p1/preview-scope", { method: "POST" })),
		);
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBe("1");
		expect(daemon.requests).toHaveLength(0);
	});

	it("keeps a plain boolean refusal header-less", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => false);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBeNull();
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe("FORBIDDEN");
		expect(daemon.requests).toHaveLength(0);
	});

	it("forwards an authorized write to the daemon", async () => {
		const daemon = startDaemon(() => Response.json({ project: { id: "p1", name: "Demo" }, conversationId: "c1" }));
		const router = routerFor(daemon.url, () => true);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(200);
		expect(daemon.requests).toHaveLength(1);
		expect(daemon.requests[0]?.method).toBe("POST");
		expect(daemon.requests[0]?.path).toBe("/api/projects");
	});

	it("never stamps the refusal header on a daemon refusal", async () => {
		const daemon = startDaemon(
			() =>
				new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "daemon says no" } }), {
					status: 403,
					headers: { "content-type": "application/json" },
				}),
		);
		const router = routerFor(daemon.url, () => true);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBeNull();
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe("FORBIDDEN");
		expect(daemon.requests).toHaveLength(1);
	});

	it("skips a host header that Headers rejects instead of failing the refusal", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => ({
			authorized: false as const,
			headers: { "X-Test-Refusal": "1", "bad name": "1", "X-Bad-Value": "a\nb" },
		}));

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBe("1");
		expect(daemon.requests).toHaveLength(0);
	});

	it("treats a project GET that materializes a directory as a write", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => false);

		// Presence, not truthiness: any `ensureDir` value creates the directory on the daemon.
		for (const query of ["?ensureDir=1", "?ensureDir=0"]) {
			const response = await mustRespond(router(proxyRequest(`/api/open-design/projects/p1${query}`)));
			expect(response.status).toBe(403);
			const body = (await response.json()) as { error: { code: string } };
			expect(body.error.code).toBe("FORBIDDEN");
		}
		expect(daemon.requests).toHaveLength(0);
	});

	it("forwards an authorized ensureDir GET with its query intact", async () => {
		const daemon = startDaemon(() => Response.json({ project: { id: "p1", name: "Demo" } }));
		const router = routerFor(daemon.url, () => true);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects/p1?ensureDir=1")));
		expect(response.status).toBe(200);
		expect(daemon.requests).toHaveLength(1);
		expect(daemon.requests[0]?.method).toBe("GET");
		expect(daemon.requests[0]?.path).toBe("/api/projects/p1");
		expect(daemon.requests[0]?.search).toBe("?ensureDir=1");
	});

	it("leaves a plain project read exempt from the write gate", async () => {
		const daemon = startDaemon(() => Response.json({ project: { id: "p1", name: "Demo" } }));
		let gateCalls = 0;
		const router = routerFor(daemon.url, () => {
			gateCalls += 1;
			return false;
		});

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects/p1")));
		expect(response.status).toBe(200);
		expect(gateCalls).toBe(0);
		expect(daemon.requests).toHaveLength(1);
		expect(daemon.requests[0]?.search).toBe("");
	});

	it("gates DELETE before forwarding it", async () => {
		const daemon = startDaemon(() => Response.json({ ok: true }));
		const path = `${"/api/open-design"}/projects/p1`;
		const request = () => proxyRequest(path, { method: "DELETE" });

		const denied = await mustRespond(routerFor(daemon.url)(request()));
		expect(denied.status).toBe(403);
		expect(daemon.requests).toHaveLength(0);

		const allowed = await mustRespond(routerFor(daemon.url, () => true)(request()));
		expect(allowed.status).toBe(200);
		expect(daemon.requests).toHaveLength(1);
		expect(daemon.requests[0]?.method).toBe("DELETE");
		expect(daemon.requests[0]?.path).toBe("/api/projects/p1");
	});

	it("drops framing and credential headers from a host refusal", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, () => ({
			authorized: false as const,
			headers: {
				"X-Test-Refusal": "1",
				"Retry-After": "9",
				"Content-Length": "999",
				"Transfer-Encoding": "chunked",
				Connection: "close",
				"Set-Cookie": "sid=attacker",
				"Content-Type": "text/event-stream",
			},
		}));

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects", createWrite())));
		expect(response.status).toBe(403);
		expect(response.headers.get("x-test-refusal")).toBe("1");
		expect(response.headers.get("retry-after")).toBe("9");
		expect(response.headers.get("content-length")).not.toBe("999");
		expect(response.headers.get("transfer-encoding")).toBeNull();
		expect(response.headers.get("connection")).toBeNull();
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(daemon.requests).toHaveLength(0);
	});
});
