import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignClient, OpenDesignError } from "../src/client";
import { OPEN_DESIGN_PREFIX } from "../src/contract";
import { createOpenDesignRouter, type OpenDesignRouter } from "../src/router";
import { JSON_BODY_LIMIT } from "../src/validation";

interface DaemonRequest {
	method: string;
	path: string;
	search: string;
	headers: Headers;
	body: string;
}

const servers: Array<{ stop(force?: boolean): void }> = [];

function startDaemon(handler: (request: DaemonRequest) => Response | Promise<Response>): {
	url: string;
	requests: DaemonRequest[];
} {
	const requests: DaemonRequest[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: async raw => {
			const url = new URL(raw.url);
			const request: DaemonRequest = {
				method: raw.method,
				path: url.pathname,
				search: url.search,
				headers: raw.headers,
				body: await raw.text(),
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

function routerFor(
	daemonUrl: string,
	authorizeWrite?: (request: Request) => boolean | Promise<boolean>,
): OpenDesignRouter {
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

async function proxyError(response: Response, status: number, code: string): Promise<void> {
	expect(response.status).toBe(status);
	expect(response.headers.get("content-type")).toContain("application/json");
	const body = (await response.json()) as { error: { code: string; message: string } };
	expect(body.error.code).toBe(code);
	expect(typeof body.error.message).toBe("string");
}

describe("createOpenDesignRouter", () => {
	it("returns null off-prefix and refuses unknown, wrong-method and reserved routes", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const router = routerFor(daemon.url);

		expect(await router(proxyRequest("/health"))).toBeNull();
		expect(await router(proxyRequest("/api/open-design-extra/status"))).toBeNull();

		await proxyError(await mustRespond(router(proxyRequest("/api/open-design"))), 404, "NOT_FOUND");
		await proxyError(await mustRespond(router(proxyRequest("/api/open-design/unknown"))), 404, "NOT_FOUND");

		const wrongMethod = await mustRespond(router(proxyRequest("/api/open-design/projects", { method: "PATCH" })));
		await proxyError(wrongMethod, 405, "BAD_REQUEST");
		expect(wrongMethod.headers.get("allow")).toBe("GET, POST");

		for (const path of [
			"/api/open-design/plugins/events",
			"/api/open-design/plugins/stats",
			"/api/open-design/runs/active-count",
		]) {
			await proxyError(await mustRespond(router(proxyRequest(path))), 404, "NOT_FOUND");
		}
		expect(daemon.requests).toHaveLength(0);
	});

	it("rejects traversal and accepts a nested encoded file name", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/projects/p1/raw/folder/file.html") {
				return new Response("<!doctype html><h1>nested</h1>", {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-disposition": 'inline; filename="file.html"',
						"x-frame-options": "DENY",
						"set-cookie": "a=b",
						"access-control-allow-origin": "*",
					},
				});
			}
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url);

		const nested = await mustRespond(
			router(proxyRequest("/api/open-design/projects/p1/files/folder%2Ffile.html/preview")),
		);
		expect(nested.status).toBe(200);
		expect(await nested.text()).toContain("nested");
		expect(nested.headers.get("content-type")).toContain("text/html");
		expect(nested.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
		expect(nested.headers.get("x-content-type-options")).toBe("nosniff");
		expect(nested.headers.get("cache-control")).toBe("no-store");
		expect(nested.headers.get("x-frame-options")).toBeNull();
		expect(nested.headers.get("set-cookie")).toBeNull();
		expect(nested.headers.get("access-control-allow-origin")).toBeNull();
		expect(decodeURIComponent(daemon.requests[0]?.path ?? "")).toBe("/api/projects/p1/raw/folder/file.html");

		for (const path of [
			"/api/open-design/projects/p1/files/..%2F..%2Fsecret/preview",
			"/api/open-design/projects/p1/files/%252e%252e/preview",
			"/api/open-design/projects/p1/files/%00/preview",
			"/api/open-design/projects/p1/files/%5C/preview",
		]) {
			await proxyError(await mustRespond(router(proxyRequest(path))), 400, "BAD_REQUEST");
		}
		// The URL parser normalizes a literal percent-encoded dot segment before
		// the router sees it; the result is still an unknown path, never a proxy call.
		await proxyError(
			await mustRespond(router(proxyRequest("/api/open-design/projects/%2e%2e/files"))),
			404,
			"NOT_FOUND",
		);
		expect(daemon.requests).toHaveLength(1);
	});

	it("stamps the exact shared CSP on a preview document", async () => {
		const daemon = startDaemon(
			() =>
				new Response("<!doctype html><h1>preview</h1>", {
					headers: { "content-type": "text/html; charset=utf-8" },
				}),
		);
		const router = routerFor(daemon.url);

		const response = await mustRespond(router(proxyRequest("/api/open-design/projects/p1/files/index.html/preview")));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
	});

	it("denies writes by default and checks authorization before reading the body", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const denyAll = routerFor(daemon.url);
		await proxyError(
			await mustRespond(
				denyAll(
					proxyRequest("/api/open-design/projects", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: '{"name":"x"}',
					}),
				),
			),
			403,
			"FORBIDDEN",
		);

		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const gate = createOpenDesignRouter({ client, authorizeWrite: () => false });
		await proxyError(
			await mustRespond(
				gate(
					proxyRequest("/api/open-design/projects", {
						method: "POST",
						headers: { "content-type": "text/csv" },
						body: "a,b",
					}),
				),
			),
			403,
			"FORBIDDEN",
		);

		const throwing = createOpenDesignRouter({
			client,
			authorizeWrite: () => {
				throw new Error("gate failed");
			},
		});
		await proxyError(
			await mustRespond(
				throwing(
					proxyRequest("/api/open-design/projects", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: '{"name":"x"}',
					}),
				),
			),
			403,
			"FORBIDDEN",
		);
		expect(daemon.requests).toHaveLength(0);
	});

	it("forwards an authorized write with only the daemon token", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/projects") {
				return Response.json({ project: { id: "p1", name: "Demo" }, conversationId: "c1" });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url, request => request.headers.get("x-host-csrf") === "ok");

		const response = await mustRespond(
			router(
				proxyRequest("/api/open-design/projects", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-host-csrf": "ok",
						origin: "http://evil.example",
						authorization: "Bearer user-session",
						cookie: "sid=123",
					},
					body: JSON.stringify({ name: "Demo" }),
				}),
			),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { project: { id: string } };
		expect(body.project.id).toBe("p1");
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("cache-control")).toBe("no-store");

		const call = daemon.requests[0];
		expect(call?.method).toBe("POST");
		expect(call?.path).toBe("/api/projects");
		expect(call?.headers.get("authorization")).toBe("Bearer daemon-secret");
		expect(call?.headers.get("origin")).toBeNull();
		expect(call?.headers.get("cookie")).toBeNull();
		expect(call?.headers.get("x-host-csrf")).toBeNull();
		expect(JSON.parse(call?.body ?? "{}")).toEqual({ id: expect.any(String), name: "Demo" });
	});

	it("clips into an existing project without clobbering an existing file", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "GET" && request.path === "/api/projects/p1") {
				return Response.json({ project: { id: "p1", name: "Existing" } });
			}
			if (request.method === "GET" && request.path === "/api/projects/p1/files") {
				return Response.json({
					files: [
						{ name: "index.html", path: "index.html", type: "file", size: 1, mtime: 1 },
						{ name: "clip.html", path: "clip.html", type: "file", size: 1, mtime: 1 },
					],
				});
			}
			if (request.method === "POST" && request.path === "/api/projects/p1/files") {
				return Response.json({ file: { name: "clip-2.html" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url, () => true);

		await proxyError(
			await mustRespond(
				router(
					proxyRequest("/api/open-design/clip", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							url: "https://example.com/article",
							title: "Example article",
							html: "<h1>captured</h1>",
							target: { projectId: "../evil" },
						}),
					}),
				),
			),
			400,
			"BAD_REQUEST",
		);
		expect(daemon.requests).toHaveLength(0);

		const response = await mustRespond(
			router(
				proxyRequest("/api/open-design/clip", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						url: "https://example.com/article",
						title: "Example article",
						html: "<h1>captured</h1>",
						target: { projectId: "p1" },
					}),
				}),
			),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { project: { id: string } };
		expect(body.project.id).toBe("p1");

		const upload = daemon.requests.find(request => request.method === "POST");
		expect(upload?.path).toBe("/api/projects/p1/files");
		expect(upload?.headers.get("content-type")).toContain("multipart/form-data");
		expect(upload?.body).toContain('name="clip-2.html"');
		expect(upload?.body).toContain("<h1>captured</h1>");
		expect(daemon.requests.some(request => request.method === "POST" && request.path === "/api/projects")).toBe(
			false,
		);
	});

	it("streams HTML and ZIP exports with hardened download headers", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/projects/p1/export") {
				return new Response("<!doctype html><h1>exported</h1>", {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-disposition": 'attachment; filename="index.html"',
						"content-security-policy": "default-src 'none'",
						"x-frame-options": "DENY",
						"set-cookie": "a=b",
						"access-control-allow-origin": "*",
					},
				});
			}
			if (request.method === "GET" && request.path === "/api/projects/p1/archive") {
				return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
					headers: {
						"content-type": "application/zip",
						"content-disposition": 'attachment; filename="project.zip"',
					},
				});
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url, () => true);

		const html = await mustRespond(
			router(
				proxyRequest("/api/open-design/projects/p1/export", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ format: "html", fileName: "index.html" }),
				}),
			),
		);
		expect(html.status).toBe(200);
		expect(html.headers.get("content-type")).toContain("text/html");
		expect(html.headers.get("content-disposition")).toBe('attachment; filename="index.html"');
		expect(html.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
		expect(html.headers.get("x-content-type-options")).toBe("nosniff");
		expect(html.headers.get("cache-control")).toBe("no-store");
		expect(html.headers.get("x-frame-options")).toBeNull();
		expect(html.headers.get("set-cookie")).toBeNull();
		expect(html.headers.get("access-control-allow-origin")).toBeNull();
		expect(await html.text()).toContain("exported");
		const exportCall = daemon.requests.find(request => request.method === "POST");
		expect(exportCall?.path).toBe("/api/projects/p1/export");
		expect(JSON.parse(exportCall?.body ?? "{}")).toEqual({ format: "html", fileName: "index.html" });

		const zip = await mustRespond(
			router(
				proxyRequest("/api/open-design/projects/p1/export", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ format: "zip" }),
				}),
			),
		);
		expect(zip.headers.get("content-type")).toContain("application/zip");
		expect(zip.headers.get("content-disposition")).toBe('attachment; filename="project.zip"');
		expect([...new Uint8Array(await zip.arrayBuffer()).slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
		const archiveCall = daemon.requests.find(request => request.path === "/api/projects/p1/archive");
		expect(archiveCall?.method).toBe("GET");
	});

	it("proxies status and streams run events with Last-Event-ID", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/health") return Response.json({ ok: true, version: "0.27.4" });
			if (request.path === "/api/version") return Response.json({ version: { version: "0.27.4" } });
			if (request.path === "/api/runs/r1/events") {
				return new Response('event: update\ndata: {"progress":0.5}\n\nevent: done\ndata: {}\n\n', {
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url);

		const status = await mustRespond(router(proxyRequest("/api/open-design/status")));
		expect(status.status).toBe(200);
		const statusBody = (await status.json()) as { reachable: boolean; version: string | null; auth: boolean };
		expect(statusBody.reachable).toBe(true);
		expect(statusBody.version).toBe("0.27.4");
		expect(statusBody.auth).toBe(true);

		const events = await mustRespond(
			router(proxyRequest("/api/open-design/runs/r1/events", { headers: { "last-event-id": "41" } })),
		);
		expect(events.headers.get("content-type")).toContain("text/event-stream");
		expect(events.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await events.text()).toContain("event: done");
		expect(
			daemon.requests.find(request => request.path === "/api/runs/r1/events")?.headers.get("last-event-id"),
		).toBe("41");
	});

	it("accepts a zip Blob for Claude Design import", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/import/claude-design") {
				return Response.json({
					project: { id: "imported", name: "Claude import" },
					conversationId: "c1",
					entryFile: "index.html",
					files: ["index.html"],
				});
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url, () => true);

		const response = await mustRespond(
			router(
				proxyRequest("/api/open-design/import/claude-design", {
					method: "POST",
					headers: { "content-type": "application/zip" },
					body: new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])], {
						type: "application/zip",
					}),
				}),
			),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { project: { id: string } };
		expect(body.project.id).toBe("imported");

		const call = daemon.requests[0];
		expect(call?.method).toBe("POST");
		expect(call?.path).toBe("/api/import/claude-design");
		expect(call?.headers.get("content-type")).toContain("multipart/form-data");
		expect(call?.body).toContain('filename="claude-design.zip"');
	});

	it("routes a colon-bearing design-system id and keeps refusing the traversal ids", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/design-systems/user%3Aacme-brand") {
				return Response.json({ designSystem: { id: "user:acme-brand", title: "Acme" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url);

		const response = await mustRespond(
			router(proxyRequest(`${OPEN_DESIGN_PREFIX}/design-systems/user%3Aacme-brand`)),
		);
		expect(response.status).toBe(200);
		await response.body?.cancel();
		expect(daemon.requests[0]?.path).toBe("/api/design-systems/user%3Aacme-brand");

		// `..` and its percent-encoded forms never reach the router: the URL parser resolves them away,
		// so `...` (which survives) is the case that exercises the dot-only refusal.
		for (const segment of ["a%2Fb", "a%5Cb", "...", "a%00b", "x".repeat(129)]) {
			const before = daemon.requests.length;
			await proxyError(
				await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/design-systems/${segment}`))),
				400,
				"BAD_REQUEST",
			);
			expect(daemon.requests).toHaveLength(before);
		}
	});

	it("forwards a prompt-template detail's surface and id", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/prompt-templates/video/clip-1") {
				return Response.json({ promptTemplate: { id: "clip-1", surface: "video", prompt: "Slow dolly" } });
			}
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url);

		const response = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/prompt-templates/video/clip-1`)));
		expect(response.status).toBe(200);
		const body = (await response.json()) as { promptTemplate: { prompt: string } };
		expect(body.promptTemplate.prompt).toBe("Slow dolly");
		expect(daemon.requests[0]?.path).toBe("/api/prompt-templates/video/clip-1");

		const before = daemon.requests.length;
		await proxyError(
			await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/prompt-templates/audio/clip-1`))),
			400,
			"BAD_REQUEST",
		);
		expect(daemon.requests).toHaveLength(before);

		for (const path of ["/prompt-templates/video", "/prompt-templates/image/a/b"]) {
			const missing = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}${path}`)));
			expect(missing.status).toBe(404);
			await missing.body?.cancel();
		}
	});

	it("forwards the run filters the pinned daemon reads and keeps `after` for the event stream", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/runs") return Response.json({ runs: [] });
			if (request.path === "/api/runs/r1/events") {
				return new Response("event: done\n\n", { headers: { "content-type": "text/event-stream" } });
			}
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const router = routerFor(daemon.url);

		const filtered = await mustRespond(
			router(proxyRequest(`${OPEN_DESIGN_PREFIX}/runs?projectId=p1&conversationId=c1&status=running`)),
		);
		expect(filtered.status).toBe(200);
		await filtered.body?.cancel();
		const search = new URLSearchParams(daemon.requests[0]?.search ?? "");
		expect(search.get("projectId")).toBe("p1");
		expect(search.get("conversationId")).toBe("c1");
		expect(search.get("status")).toBe("running");

		// The list route never reads `after`; it belongs to the event stream alone.
		await proxyError(
			await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/runs?after=5`))),
			400,
			"BAD_REQUEST",
		);

		const events = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/runs/r1/events?after=5`)));
		expect(events.status).toBe(200);
		await events.body?.cancel();
		expect(daemon.requests.at(-1)?.search).toBe("?after=5");
	});

	it("caps streamed JSON and rejects malformed or wrong-type bodies before any daemon call", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client, authorizeWrite: () => true });

		const declaredTooLarge = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"content-length": String(JSON_BODY_LIMIT + 1),
					},
					body: "{}",
				}),
			),
		);
		await proxyError(declaredTooLarge, 413, "BAD_REQUEST");

		const oversizedStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(JSON_BODY_LIMIT + 1));
				controller.close();
			},
		});
		const oversizedInit: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: oversizedStream,
			duplex: "half",
		};
		await proxyError(
			await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, oversizedInit))),
			413,
			"BAD_REQUEST",
		);

		for (const contentType of ["text/csv", "text/plain"]) {
			const wrongType = await mustRespond(
				router(
					proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, {
						method: "POST",
						headers: { "content-type": contentType },
						body: '{"name":"Demo"}',
					}),
				),
			);
			await proxyError(wrongType, 415, "BAD_REQUEST");
		}

		const invalidJson = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{",
				}),
			),
		);
		await proxyError(invalidJson, 400, "BAD_REQUEST");

		const wrongZipType = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/import/claude-design`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				}),
			),
		);
		await proxyError(wrongZipType, 415, "BAD_REQUEST");

		const emptyZip = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/import/claude-design`, {
					method: "POST",
					headers: { "content-type": "application/zip" },
					body: new Blob([], { type: "application/zip" }),
				}),
			),
		);
		await proxyError(emptyZip, 400, "BAD_REQUEST");
		expect(daemon.requests).toHaveLength(0);
	});

	it("times out a stalled request body with a typed 408", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client, authorizeWrite: () => true, bodyIdleTimeoutMs: 20 });
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"name":"slow"'));
			},
		});
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stalled,
			duplex: "half",
		};
		const started = performance.now();
		const response = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, init)));
		await proxyError(response, 408, "TIMEOUT");
		expect(performance.now() - started).toBeLessThan(1000);
		expect(daemon.requests).toHaveLength(0);
	});

	it("bounds a scoped preview fetch and maps daemon failures without leaking a project name", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/projects/p404/raw/index.html") {
				return new Response("missing", { status: 404 });
			}
			if (request.path === "/api/projects/p500/raw/index.html") {
				return new Response("boom", { status: 500 });
			}
			return new Promise<Response>(() => {});
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client, authorizeWrite: () => true, previewTimeoutMs: 20 });

		const mint = async (projectId: string): Promise<string> => {
			const response = await mustRespond(
				router(
					proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/${projectId}/preview-scope`, {
						method: "POST",
					}),
				),
			);
			expect(response.status).toBe(200);
			return ((await response.json()) as { scope: string }).scope;
		};

		const missing = await mint("p404");
		const notFound = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/preview/${missing}/index.html`)));
		expect(notFound.status).toBe(404);
		expect(await notFound.text()).toBe("Not Found");

		const broken = await mint("p500");
		const failed = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/preview/${broken}/index.html`)));
		await proxyError(failed, 500, "DAEMON_ERROR");

		const stuck = await mint("stuck");
		const started = performance.now();
		const timedOut = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/preview/${stuck}/index.html`)));
		await proxyError(timedOut, 504, "TIMEOUT");
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it("keeps SSE and export streams outside the preview deadline", async () => {
		const daemon = startDaemon(async request => {
			await Bun.sleep(25);
			if (request.path === "/api/runs/r1/events") {
				return new Response("event: done\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
			}
			if (request.path === "/api/projects/p1/export") {
				return new Response("<!doctype html>exported", { headers: { "content-type": "text/html" } });
			}
			return new Response("unexpected", { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client, authorizeWrite: () => true, previewTimeoutMs: 1 });

		const events = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/runs/r1/events`)));
		expect(events.status).toBe(200);
		expect(await events.text()).toContain("event: done");

		const exported = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1/export`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ format: "html", fileName: "index.html" }),
				}),
			),
		);
		expect(exported.status).toBe(200);
		expect(await exported.text()).toContain("exported");
	});

	it("marks only a write timeout as outcome unknown in the proxy error body", async () => {
		const throwing = (error: unknown, authorizeWrite?: () => boolean): OpenDesignRouter => {
			const client = {
				execute: async () => {
					throw error;
				},
			} as unknown as OpenDesignClient;
			return createOpenDesignRouter(authorizeWrite === undefined ? { client } : { client, authorizeWrite });
		};
		const post = () =>
			proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: '{"name":"Demo"}',
			});
		const bodyOf = async (response: Response) =>
			(await response.json()) as { error: { code: string; outcomeUnknown?: boolean } };

		const flagged = await mustRespond(
			throwing(new OpenDesignError("TIMEOUT", "write timed out", 408, { outcomeUnknown: true }), () => true)(post()),
		);
		expect(flagged.status).toBe(408);
		const flaggedBody = await bodyOf(flagged);
		expect(flaggedBody.error.code).toBe("TIMEOUT");
		expect(flaggedBody.error.outcomeUnknown).toBe(true);

		const abortedWrite = await mustRespond(throwing(new DOMException("aborted", "AbortError"), () => true)(post()));
		expect(abortedWrite.status).toBe(408);
		const abortedWriteBody = await bodyOf(abortedWrite);
		expect(abortedWriteBody.error.code).toBe("TIMEOUT");
		expect(abortedWriteBody.error.outcomeUnknown).toBe(true);

		const abortedRead = await mustRespond(
			throwing(new DOMException("aborted", "AbortError"))(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`)),
		);
		expect(abortedRead.status).toBe(408);
		const abortedReadBody = await bodyOf(abortedRead);
		expect(abortedReadBody.error.code).toBe("TIMEOUT");
		expect("outcomeUnknown" in abortedReadBody.error).toBe(false);

		const unknown = await mustRespond(throwing(new Error("unused"))(proxyRequest(`${OPEN_DESIGN_PREFIX}/missing`)));
		expect(unknown.status).toBe(404);
		const unknownBody = await bodyOf(unknown);
		expect(unknownBody.error.code).toBe("NOT_FOUND");
		expect("outcomeUnknown" in unknownBody.error).toBe(false);

		const forbidden = await mustRespond(
			throwing(new Error("unused"), () => false)(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, { method: "POST" })),
		);
		expect(forbidden.status).toBe(403);
		const forbiddenBody = await bodyOf(forbidden);
		expect(forbiddenBody.error.code).toBe("FORBIDDEN");
		expect("outcomeUnknown" in forbiddenBody.error).toBe(false);
	});

	it("reports a throwing host gate to the diagnostic hook", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const seen: unknown[] = [];
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({
			client,
			authorizeWrite: async () => {
				throw new Error("gate crashed");
			},
			onError: error => {
				seen.push(error);
			},
		});
		const response = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/projects`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				}),
			),
		);
		await proxyError(response, 403, "FORBIDDEN");
		expect(seen).toHaveLength(1);
		expect(String(seen[0])).toContain("gate crashed");
		expect(daemon.requests).toHaveLength(0);
	});
});
