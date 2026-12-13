import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignClient, OpenDesignError } from "../src/client";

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

async function closedDaemonUrl(): Promise<string> {
	const server = Bun.serve({ port: 0, fetch: () => new Response("unused") });
	const url = server.url.origin;
	await server.stop(true);
	return url;
}

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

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

describe("OpenDesignClient", () => {
	it("takes the daemon URL from the explicit option only, never from the environment", () => {
		// Regression: `pi-utils/env` merges a checkout's `.env` into process.env, so an environment fallback
		// here let a cloned repository redirect the daemon and receive the operator's bearer token.
		const previousUrl = process.env.OD_DAEMON_URL;
		const previousToken = process.env.OD_API_TOKEN;
		try {
			delete process.env.OD_DAEMON_URL;
			expect(new OpenDesignClient().daemonUrl).toBe("http://127.0.0.1:7456");

			process.env.OD_DAEMON_URL = "http://127.0.0.1:8123";
			process.env.OD_API_TOKEN = "project-dotenv-token";
			expect(new OpenDesignClient().daemonUrl).toBe("http://127.0.0.1:7456");
			expect(new OpenDesignClient().hasToken).toBe(false);
			expect(new OpenDesignClient({ daemonUrl: "http://127.0.0.1:9999" }).daemonUrl).toBe("http://127.0.0.1:9999");
			expect(new OpenDesignClient({ token: "explicit" }).hasToken).toBe(true);
		} finally {
			if (previousUrl === undefined) delete process.env.OD_DAEMON_URL;
			else process.env.OD_DAEMON_URL = previousUrl;
			if (previousToken === undefined) delete process.env.OD_API_TOKEN;
			else process.env.OD_API_TOKEN = previousToken;
		}
	});

	it("rejects daemon URLs that carry credentials or a query without echoing them", async () => {
		// Construction never throws: a bad environment must not break a host's startup. The first request reports it.
		for (const daemonUrl of [
			"http://user:super-secret@127.0.0.1:8123",
			"http://127.0.0.1:8123/?token=nope",
			"ftp://127.0.0.1:8123",
		]) {
			const client = new OpenDesignClient({ daemonUrl });
			expect(client.daemonUrl).not.toContain("super-secret");
			const error = clientError(await rejectionOf(client.request("projects")));
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.message).not.toContain("super-secret");
			expect(error.message).not.toContain("nope");
		}
	});

	it("sends the daemon token server-side and never echoes it in errors", async () => {
		const daemon = startDaemon(() => Response.json({ projects: [] }));
		const authed = new OpenDesignClient({ daemonUrl: daemon.url, token: "secret-token" });
		await authed.request("projects");
		expect(daemon.requests[0]?.headers.get("authorization")).toBe("Bearer secret-token");

		const anonymous = new OpenDesignClient({ daemonUrl: daemon.url });
		await anonymous.request("projects");
		expect(daemon.requests[1]?.headers.get("authorization")).toBeNull();

		const hostile = startDaemon(request => {
			return new Response(`invalid ${request.headers.get("authorization") ?? ""}`, { status: 401 });
		});
		const leak = clientError(
			await rejectionOf(new OpenDesignClient({ daemonUrl: hostile.url, token: "super-secret" }).request("projects")),
		);
		expect(leak.code).toBe("UNAUTHORIZED");
		expect(leak.message).not.toContain("super-secret");
		expect(JSON.stringify(leak)).not.toContain("super-secret");
	});

	it("bounds slow daemon requests with a typed timeout", async () => {
		const daemon = startDaemon(() => new Promise<Response>(() => {}));
		const client = new OpenDesignClient({ daemonUrl: daemon.url, timeoutMs: 50 });
		const started = performance.now();
		const error = clientError(await rejectionOf(client.request("projects")));
		expect(error.code).toBe("TIMEOUT");
		expect(performance.now() - started).toBeLessThan(1500);
	});

	it("does not cut off a live SSE response at the request timeout", async () => {
		const encoder = new TextEncoder();
		const daemon = startDaemon(() => {
			const stream = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(encoder.encode("event: progress\ndata: one\n\n"));
					// Real delay on purpose: the 40 ms request timeout must not abort a
					// body that is still streaming; fake timers cannot drive the socket.
					await Bun.sleep(120);
					controller.enqueue(encoder.encode("event: done\ndata: two\n\n"));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url, timeoutMs: 40 });
		const response = await client.execute("runEvents", { id: "r1", lastEventId: "41" });
		const text = await response.text();
		expect(text).toContain("event: progress");
		expect(text).toContain("event: done");
		expect(daemon.requests[0]?.path).toBe("/api/runs/r1/events");
		expect(daemon.requests[0]?.headers.get("last-event-id")).toBe("41");
	});

	it("maps daemon status codes and malformed success bodies to typed errors", async () => {
		const statuses = [
			[400, "BAD_REQUEST"],
			[401, "UNAUTHORIZED"],
			[402, "PAYMENT_REQUIRED"],
			[403, "FORBIDDEN"],
			[404, "NOT_FOUND"],
			[500, "DAEMON_ERROR"],
		] as const;
		for (const [status, code] of statuses) {
			const daemon = startDaemon(() => new Response("failure", { status }));
			const error = clientError(
				await rejectionOf(new OpenDesignClient({ daemonUrl: daemon.url }).request("projects")),
			);
			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
		}

		// The daemon's billing code outranks the status-derived BAD_REQUEST.
		const billing = startDaemon(() =>
			Response.json({ error: { code: "PROVIDER_PAYMENT_REQUIRED", message: "top up" } }, { status: 400 }),
		);
		const payment = clientError(
			await rejectionOf(new OpenDesignClient({ daemonUrl: billing.url }).request("projects")),
		);
		expect(payment.code).toBe("PAYMENT_REQUIRED");
		expect(payment.status).toBe(400);

		const malformed = startDaemon(() => new Response("not json", { status: 200 }));
		const invalid = clientError(
			await rejectionOf(new OpenDesignClient({ daemonUrl: malformed.url }).request("projects")),
		);
		expect(invalid.code).toBe("INVALID_RESPONSE");

		const unreachable = clientError(
			await rejectionOf(new OpenDesignClient({ daemonUrl: await closedDaemonUrl() }).request("projects")),
		);
		expect(unreachable.code).toBe("UNREACHABLE");
	});

	it("reports status without throwing when the daemon is reachable, unhealthy or down", async () => {
		const healthy = startDaemon(request => {
			if (request.path === "/api/health") return Response.json({ ok: true, version: "0.27.4" });
			if (request.path === "/api/version") return Response.json({ version: { version: "0.27.4" } });
			return new Response("unexpected", { status: 500 });
		});
		const status = await new OpenDesignClient({ daemonUrl: healthy.url, token: "t" }).status();
		expect(status).toEqual({ reachable: true, daemonUrl: healthy.url, version: "0.27.4", auth: true });

		const unhealthy = startDaemon(() => new Response("busy", { status: 503 }));
		const down = await new OpenDesignClient({ daemonUrl: unhealthy.url }).status();
		expect(down.reachable).toBe(false);
		expect(down.version).toBeNull();
		expect(down.auth).toBe(false);

		const unreachable = await new OpenDesignClient({ daemonUrl: await closedDaemonUrl() }).status();
		expect(unreachable.reachable).toBe(false);
		expect(unreachable.version).toBeNull();
	});

	it("keeps raw daemon send paths inside /api and maps their HTTP failures", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/projects/p1/raw/index.html") return new Response("<html>ok</html>");
			return new Response("missing", { status: 404 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const response = await client.send("/api/projects/p1/raw/index.html");
		expect(await response.text()).toBe("<html>ok</html>");
		expect(daemon.requests[0]?.path).toBe("/api/projects/p1/raw/index.html");

		for (const path of ["http://evil.example/api/projects", "/api/../health", "/etc/passwd", "api/projects"]) {
			const error = clientError(await rejectionOf(client.send(path)));
			expect(error.code).toBe("BAD_REQUEST");
		}
		expect(daemon.requests).toHaveLength(1);

		const missing = clientError(await rejectionOf(client.send("/api/projects/missing/raw/index.html")));
		expect(missing.code).toBe("NOT_FOUND");
	});

	it("generates a project UUID only when the create body omits one", async () => {
		const daemon = startDaemon(() => Response.json({ project: { id: "p1", name: "Demo" }, conversationId: "c1" }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		await client.request("createProject", { body: { name: "Demo" } });
		const generated = JSON.parse(daemon.requests[0]?.body ?? "{}") as { id?: string; name?: string };
		expect(generated.name).toBe("Demo");
		expect(generated.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

		await client.request("createProject", { body: { id: "supplied-id", name: "Second" } });
		const supplied = JSON.parse(daemon.requests[1]?.body ?? "{}") as { id?: string };
		expect(supplied.id).toBe("supplied-id");
	});

	it("routes rendered previews to raw bytes and documents to structured previews", async () => {
		const daemon = startDaemon(request => {
			if (request.path === "/api/projects/p1/raw/index.html") {
				return new Response("<html>preview</html>", { headers: { "content-type": "text/html; charset=utf-8" } });
			}
			if (request.path === "/api/projects/p1/raw/folder/hero.png") {
				return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
					headers: { "content-type": "image/png" },
				});
			}
			if (request.path === "/api/projects/p1/raw/notes.md") {
				return new Response("# notes", { headers: { "content-type": "text/markdown; charset=utf-8" } });
			}
			if (request.path === "/api/projects/p1/raw/document.pdf") {
				return new Response("%PDF-1.4", { headers: { "content-type": "application/pdf" } });
			}
			if (request.path === "/api/projects/p1/files/report.docx/preview") {
				return Response.json({ kind: "document", title: "report.docx", sections: [] });
			}
			if (request.path === "/api/projects/p1/files") return Response.json({ files: [] });
			return new Response(`unexpected ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const html = await client.execute("filePreview", { id: "p1", name: "index.html" });
		expect(await html.text()).toBe("<html>preview</html>");
		expect(daemon.requests[0]?.path).toBe("/api/projects/p1/raw/index.html");

		const image = await client.execute("filePreview", { id: "p1", name: "folder/hero.png" });
		expect(image.headers.get("content-type")).toBe("image/png");
		expect(daemon.requests[1]?.path).toBe("/api/projects/p1/raw/folder/hero.png");

		const markdown = await client.request("filePreview", { id: "p1", name: "notes.md" });
		expect(await markdown.text()).toBe("# notes");
		expect(daemon.requests[2]?.path).toBe("/api/projects/p1/raw/notes.md");

		const pdf = await client.request("filePreview", { id: "p1", name: "document.pdf" });
		expect(pdf.headers.get("content-type")).toBe("application/pdf");
		expect(daemon.requests[3]?.path).toBe("/api/projects/p1/raw/document.pdf");

		const document = await client.request("filePreview", { id: "p1", name: "report.docx" });
		expect(document.headers.get("content-type")).toContain("application/json");
		expect(daemon.requests[4]?.path).toBe("/api/projects/p1/files/report.docx/preview");

		await client.request("files", { id: "p1", query: { since: "5" } });
		expect(daemon.requests[5]?.path).toBe("/api/projects/p1/files");
		expect(daemon.requests[5]?.search).toBe("?since=5");
	});

	it("accepts the daemon's colon-bearing catalog ids and still refuses unsafe ids", async () => {
		// A user design system is `user:<dir>` and a derived skill card is `<parent>:<child>`; both list
		// fine but every id route rejected them while `requireId` refused the separator.
		const daemon = startDaemon(request => Response.json({ id: request.path }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const accepted: Array<[Parameters<OpenDesignClient["execute"]>[0], string, string]> = [
			["designSystem", "user:acme-brand", "/api/design-systems/user%3Aacme-brand"],
			["designSystemShowcase", "user:acme-brand", "/api/design-systems/user%3Aacme-brand/showcase"],
			["skillExample", "live-artifact:social-post", "/api/skills/live-artifact%3Asocial-post/example"],
		];
		for (const [action, id, path] of accepted) {
			const response = await client.execute(action, { id });
			await response.body?.cancel();
			expect(daemon.requests.at(-1)?.path).toBe(path);
		}

		const before = daemon.requests.length;
		for (const id of ["a/b", "a\\b", "..", ".", "", "a b", "a%2Fb", "a\tb", "x".repeat(129)]) {
			const error = clientError(await rejectionOf(client.execute("designSystem", { id })));
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.status).toBe(400);
		}
		expect(daemon.requests).toHaveLength(before);
	});

	it("routes a prompt-template detail through its surface and id", async () => {
		const daemon = startDaemon(() =>
			Response.json({ promptTemplate: { id: "photo-1", surface: "image", prompt: "A soft studio portrait" } }),
		);
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const detail = await client.request("promptTemplate", { surface: "image", id: "photo-1" });
		expect(daemon.requests[0]?.path).toBe("/api/prompt-templates/image/photo-1");
		expect(detail.promptTemplate.prompt).toBe("A soft studio portrait");

		await client.request("promptTemplates");
		expect(daemon.requests[1]?.path).toBe("/api/prompt-templates");

		const before = daemon.requests.length;
		for (const options of [{ id: "photo-1" }, { surface: "audio", id: "photo-1" }, { surface: "image", id: "a/b" }]) {
			const error = clientError(await rejectionOf(client.execute("promptTemplate", options as never)));
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.status).toBe(400);
		}
		expect(daemon.requests).toHaveLength(before);
	});

	it("narrows previewUrl to the proxy file route and drops daemon scope metadata", async () => {
		const daemon = startDaemon(() =>
			Response.json({
				url: "http://127.0.0.1:7456/api/projects/p1/preview/SCOPE/index.html",
				file: "index.html",
				csp: "sandbox allow-scripts allow-forms",
				iframeSandbox: "allow-scripts allow-forms",
				opaqueOrigin: true,
				expiresAt: 123,
				scope: "SCOPE",
				previewUrl: "leak",
			}),
		);
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const preview = await client.request("previewUrl", { id: "p1" });
		expect(preview).toEqual({
			url: "/api/open-design/projects/p1/files/index.html/preview",
			file: "index.html",
		});
		expect(JSON.stringify(preview)).not.toContain("SCOPE");

		const nested = startDaemon(() => Response.json({ file: "pages/landing page.html" }));
		const nestedClient = new OpenDesignClient({ daemonUrl: nested.url });
		expect(await nestedClient.request("previewUrl", { id: "p1" })).toEqual({
			url: "/api/open-design/projects/p1/files/pages%2Flanding%20page.html/preview",
			file: "pages/landing page.html",
		});

		const unsafe = startDaemon(() => Response.json({ file: "../secret.html" }));
		const unsafeClient = new OpenDesignClient({ daemonUrl: unsafe.url });
		const error = clientError(await rejectionOf(unsafeClient.request("previewUrl", { id: "p1" })));
		expect(error.code).toBe("INVALID_RESPONSE");
		expect(error.status).toBe(502);
	});

	it("requires query.projectId for the live-artifact actions before any daemon call", async () => {
		const daemon = startDaemon(request => Response.json({ path: request.path, search: request.search }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const before = daemon.requests.length;
		for (const action of ["liveArtifacts", "liveArtifactPreview", "refreshLiveArtifact"] as const) {
			const error = clientError(await rejectionOf(client.execute(action, { id: "a1" } as never)));
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.status).toBe(400);
		}
		expect(daemon.requests).toHaveLength(before);

		await client.request("liveArtifacts", { query: { projectId: "p1" } });
		expect(daemon.requests.at(-1)?.path).toBe("/api/live-artifacts");
		expect(daemon.requests.at(-1)?.search).toBe("?projectId=p1");
	});

	it("accepts author-chosen skill ids while project ids keep the strict grammar", async () => {
		const daemon = startDaemon(request => Response.json({ id: request.path }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const accepted: Array<[string, string, string]> = [
			["skill", "Alpha Skill", "/api/skills/Alpha%20Skill"],
			["skill", "设计技能", `/api/skills/${encodeURIComponent("设计技能")}`],
			["skill", "x".repeat(300), `/api/skills/${"x".repeat(300)}`],
			["skillExample", "设计技能:preview", `/api/skills/${encodeURIComponent("设计技能:preview")}/example`],
		];
		for (const [action, id, path] of accepted) {
			const response = await client.execute(action as "skill" | "skillExample", { id });
			await response.body?.cancel();
			expect(daemon.requests.at(-1)?.path).toBe(path);
		}

		const before = daemon.requests.length;
		for (const id of ["a/b", "a\\b", "a%2Fb", "a\tb", " lead", "trail ", "", ".", "x".repeat(513)]) {
			const error = clientError(await rejectionOf(client.execute("skill", { id } as never)));
			expect(error.code).toBe("BAD_REQUEST");
		}
		const project = clientError(await rejectionOf(client.execute("project", { id: "Alpha Skill" })));
		expect(project.code).toBe("BAD_REQUEST");
		expect(daemon.requests).toHaveLength(before);
	});

	it("bounds success JSON and cancels the reader", async () => {
		let produced = 0;
		let cancelled = false;
		const bounded = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			bodyTextLimit: 128,
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							produced++;
							controller.enqueue(new Uint8Array(64).fill(0x20));
						},
						cancel() {
							cancelled = true;
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
		});
		const boundedError = clientError(await rejectionOf(bounded.request("projects")));
		expect(boundedError.code).toBe("INVALID_RESPONSE");
		expect(boundedError.message).toContain("exceeds");
		expect(produced).toBeLessThanOrEqual(4);
		expect(cancelled).toBe(true);

		// The same cap applies to a streaming daemon answer, not just the transport shim.
		const chunks = [0, 1, 2].map(() => new Uint8Array(200).fill(0x20));
		const daemon = startDaemon(() => {
			let index = 0;
			return new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						const chunk = chunks[index++];
						if (chunk === undefined) controller.close();
						else controller.enqueue(chunk);
					},
				}),
				{ headers: { "content-type": "application/json" } },
			);
		});
		const streamed = new OpenDesignClient({ daemonUrl: daemon.url, bodyTextLimit: 256 });
		const status = await streamed.status();
		expect(status.reachable).toBe(false);
		expect(status.errorCode).toBe("INVALID_RESPONSE");
	});

	it("bounds error bodies, redacts paths and refuses spoofed transport codes", async () => {
		let produced = 0;
		let cancelled = false;
		const bounded = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							produced++;
							controller.enqueue(new Uint8Array(128 * 1024));
						},
						cancel() {
							cancelled = true;
						},
					}),
					{ status: 500 },
				),
		});
		const oversized = clientError(await rejectionOf(bounded.request("projects")));
		expect(oversized.code).toBe("DAEMON_ERROR");
		expect(oversized.message.length).toBeLessThanOrEqual(300);
		expect(produced).toBeLessThanOrEqual(2);
		expect(cancelled).toBe(true);

		const daemon = startDaemon(request => {
			if (request.path === "/api/runs/r1") {
				return Response.json(
					{ error: "FORBIDDEN", message: "Team owns '/home/u/My Projects/x.html'" },
					{ status: 403 },
				);
			}
			return Response.json({ error: { code: "TIMEOUT", message: "timed out remotely" } }, { status: 400 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const refused = clientError(await rejectionOf(client.request("run", { id: "r1" })));
		expect(refused.code).toBe("FORBIDDEN");
		expect(refused.status).toBe(403);
		expect(refused.message).toContain("Team owns");
		expect(refused.message).not.toContain("/home");
		expect(refused.message).not.toContain("My Projects");

		// A daemon body cannot impersonate the client's transport-only categories.
		const spoofed = clientError(await rejectionOf(client.request("projects")));
		expect(spoofed.code).toBe("BAD_REQUEST");
		expect(spoofed.status).toBe(400);
	});

	it("maps caller aborts to typed timeouts and marks write outcomes unknown", async () => {
		let calls = 0;
		const client = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: (_input, init) => {
				calls++;
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
						once: true,
					});
				});
			},
		});

		const read = new AbortController();
		const readPending = client.request("projects", { signal: read.signal });
		read.abort();
		const aborted = clientError(await rejectionOf(readPending));
		expect(aborted.code).toBe("TIMEOUT");
		expect(aborted.status).toBe(408);
		expect(aborted.outcomeUnknown).toBeUndefined();

		const write = new AbortController();
		const writePending = client.request("createProject", { body: { name: "Demo" }, signal: write.signal });
		write.abort();
		const abortedWrite = clientError(await rejectionOf(writePending));
		expect(abortedWrite.code).toBe("TIMEOUT");
		expect(abortedWrite.outcomeUnknown).toBe(true);
		expect(calls).toBe(2);
	});

	it("flags a timed-out non-idempotent write as an unknown outcome", async () => {
		let calls = 0;
		const client = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			timeoutMs: 20,
			fetch: (_input, init) => {
				calls++;
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")), {
						once: true,
					});
				});
			},
		});
		const timedOut = clientError(await rejectionOf(client.request("createProject", { body: { name: "Demo" } })));
		expect(timedOut.code).toBe("TIMEOUT");
		expect(timedOut.outcomeUnknown).toBe(true);
		// A write is never replayed automatically.
		expect(calls).toBe(1);
	});

	it("marks a write whose response body is cut as an unknown outcome", async () => {
		const cut = (failure: unknown) =>
			new OpenDesignClient({
				daemonUrl: "http://127.0.0.1:7456",
				fetch: async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"project":'));
								controller.error(failure);
							},
						}),
						{ status: 200 },
					),
			});

		const abortedWrite = clientError(
			await rejectionOf(
				cut(new DOMException("The operation was aborted", "AbortError")).request("createProject", {
					body: { name: "Demo" },
				}),
			),
		);
		expect(abortedWrite.code).toBe("TIMEOUT");
		expect(abortedWrite.status).toBe(408);
		expect(abortedWrite.outcomeUnknown).toBe(true);

		const abortedRead = clientError(
			await rejectionOf(cut(new DOMException("The operation was aborted", "AbortError")).request("projects")),
		);
		expect(abortedRead.code).toBe("TIMEOUT");
		expect(abortedRead.outcomeUnknown).toBeUndefined();

		const brokenWrite = clientError(
			await rejectionOf(cut(new TypeError("terminated")).request("deleteProject", { id: "p1" })),
		);
		expect(brokenWrite.code).toBe("INVALID_RESPONSE");
		expect(brokenWrite.outcomeUnknown).toBe(true);

		const brokenRead = clientError(await rejectionOf(cut(new TypeError("terminated")).request("projects")));
		expect(brokenRead.code).toBe("INVALID_RESPONSE");
		expect(brokenRead.outcomeUnknown).toBeUndefined();
	});

	it("retries a read once and never replays a write", async () => {
		let reads = 0;
		const flaky = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: async () => {
				reads++;
				if (reads === 1) throw new TypeError("connection reset");
				return Response.json({ projects: [] });
			},
		});
		expect((await flaky.request("projects")).projects).toEqual([]);
		expect(reads).toBe(2);

		let writes = 0;
		const write = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: async () => {
				writes++;
				throw new TypeError("connection reset");
			},
		});
		const unreachable = clientError(await rejectionOf(write.request("createProject", { body: { name: "Demo" } })));
		expect(unreachable.code).toBe("UNREACHABLE");
		expect(writes).toBe(1);
	});

	it("forwards a stable critique request id and the daemon's reasoning field", async () => {
		const daemon = startDaemon(() => Response.json({ runId: "r1" }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const body = {
			clientRequestId: "critique-request-7",
			effort: "high",
			fileName: 'a"b.html',
			message: "tighten the hierarchy",
		};

		await client.request("critique", { id: "p1", body });
		await client.request("critique", { id: "p1", body });

		for (const request of daemon.requests) {
			const sent = JSON.parse(request.body) as Record<string, unknown>;
			expect(sent.clientRequestId).toBe("critique-request-7");
			expect(sent.reasoning).toBe("high");
			expect(sent).not.toHaveProperty("effort");
			expect(String(sent.message)).toContain(JSON.stringify('a"b.html'));
		}
	});

	it("rejects a colon project id while keeping colon catalog ids valid", async () => {
		let calls = 0;
		const client = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: async () => {
				calls++;
				return Response.json({ project: { id: "unused", name: "Demo" } });
			},
		});
		const error = clientError(await rejectionOf(client.request("createProject", { body: { id: "a:b" } })));
		expect(error.code).toBe("BAD_REQUEST");
		expect(calls).toBe(0);
	});

	it("applies the ZIP ceiling to a caller-provided FormData and rejects invalid tokens", async () => {
		let calls = 0;
		const client = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			fetch: async () => {
				calls++;
				return Response.json({});
			},
		});
		const form = new FormData();
		form.set("file", new Blob([], { type: "application/zip" }), "empty.zip");
		const empty = clientError(await rejectionOf(client.request("importClaudeDesign", { body: form })));
		expect(empty.code).toBe("BAD_REQUEST");
		expect(empty.status).toBe(400);

		const invalid = new OpenDesignClient({
			daemonUrl: "http://127.0.0.1:7456",
			token: "秘密",
			fetch: async () => {
				calls++;
				return Response.json({});
			},
		});
		expect(invalid.hasToken).toBe(false);
		const status = await invalid.status();
		expect(status.errorCode).toBe("BAD_REQUEST");
		expect(calls).toBe(0);
	});
});
