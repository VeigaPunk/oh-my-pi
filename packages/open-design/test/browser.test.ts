import { describe, expect, it } from "bun:test";
import {
	createOpenDesignBrowserClient,
	OpenDesignBrowserError,
	type OpenDesignBrowserFetch,
	type OpenDesignServerSentEvent,
} from "../src/browser";

interface RecordedRequest {
	url: string;
	init: RequestInit;
}

function fakeFetch(respond: (request: RecordedRequest) => Response | Promise<Response>): {
	requests: RecordedRequest[];
	fetch: OpenDesignBrowserFetch;
} {
	const requests: RecordedRequest[] = [];
	return {
		requests,
		fetch: async (url, init) => {
			const request = { url, init: init ?? {} };
			requests.push(request);
			return respond(request);
		},
	};
}

function thrownBy(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected the callback to throw");
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

function browserError(error: unknown): OpenDesignBrowserError {
	expect(error).toBeInstanceOf(OpenDesignBrowserError);
	return error as OpenDesignBrowserError;
}

describe("createOpenDesignBrowserClient", () => {
	it("builds encoded proxy URLs for allowlisted actions", () => {
		const client = createOpenDesignBrowserClient();
		expect(client.url("projects")).toBe("/api/open-design/projects");
		expect(
			client.url("filePreview", {
				id: "proj 1",
				name: "nested/hero image.png",
				query: { v: "2", since: "" },
			}),
		).toBe("/api/open-design/projects/proj%201/files/nested%2Fhero%20image.png/preview?v=2&since=");

		const absolute = createOpenDesignBrowserClient({ baseUrl: "http://localhost:9000/api/open-design///" });
		expect(absolute.url("run", { id: "run/1" })).toBe("http://localhost:9000/api/open-design/runs/run%2F1");

		const missing = browserError(thrownBy(() => client.url("project")));
		expect(missing.code).toBe("BAD_REQUEST");
		expect(missing.action).toBe("project");
		expect(() => client.url("project", { id: ".." })).toThrow(OpenDesignBrowserError);

		expect(client.url("promptTemplate", { surface: "video", id: "clip-1" })).toBe(
			"/api/open-design/prompt-templates/video/clip-1",
		);
		const badSurface = browserError(thrownBy(() => client.url("promptTemplate", { surface: "audio", id: "x" })));
		expect(badSurface.code).toBe("BAD_REQUEST");
		expect(badSurface.action).toBe("promptTemplate");
	});

	it("parses JSON responses and dispatches per-action methods", async () => {
		const { fetch, requests } = fakeFetch(() => Response.json({ projects: [{ id: "p1", name: "Demo" }] }));
		const client = createOpenDesignBrowserClient({ fetch });

		const result = await client.projects();
		expect(result.projects[0]?.id).toBe("p1");
		expect(requests[0]?.url).toBe("/api/open-design/projects");
		expect(requests[0]?.init.method).toBe("GET");
	});

	it("serializes JSON bodies and forwards zip uploads as blobs", async () => {
		const { fetch, requests } = fakeFetch(() => Response.json({ project: { id: "p1" }, conversationId: "c1" }));
		const client = createOpenDesignBrowserClient({ fetch });

		await client.createProject({ body: { name: "Demo" } });
		expect(requests[0]?.url).toBe("/api/open-design/projects");
		expect(requests[0]?.init.method).toBe("POST");
		expect(new Headers(requests[0]?.init.headers).get("content-type")).toBe("application/json");
		expect(requests[0]?.init.body).toBe('{"name":"Demo"}');

		const zip = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], { type: "application/zip" });
		await client.importClaudeDesign({ body: zip });
		expect(requests[1]?.url).toBe("/api/open-design/import/claude-design");
		expect(requests[1]?.init.body).toBe(zip);
		expect(new Headers(requests[1]?.init.headers).get("content-type")).toBe("application/zip");
	});

	it("rejects a nonconforming 204 for a JSON action", async () => {
		const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
		const client = createOpenDesignBrowserClient({ fetch });

		const error = browserError(await rejectionOf(client.deleteProject({ id: "p1" })));
		expect(error.code).toBe("INVALID_RESPONSE");
		expect(error.status).toBe(204);
		expect(error.action).toBe("deleteProject");
	});

	it("returns raw download responses untouched", async () => {
		const { fetch, requests } = fakeFetch(
			() =>
				new Response("<html>preview</html>", {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-disposition": 'inline; filename="preview.html"',
						"content-security-policy": "sandbox allow-scripts",
					},
				}),
		);
		const client = createOpenDesignBrowserClient({ fetch });

		const response = await client.exportProject({ id: "p1", body: { format: "html" } });
		expect(requests[0]?.url).toBe("/api/open-design/projects/p1/export");
		expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(response.headers.get("content-disposition")).toBe('inline; filename="preview.html"');
		expect(response.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(await response.text()).toBe("<html>preview</html>");
	});

	it("maps proxy failures to typed errors without wrapping status into transport failures", async () => {
		const cases = [
			[400, "BAD_REQUEST"],
			[401, "UNAUTHORIZED"],
			[402, "PAYMENT_REQUIRED"],
			[403, "FORBIDDEN"],
			[404, "NOT_FOUND"],
			[500, "DAEMON_ERROR"],
		] as const;
		for (const [status, code] of cases) {
			const { fetch } = fakeFetch(() => Response.json({ message: `status ${status}` }, { status }));
			const client = createOpenDesignBrowserClient({ fetch });
			const error = browserError(await rejectionOf(client.projects()));
			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
			expect(error.action).toBe("projects");
			expect(error.message).toContain(`status ${status}`);
		}
	});

	it("maps the daemon's payment-required code to PAYMENT_REQUIRED whatever the status", async () => {
		for (const code of ["PAYMENT_REQUIRED", "PROVIDER_PAYMENT_REQUIRED"]) {
			const { fetch } = fakeFetch(() => Response.json({ error: { code, message: "top up" } }, { status: 400 }));
			const error = browserError(await rejectionOf(createOpenDesignBrowserClient({ fetch }).projects()));
			expect(error.code).toBe("PAYMENT_REQUIRED");
			expect(error.status).toBe(400);
		}
	});

	it("carries outcomeUnknown from proxy error envelopes", async () => {
		const cases: Array<[payload: unknown, expected: boolean | undefined]> = [
			[{ error: { code: "TIMEOUT", message: "write timed out", outcomeUnknown: true } }, true],
			[{ code: "TIMEOUT", message: "write timed out", outcomeUnknown: true }, true],
			[{ error: { code: "TIMEOUT", message: "write timed out" }, outcomeUnknown: true }, true],
			[{ error: { code: "TIMEOUT", message: "write timed out" } }, undefined],
			[{ error: { code: "TIMEOUT", message: "write timed out", outcomeUnknown: false } }, undefined],
		];
		for (const [payload, expected] of cases) {
			const { fetch } = fakeFetch(() => Response.json(payload, { status: 408 }));
			const error = browserError(await rejectionOf(createOpenDesignBrowserClient({ fetch }).projects()));
			expect(error.code).toBe("TIMEOUT");
			expect(error.status).toBe(408);
			expect(error.outcomeUnknown).toBe(expected);
		}
	});

	it("distinguishes invalid success bodies from unreachable transports", async () => {
		const invalid = fakeFetch(() => new Response("not json", { headers: { "content-type": "text/html" } }));
		const invalidError = browserError(
			await rejectionOf(createOpenDesignBrowserClient({ fetch: invalid.fetch }).projects()),
		);
		expect(invalidError.code).toBe("INVALID_RESPONSE");
		expect(invalidError.status).toBe(200);

		const unreachable = fakeFetch(() => {
			throw new TypeError("connection refused");
		});
		const transportError = browserError(
			await rejectionOf(createOpenDesignBrowserClient({ fetch: unreachable.fetch }).projects()),
		);
		expect(transportError.code).toBe("UNREACHABLE");
		expect(transportError.status).toBe(0);
	});

	it("truncates oversized success bodies and cancels the stream", async () => {
		const encoder = new TextEncoder();
		let cancelled = false;
		let pulls = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls++ < 2) controller.enqueue(encoder.encode('{"projects":[{"id":"p1"}]}'));
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const { fetch } = fakeFetch(() => new Response(stream, { headers: { "content-type": "application/json" } }));
		const client = createOpenDesignBrowserClient({ fetch, bodyTextLimit: 12 });

		const error = browserError(await rejectionOf(client.projects()));
		expect(error.code).toBe("INVALID_RESPONSE");
		expect(error.status).toBe(200);
		expect(error.action).toBe("projects");
		expect(cancelled).toBe(true);
	});

	it("bounds oversized error bodies and cancels the stream", async () => {
		const encoder = new TextEncoder();
		let cancelled = false;
		let pulls = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls++ < 2) controller.enqueue(encoder.encode("x".repeat(64)));
				else controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const { fetch } = fakeFetch(() => new Response(stream, { status: 500 }));
		const client = createOpenDesignBrowserClient({ fetch, errorBodyLimit: 32 });

		const error = browserError(await rejectionOf(client.projects()));
		expect(error.code).toBe("DAEMON_ERROR");
		expect(error.status).toBe(500);
		expect(error.action).toBe("projects");
		expect(error.message).toBe(`Open Design projects failed: ${"x".repeat(32)}`);
		expect(error.detail).toBe("x".repeat(32));
		expect(cancelled).toBe(true);
	});

	it("decodes SSE records across CRLF and multibyte chunk boundaries", async () => {
		const encoder = new TextEncoder();
		// Split both inside a CRLF pair and inside the UTF-8 bytes of "好":
		// the decoder must hold partial sequences until the next chunk.
		const first = encoder.encode("id: 7\r\nevent: progress\r\ndata: first\r");
		const rest = encoder.encode("\ndata: 你好\r\n\r\n: keepalive\r\nevent: done\r\ndata: bye\r\n\r\ndata: bare\n\n");
		const chunks = [first, rest.slice(0, 11), rest.slice(11)];
		const { fetch, requests } = fakeFetch(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							for (const chunk of chunks) controller.enqueue(chunk);
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const client = createOpenDesignBrowserClient({ fetch });

		const events: OpenDesignServerSentEvent[] = [];
		for await (const event of client.events("run 1")) events.push(event);

		expect(events).toEqual([
			{ event: "progress", data: "first\n你好", id: "7" },
			{ event: "done", data: "bye" },
			{ event: "message", data: "bare" },
		]);
		expect(requests[0]?.url).toBe("/api/open-design/runs/run%201/events");
		expect(requests[0]?.init.method).toBe("GET");
	});
});
