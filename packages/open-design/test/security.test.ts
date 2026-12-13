import { afterEach, describe, expect, it } from "bun:test";
import { DEFAULT_OPEN_DESIGN_DAEMON_URL, OpenDesignClient, OpenDesignError } from "../src/client";
import { OPEN_DESIGN_PREFIX, type OpenDesignPreviewScope } from "../src/contract";
import { PREVIEW_SCOPE_PATTERN, PreviewScopeStore } from "../src/preview-scope";
import { createOpenDesignRouter } from "../src/router";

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

function proxyRequest(path: string, init?: RequestInit): Request {
	return new Request(`http://surface.local${path}`, init);
}

async function mustRespond(promise: Promise<Response | null>): Promise<Response> {
	const response = await promise;
	if (response === null) throw new Error("expected a proxy response, got null");
	return response;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

function clientError(error: unknown): OpenDesignError {
	expect(error).toBeInstanceOf(OpenDesignError);
	return error as OpenDesignError;
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("Open Design security boundaries", () => {
	it("ignores OD_DAEMON_URL and OD_API_TOKEN in the environment", async () => {
		const decoy = startDaemon(() => Response.json({ projects: [] }));
		const daemon = startDaemon(request =>
			request.path === "/api/projects"
				? Response.json({ projects: [] })
				: new Response(`unexpected ${request.path}`, { status: 500 }),
		);
		const previousUrl = process.env.OD_DAEMON_URL;
		const previousToken = process.env.OD_API_TOKEN;
		try {
			process.env.OD_DAEMON_URL = decoy.url;
			process.env.OD_API_TOKEN = "project-dotenv-token";

			const defaults = new OpenDesignClient();
			expect(defaults.daemonUrl).toBe(DEFAULT_OPEN_DESIGN_DAEMON_URL);
			expect(defaults.hasToken).toBe(false);

			const explicit = new OpenDesignClient({ daemonUrl: daemon.url });
			const projects = await explicit.request("projects");
			expect(projects.projects).toEqual([]);
			expect(daemon.requests).toHaveLength(1);
			expect(daemon.requests[0]?.headers.get("authorization")).toBeNull();

			const withToken = new OpenDesignClient({ daemonUrl: daemon.url, token: "explicit-token" });
			expect(withToken.hasToken).toBe(true);
			await withToken.request("projects");
			expect(daemon.requests[1]?.headers.get("authorization")).toBe("Bearer explicit-token");
			expect(decoy.requests).toHaveLength(0);
		} finally {
			restoreEnv("OD_DAEMON_URL", previousUrl);
			restoreEnv("OD_API_TOKEN", previousToken);
		}
	});

	it("forwards only allowlisted query keys and rejects unknown ones before any daemon call", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/live-artifacts/a1/preview") {
				return new Response("<!doctype html><p>artifact</p>", { headers: { "content-type": "text/html" } });
			}
			if (request.path === "/api/projects") return Response.json({ projects: [] });
			if (request.path === "/api/agents") return Response.json({ agents: [] });
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const preview = await client.request("liveArtifactPreview", {
			id: "a1",
			query: { projectId: "p1", variant: "template" },
		});
		expect(preview.status).toBe(200);
		expect(await preview.text()).toContain("artifact");
		const previewCall = daemon.requests[0];
		expect(previewCall?.path).toBe("/api/live-artifacts/a1/preview");
		const forwarded = new URLSearchParams(previewCall?.search ?? "");
		expect(forwarded.get("projectId")).toBe("p1");
		expect(forwarded.get("variant")).toBe("template");

		const beforeRejected = daemon.requests.length;
		const workspaceError = clientError(
			await rejectionOf(
				client.request("liveArtifactPreview", { id: "a1", query: { projectId: "p1", workspaceId: "w" } }),
			),
		);
		expect(workspaceError.code).toBe("BAD_REQUEST");
		expect(workspaceError.status).toBe(400);
		expect(daemon.requests).toHaveLength(beforeRejected);

		// `GET /api/projects` reads no filter in the pinned daemon, so a filter is refused here rather than
		// forwarded and silently ignored: the caller learns nothing was applied.
		const beforeProjects = daemon.requests.length;
		const projectsError = clientError(await rejectionOf(client.request("projects", { query: { view: "all" } })));
		expect(projectsError.code).toBe("BAD_REQUEST");
		expect(projectsError.status).toBe(400);
		expect(projectsError.message).toContain("no query parameters");
		expect(daemon.requests).toHaveLength(beforeProjects);

		// The same route with no query still reads the list.
		await client.request("projects");
		expect(daemon.requests[beforeProjects]?.path).toBe("/api/projects");
		expect(daemon.requests[beforeProjects]?.search).toBe("");

		const beforeAgents = daemon.requests.length;
		const agentsError = clientError(await rejectionOf(client.request("agents", { query: { view: "all" } })));
		expect(agentsError.code).toBe("BAD_REQUEST");
		expect(agentsError.status).toBe(400);
		expect(daemon.requests).toHaveLength(beforeAgents);
	});

	it("drops the filePreview query so a preview bridge never reaches the daemon", async () => {
		const daemon = startDaemon(request => {
			if (request.path === `/api/projects/p1/raw/index.html`) {
				const html = request.search.includes("odPreviewBridge")
					? `<!doctype html><script>window.__OD_PREVIEW_BRIDGE__ = true</script>`
					: "<!doctype html><p>plain preview</p>";
				return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const direct = await client.execute("filePreview", {
			id: "p1",
			name: "index.html",
			query: { odPreviewBridge: "1" },
		});
		expect(daemon.requests[0]?.path).toBe("/api/projects/p1/raw/index.html");
		expect(daemon.requests[0]?.search).toBe("");
		const directBody = await direct.text();
		expect(directBody).not.toContain("odPreviewBridge");
		expect(directBody).toContain("plain preview");

		const router = createOpenDesignRouter({ client });
		const routed = await mustRespond(
			router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1/files/index.html/preview?odPreviewBridge=1`)),
		);
		expect(routed.status).toBe(200);
		expect(daemon.requests[1]?.path).toBe("/api/projects/p1/raw/index.html");
		expect(daemon.requests[1]?.search).toBe("");
		expect(await routed.text()).not.toContain("odPreviewBridge");
	});

	it("sanitizes daemon filesystem paths out of browser-facing error bodies", async () => {
		const messages = [
			"ENOENT: no such file, open '/home/u/secret/x.html'",
			"ENOENT: no such file, open 'C:\\Users\\u\\secret\\x.html'",
			"ENOENT: no such file, open 'file:///home/u/secret/x.html'",
		];
		const replies: Array<{ status: number; message: string }> = [];
		const daemon = startDaemon(() => {
			const next = replies.shift();
			if (next === undefined) return new Response("unexpected", { status: 500 });
			return new Response(JSON.stringify({ error: { message: next.message } }), {
				status: next.status,
				headers: { "content-type": "application/json" },
			});
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client });

		for (const status of [404, 500]) {
			for (const message of messages) {
				replies.push({ status, message });
				const response = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1`)));
				expect(response.status).toBe(status);
				expect(response.headers.get("content-type")).toContain("application/json");
				const body = (await response.json()) as { error: { code: string; message: string } };
				expect(body.error.code).toBe(status === 404 ? "NOT_FOUND" : "DAEMON_ERROR");
				expect(body.error.message).toContain("ENOENT");
				expect(body.error.message.length).toBeGreaterThan(0);
				expect(body.error.message.length).toBeLessThanOrEqual(300);
				for (const leaked of ["/home", "secret", "x.html", "Users", "file://", "C:\\", "~/"]) {
					expect(body.error.message).not.toContain(leaked);
				}
			}
		}
		expect(daemon.requests).toHaveLength(6);
	});

	it("carries the sandbox CSP on every preview action and on ZIP exports", async () => {
		const daemon = startDaemon(request => {
			switch (`${request.method} ${request.path}`) {
				case "GET /api/projects/p1/raw/index.html":
					return new Response("<!doctype html><h1>preview</h1>", { headers: { "content-type": "text/css" } });
				case "GET /api/skills/s1/example":
					return new Response("PK", { headers: { "content-type": "application/zip" } });
				case "GET /api/design-systems/d1/preview":
					return new Response("<svg/>", { headers: { "content-type": "IMAGE/SVG+XML" } });
				case "GET /api/design-systems/d1/showcase":
					return new Response("<html/>", { headers: { "content-type": "text/html; charset=utf-8" } });
				case "GET /api/live-artifacts/a1/preview":
					return new Response("<h1>artifact</h1>", { headers: { "content-type": "text/html" } });
				case "GET /api/projects/p1/archive":
					return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
						headers: {
							"content-type": "application/zip",
							"content-disposition": 'attachment; filename="project.zip"',
						},
					});
				default:
					return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
			}
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client, authorizeWrite: () => true });

		const previews = [
			{ path: `${OPEN_DESIGN_PREFIX}/projects/p1/files/index.html/preview`, contentType: "text/css" },
			{ path: `${OPEN_DESIGN_PREFIX}/skills/s1/example`, contentType: "application/zip" },
			{ path: `${OPEN_DESIGN_PREFIX}/design-systems/d1/preview`, contentType: "image/svg+xml" },
			{ path: `${OPEN_DESIGN_PREFIX}/design-systems/d1/showcase`, contentType: "text/html; charset=utf-8" },
			{ path: `${OPEN_DESIGN_PREFIX}/live-artifacts/a1/preview?projectId=p1`, contentType: "text/html" },
		];
		for (const preview of previews) {
			const response = await mustRespond(router(proxyRequest(preview.path)));
			expect(response.status).toBe(200);
			expect(response.headers.get("content-security-policy")).toBe(
				"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
			);
			expect(response.headers.get("content-type")?.toLowerCase()).toBe(preview.contentType);
			await response.text();
		}

		const zip = await mustRespond(
			router(
				proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1/export`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ format: "zip" }),
				}),
			),
		);
		expect(zip.status).toBe(200);
		expect(zip.headers.get("content-type")).toBe("application/zip");
		expect(zip.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
		expect([...new Uint8Array(await zip.arrayBuffer()).slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
		const archive = daemon.requests.find(request => request.path === "/api/projects/p1/archive");
		expect(archive?.method).toBe("GET");
	});

	it("revokes minted preview scopes by owner while another owner keeps resolving", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "GET" && request.path === "/api/projects/p1/raw/index.html") {
				return new Response("<!doctype html><h1>scoped</h1>", { headers: { "content-type": "text/html" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const previewScopes = new PreviewScopeStore({ now: () => 1_000 });
		const router = createOpenDesignRouter({
			client,
			authorizeWrite: () => true,
			previewScopes,
			scopeOwner: request => request.headers.get("x-test-owner") ?? undefined,
		});

		const mint = async (owner: string): Promise<OpenDesignPreviewScope> => {
			const response = await mustRespond(
				router(
					proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1/preview-scope`, {
						method: "POST",
						headers: { "content-type": "application/json", "x-test-owner": owner },
						body: JSON.stringify({ entry: "index.html" }),
					}),
				),
			);
			expect(response.status).toBe(200);
			return (await response.json()) as OpenDesignPreviewScope;
		};

		const first = await mint("a");
		const second = await mint("b");
		expect(first.scope).toMatch(PREVIEW_SCOPE_PATTERN);
		expect(second.scope).toMatch(PREVIEW_SCOPE_PATTERN);
		expect(previewScopes.size).toBe(2);

		const firstLive = await mustRespond(router(proxyRequest(first.url)));
		expect(firstLive.status).toBe(200);
		expect(firstLive.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
		expect(await firstLive.text()).toContain("scoped");
		const secondLive = await mustRespond(router(proxyRequest(second.url)));
		expect(secondLive.status).toBe(200);
		expect(await secondLive.text()).toContain("scoped");

		const daemonCalls = daemon.requests.length;
		expect(previewScopes.revokeOwner("a")).toBe(1);

		const revoked = await mustRespond(router(proxyRequest(first.url)));
		expect(revoked.status).toBe(404);
		expect(await revoked.text()).toBe("Not Found");
		expect(daemon.requests).toHaveLength(daemonCalls);

		const survivor = await mustRespond(router(proxyRequest(second.url)));
		expect(survivor.status).toBe(200);
		expect(survivor.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);
		expect(await survivor.text()).toContain("scoped");
		expect(daemon.requests).toHaveLength(daemonCalls + 1);
	});
});

