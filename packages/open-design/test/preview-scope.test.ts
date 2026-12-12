import { afterEach, describe, expect, it } from "bun:test";
import { createOpenDesignBrowserClient, OpenDesignBrowserError } from "../src/browser";
import { OpenDesignClient } from "../src/client";
import { OPEN_DESIGN_PREFIX } from "../src/contract";
import { PREVIEW_SCOPE_PATTERN, PreviewScopeStore } from "../src/preview-scope";
import { createOpenDesignRouter, type OpenDesignRouter } from "../src/router";

interface DaemonRequest {
	method: string;
	path: string;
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
			const request: DaemonRequest = { method: raw.method, path: url.pathname, headers: raw.headers };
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

function routerFor(
	daemonUrl: string,
	options: {
		authorizeWrite?: (request: Request) => boolean | Promise<boolean>;
		previewScopes?: PreviewScopeStore;
	} = {},
): OpenDesignRouter {
	// Tokenless: a page frame sends no credentials, so the daemon must see none.
	const client = new OpenDesignClient({ daemonUrl, token: "" });
	return createOpenDesignRouter({ client, ...options });
}

function proxyRequest(path: string, init?: RequestInit): Request {
	return new Request(`http://surface.local${path}`, init);
}

async function mustRespond(promise: Promise<Response | null>): Promise<Response> {
	const response = await promise;
	if (response === null) throw new Error("expected a proxy response, got null");
	return response;
}

interface MintedScope {
	scope: string;
	url: string;
	expiresAt: number;
}

async function mint(router: OpenDesignRouter, projectId = "p1", body?: unknown): Promise<MintedScope> {
	const init: RequestInit = { method: "POST" };
	if (body !== undefined) {
		init.headers = { "content-type": "application/json" };
		init.body = JSON.stringify(body);
	}
	const response = await mustRespond(
		router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/${encodeURIComponent(projectId)}/preview-scope`, init)),
	);
	expect(response.status).toBe(200);
	return (await response.json()) as MintedScope;
}

function previewPath(scope: string, path: string): string {
	return `${OPEN_DESIGN_PREFIX}/preview/${scope}/${path}`;
}

describe("preview scopes", () => {
	it("refuses to mint without host authorization and never contacts the daemon", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const request = () => proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1/preview-scope`, { method: "POST" });

		for (const router of [routerFor(daemon.url), routerFor(daemon.url, { authorizeWrite: () => false })]) {
			const response = await mustRespond(router(request()));
			expect(response.status).toBe(403);
			const body = (await response.json()) as { error: { code: string } };
			expect(body.error.code).toBe("FORBIDDEN");
		}
		expect(daemon.requests).toHaveLength(0);
	});

	it("mints a 43-character scope with an encoded entry and the injected clock's expiry", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const now = 1_700_000_000_000;
		const ttlMs = 90_000;
		const store = new PreviewScopeStore({ ttlMs, now: () => now });
		const router = routerFor(daemon.url, { authorizeWrite: () => true, previewScopes: store });

		const plain = await mint(router);
		expect(plain.scope).toHaveLength(43);
		expect(PREVIEW_SCOPE_PATTERN.test(plain.scope)).toBe(true);
		expect(plain.url).toBe(`${OPEN_DESIGN_PREFIX}/preview/${plain.scope}/index.html`);
		expect(plain.expiresAt).toBe(now + ttlMs);

		const nested = await mint(router, "p1", { entry: "assets/hero image.html" });
		expect(nested.url).toBe(`${OPEN_DESIGN_PREFIX}/preview/${nested.scope}/assets/hero%20image.html`);
		expect(nested.expiresAt).toBe(now + ttlMs);
		expect(store.size).toBe(2);
		expect(daemon.requests).toHaveLength(0);
	});

	it("serves the minted project's raw bytes with sandboxed, uncached headers", async () => {
		const bytes = new Uint8Array([0x00, 0x7f, 0xff, 0x10]);
		const daemon = startDaemon(request =>
			request.method === "GET" && request.path === "/api/projects/p1/raw/index.html"
				? new Response(bytes, { headers: { "content-type": "text/html; charset=utf-8" } })
				: new Response(`unexpected ${request.path}`, { status: 500 }),
		);
		const router = routerFor(daemon.url, { authorizeWrite: () => true });
		const { scope } = await mint(router);

		const response = await mustRespond(
			router(
				proxyRequest(previewPath(scope, "index.html"), {
					headers: { authorization: "Bearer browser-session", origin: "http://surface.local" },
				}),
			),
		);
		expect(response.status).toBe(200);
		expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...bytes]);
		expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(response.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");

		expect(daemon.requests).toHaveLength(1);
		const call = daemon.requests[0];
		expect(call?.path).toBe("/api/projects/p1/raw/index.html");
		expect(call?.headers.get("authorization")).toBeNull();
		expect(call?.headers.get("origin")).toBeNull();
	});

	it("serves sibling assets through the same scope, sandboxed regardless of type", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/projects/p1/raw/index.html") {
				return new Response("<h1>x</h1>", { headers: { "content-type": "text/html" } });
			}
			if (request.path === "/api/projects/p1/raw/styles.css") {
				return new Response("body{color:red}", { headers: { "content-type": "text/css; charset=utf-8" } });
			}
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url, { authorizeWrite: () => true });
		const { scope } = await mint(router);

		const html = await mustRespond(router(proxyRequest(previewPath(scope, "index.html"))));
		expect(html.headers.get("content-security-policy")).toBe("sandbox allow-scripts");

		const css = await mustRespond(router(proxyRequest(previewPath(scope, "styles.css"))));
		expect(css.status).toBe(200);
		expect(await css.text()).toBe("body{color:red}");
		expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
		// Unconditional: a scope URL may be opened top-level, so every file it serves carries the sandbox CSP.
		expect(css.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(daemon.requests.map(call => call.path)).toEqual([
			"/api/projects/p1/raw/index.html",
			"/api/projects/p1/raw/styles.css",
		]);
	});

	it("binds every file resolution to the scope's minted project", async () => {
		const daemon = startDaemon(request =>
			request.path === "/api/projects/alpha/raw/index.html"
				? new Response("<h1>alpha</h1>", { headers: { "content-type": "text/html" } })
				: new Response(`unexpected ${request.path}`, { status: 500 }),
		);
		const router = routerFor(daemon.url, { authorizeWrite: () => true });
		const alpha = await mint(router, "alpha");
		await mint(router, "beta");

		const response = await mustRespond(router(proxyRequest(previewPath(alpha.scope, "index.html"))));
		expect(await response.text()).toBe("<h1>alpha</h1>");
		expect(daemon.requests.map(call => call.path)).toEqual(["/api/projects/alpha/raw/index.html"]);
		expect(daemon.requests.some(call => call.path.includes("/projects/beta/"))).toBe(false);
	});

	it("answers unknown and malformed scopes with a bare 404 that names no project", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, { authorizeWrite: () => true });
		await mint(router, "secret-project");

		for (const scope of ["A".repeat(43), "short"]) {
			const response = await mustRespond(router(proxyRequest(previewPath(scope, "index.html"))));
			expect(response.status).toBe(404);
			const body = await response.text();
			expect(body).toBe("Not Found");
			expect(body).not.toContain("secret-project");
		}
		expect(daemon.requests).toHaveLength(0);
	});

	it("stops resolving a scope once the injected clock passes its ttl", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		let now = 5_000;
		const router = routerFor(daemon.url, {
			authorizeWrite: () => true,
			previewScopes: new PreviewScopeStore({ ttlMs: 1_000, now: () => now }),
		});
		const { scope, expiresAt } = await mint(router);
		expect(expiresAt).toBe(6_000);

		now = expiresAt;
		const response = await mustRespond(router(proxyRequest(previewPath(scope, "index.html"))));
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("Not Found");
		expect(daemon.requests).toHaveLength(0);
	});

	it("refuses traversal and control characters without reaching the daemon", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url, { authorizeWrite: () => true });
		const { scope } = await mint(router);

		for (const path of ["../secret", "%2e%2e/secret", "%5Csecret", "secret%00.html"]) {
			const response = await mustRespond(router(proxyRequest(previewPath(scope, path))));
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("Not Found");
		}
		expect(daemon.requests).toHaveLength(0);
	});

	it("evicts the least recently used scope at the configured limit", () => {
		const store = new PreviewScopeStore({ ttlMs: 60_000, limit: 2, now: () => 10 });
		const first = store.mint("a").scope;
		const second = store.mint("b").scope;
		expect(store.size).toBe(2);

		expect(store.resolve(first)?.projectId).toBe("a");
		const third = store.mint("c").scope;

		expect(store.resolve(second)).toBeUndefined();
		expect(store.resolve(first)?.projectId).toBe("a");
		expect(store.resolve(third)?.projectId).toBe("c");
		expect(store.size).toBe(2);
	});

	it("posts an entry and builds preview URLs with encoded nested segments", async () => {
		const scope = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
		const calls: Array<{ input: string; init?: RequestInit }> = [];
		const client = createOpenDesignBrowserClient({
			fetch: async (input, init) => {
				calls.push({ input, init });
				return Response.json({
					scope,
					url: `${OPEN_DESIGN_PREFIX}/preview/${scope}/assets/hero%20image.html`,
					expiresAt: 7,
				});
			},
		});

		const minted = await client.createPreviewScope("p 1", "assets/hero image.html");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.input).toBe(`${OPEN_DESIGN_PREFIX}/projects/p%201/preview-scope`);
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.body).toBe('{"entry":"assets/hero image.html"}');
		expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json");
		expect(minted.scope).toBe(scope);
		expect(minted.expiresAt).toBe(7);

		expect(client.previewScopeUrl(scope)).toBe(`${OPEN_DESIGN_PREFIX}/preview/${scope}/index.html`);
		expect(client.previewScopeUrl(scope, "img/icons/logo main.png")).toBe(
			`${OPEN_DESIGN_PREFIX}/preview/${scope}/img/icons/logo%20main.png`,
		);
	});

	it("maps a proxy mint error to OpenDesignBrowserError with the proxy's code", async () => {
		const client = createOpenDesignBrowserClient({
			fetch: async () =>
				Response.json({ error: { code: "FORBIDDEN", message: "host gate refused" } }, { status: 403 }),
		});

		const error = await client.createPreviewScope("p1").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OpenDesignBrowserError);
		expect((error as OpenDesignBrowserError).code).toBe("FORBIDDEN");
		expect((error as OpenDesignBrowserError).status).toBe(403);
	});
});
