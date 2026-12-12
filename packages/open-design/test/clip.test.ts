/**
 * `POST /clip` adapter: brand-name mapping and project-create idempotency, against a fake daemon.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignClient, OpenDesignError } from "../src/client";

interface DaemonRequest {
	method: string;
	path: string;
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
			const request: DaemonRequest = {
				method: raw.method,
				path: new URL(raw.url).pathname,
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

function jsonBody(request: DaemonRequest | undefined): Record<string, unknown> {
	return JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
}

const PAGE = {
	url: "https://example.com/article",
	title: "Example article",
	html: "<h1>captured</h1>",
};

describe("clip adapter", () => {
	it("sends the target's brand name as the brand description", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/brands") {
				return Response.json({ id: "brand-1", projectId: "p1" });
			}
			if (request.method === "POST" && request.path === "/api/brands/brand-1/extract-from-html") {
				return Response.json({ brand: { id: "brand-1", name: "Acme" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const named = await client.request("clip", {
			body: { ...PAGE, target: { asBrand: true, newProjectName: "Acme" } },
		});
		expect(named.brand?.name).toBe("Acme");
		expect(jsonBody(daemon.requests[0])).toEqual({ url: "https://example.com/article", description: "Acme" });

		// Without a name the page title is the description, as before.
		await client.request("clip", { body: { ...PAGE, target: { asBrand: true } } });
		expect(jsonBody(daemon.requests[2]).description).toBe("Example article");

		// The daemon's brand routes take `html` only: the selection and the screenshot never reach them.
		const extract = jsonBody(daemon.requests[1]);
		expect(Object.keys(extract).sort()).toEqual(["baseUrl", "html"]);
	});

	it("creates the clip's project under the caller's idempotency key", async () => {
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/projects") {
				return Response.json({ project: { id: "clip-key-1", name: "Example article" } });
			}
			if (request.method === "POST" && request.path === "/api/projects/clip-key-1/files") {
				return Response.json({ file: { name: "index.html" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		const response = await client.request("clip", {
			body: { ...PAGE, clientRequestId: "clip-key-1", target: {} },
		});
		expect(response.project?.id).toBe("clip-key-1");
		expect(jsonBody(daemon.requests[0]).id).toBe("clip-key-1");

		const upload = daemon.requests.find(request => request.path.endsWith("/files"));
		expect(upload?.body).toContain('name="index.html"');
	});

	it("adopts the project a retried clip already created instead of failing", async () => {
		let creates = 0;
		const daemon = startDaemon(request => {
			if (request.method === "POST" && request.path === "/api/projects") {
				creates += 1;
				return creates === 1
					? Response.json({ project: { id: "clip-key-2", name: "Example article" } })
					: Response.json(
							{ error: { code: "BAD_REQUEST", message: "UNIQUE constraint failed: projects.id" } },
							{ status: 400 },
						);
			}
			if (request.method === "GET" && request.path === "/api/projects/clip-key-2") {
				return Response.json({ project: { id: "clip-key-2", name: "Example article" } });
			}
			if (request.method === "GET" && request.path === "/api/projects/clip-key-2/files") {
				return Response.json({ files: [{ name: "index.html", kind: "html", size: 10 }] });
			}
			if (request.method === "POST" && request.path === "/api/projects/clip-key-2/files") {
				return Response.json({ file: { name: "clip.html" } });
			}
			return new Response(`unexpected ${request.method} ${request.path}`, { status: 500 });
		});
		const client = new OpenDesignClient({ daemonUrl: daemon.url });
		const body = { ...PAGE, clientRequestId: "clip-key-2", target: {} };

		expect((await client.request("clip", { body })).project?.id).toBe("clip-key-2");
		const retry = await client.request("clip", { body });
		expect(retry.project?.id).toBe("clip-key-2");

		// The retry resumed in the first attempt's project: no second project, no clobbered entry file.
		const uploads = daemon.requests.filter(request => request.path.endsWith("/files") && request.method === "POST");
		expect(uploads).toHaveLength(2);
		expect(uploads[1]?.body).toContain('name="clip.html"');
		expect(uploads[1]?.body).not.toContain('name="index.html"');
		expect(daemon.requests.filter(request => request.path === "/api/projects")).toHaveLength(2);
	});

	it("refuses an unsafe clientRequestId before any daemon call", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const client = new OpenDesignClient({ daemonUrl: daemon.url });

		for (const clientRequestId of ["../evil", "a/b", "a:b", "x".repeat(129)]) {
			const error = clientError(
				await rejectionOf(
					client.request("clip", { body: { ...PAGE, clientRequestId, target: { newProjectName: "Acme" } } }),
				),
			);
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.status).toBe(400);
		}
		expect(daemon.requests).toHaveLength(0);
	});
});