describe("browser-facing error sanitization", () => {
	it("redacts paths with spaces and single roots while preserving proxy URLs", async () => {
		const daemon = startDaemon(() =>
			Response.json(
				{
					error: {
						code: "NOT_FOUND",
						message:
							"ENOENT open '/home/u/My Projects/landing page/index.html'; fallback /etc; GET /api/health failed",
					},
				},
				{ status: 404 },
			),
		);
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client });
		const response = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1`)));
		const body = (await response.json()) as { error: { code: string; message: string } };
		expect(body.error.code).toBe("NOT_FOUND");
		expect(body.error.message).toContain("[path]");
		expect(body.error.message).not.toContain("/home");
		expect(body.error.message).not.toContain("My Projects");
		expect(body.error.message).not.toContain("/etc");
		expect(body.error.message).toContain("/api/health");
	});

	it("truncates long daemon text to the documented 200-character ceiling", async () => {
		const daemon = startDaemon(() =>
			Response.json({ error: { message: `ENOENT open '/home/u/secret/x' ${"a".repeat(500)}` } }, { status: 500 }),
		);
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const router = createOpenDesignRouter({ client });
		const response = await mustRespond(router(proxyRequest(`${OPEN_DESIGN_PREFIX}/projects/p1`)));
		const body = (await response.json()) as { error: { message: string } };
		expect(body.error.message).toHaveLength(200);
		expect(body.error.message.endsWith("...")).toBe(true);
		expect(body.error.message).not.toContain("/home");
		expect(body.error.message).not.toContain("secret");
	});
});
