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
			const url = new URL(raw.url);
			const request: DaemonRequest = {
				method: raw.method,
				path: url.pathname,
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

const MANIFEST = "/api/projects/p1/export/manifest";

/** A daemon stub answering the export manifest and serving `/raw/` bytes for `videos`. */
function manifestDaemon(manifest: unknown, videos: Record<string, string> = {}) {
	return startDaemon(request => {
		if (request.path === MANIFEST && request.method === "GET") return Response.json(manifest);
		const prefix = "/api/projects/p1/raw/";
		if (request.path.startsWith(prefix) && request.method === "GET") {
			const body = videos[request.path.slice(prefix.length)];
			return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
		}
		return new Response("unexpected", { status: 500 });
	});
}

function exportVideo(daemonUrl: string, body: unknown = { format: "mp4" }): Promise<Response> {
	return new OpenDesignClient({ daemonUrl }).request("exportProject", { id: "p1", body });
}

describe("POST /projects/:id/export format mp4", () => {
	it("prefers the artifact-role file over an uploaded asset", async () => {
		const daemon = manifestDaemon(
			{
				entryFile: "index.html",
				files: [
					{ name: "assets/stock.mp4", mtime: 1, role: "asset" },
					{ name: "renders/final.mp4", mtime: 9, role: "artifact" },
				],
				artifacts: [],
			},
			{ "renders/final.mp4": "final-video" },
		);
		const response = await exportVideo(daemon.url);
		expect(await response.text()).toBe("final-video");
		expect(daemon.requests.map(request => `${request.method} ${request.path}`)).toEqual([
			`GET ${MANIFEST}`,
			"GET /api/projects/p1/raw/renders/final.mp4",
		]);
	});

	it("prefers a file referenced by an artifact over the newest mtime", async () => {
		const daemon = manifestDaemon(
			{
				files: [
					{ name: "renders/slow.mp4", mtime: 9, role: "asset" },
					{ name: "renders/fast.mp4", mtime: 1, role: "asset" },
				],
				artifacts: [{ file: "renders/fast.mp4", supportingFiles: [] }],
			},
			{ "renders/fast.mp4": "fast-video" },
		);
		const response = await exportVideo(daemon.url);
		expect(await response.text()).toBe("fast-video");
		expect(daemon.requests.at(-1)?.path).toBe("/api/projects/p1/raw/renders/fast.mp4");
	});

	it("falls back to video-kind files when no artifact references them", async () => {
		const daemon = manifestDaemon(
			{
				files: [
					{ name: "renders/asset.mp4", mtime: 9, role: "asset" },
					{ name: "renders/clip.mp4", mtime: 1, role: "asset", kind: "video" },
				],
				artifacts: [],
			},
			{ "renders/clip.mp4": "clip-video" },
		);
		const response = await exportVideo(daemon.url);
		expect(await response.text()).toBe("clip-video");
		expect(daemon.requests.at(-1)?.path).toBe("/api/projects/p1/raw/renders/clip.mp4");
	});

	it("uses the newest mtime across all .mp4 files, matching the extension case-insensitively", async () => {
		const daemon = manifestDaemon(
			{
				files: [
					{ name: "renders/older.MP4", mtime: 3, role: "asset" },
					{ name: "renders/newer.mp4", mtime: 7, role: "asset" },
				],
				artifacts: [],
			},
			{ "renders/newer.mp4": "newer-video" },
		);
		const response = await exportVideo(daemon.url);
		expect(await response.text()).toBe("newer-video");
		expect(daemon.requests.at(-1)?.path).toBe("/api/projects/p1/raw/renders/newer.mp4");
	});

	it("rejects several artifact-role files with no unique mtime and never posts an export", async () => {
		for (const mtime of [undefined, 5]) {
			const daemon = manifestDaemon({
				files: [
					{ name: "renders/one.mp4", role: "artifact", mtime },
					{ name: "renders/two.mp4", role: "artifact", mtime },
				],
				artifacts: [],
			});
			const error = clientError(await rejectionOf(exportVideo(daemon.url)));
			expect(error.code).toBe("BAD_REQUEST");
			expect(error.status).toBe(400);
			expect(error.message).toContain("renders/one.mp4");
			expect(error.message).toContain("renders/two.mp4");
			expect(error.message).toContain("fileName");
			expect(daemon.requests).toHaveLength(1);
			expect(daemon.requests.some(request => request.method === "POST")).toBe(false);
		}
	});

	it("keeps the 404 NOT_FOUND message when the manifest has no .mp4 file", async () => {
		const daemon = manifestDaemon({
			entryFile: "index.html",
			files: [{ name: "index.html", mtime: 1, role: "entry" }],
			artifacts: [],
		});
		const error = clientError(await rejectionOf(exportVideo(daemon.url)));
		expect(error.code).toBe("NOT_FOUND");
		expect(error.status).toBe(404);
		expect(error.message).toContain("no rendered .mp4 file");
		expect(daemon.requests).toHaveLength(1);
	});

	it("rejects a manifest without its files list as an invalid response", async () => {
		const daemon = manifestDaemon({ entryFile: "index.html" });
		const error = clientError(await rejectionOf(exportVideo(daemon.url)));
		expect(error.code).toBe("INVALID_RESPONSE");
		expect(error.status).toBe(502);
		expect(error.message).toContain("files");
	});

	it("rejects non-record file entries and non-project-relative names as invalid responses", async () => {
		for (const manifest of [
			{ files: ["renders/final.mp4"] },
			{ files: [{ name: "/renders/final.mp4" }] },
			{ files: [{ name: "../renders/final.mp4" }] },
			{ files: [], artifacts: [{ file: "renders/a.mp4" }] },
		]) {
			const daemon = manifestDaemon(manifest);
			const error = clientError(await rejectionOf(exportVideo(daemon.url)));
			expect(error.code).toBe("INVALID_RESPONSE");
			expect(error.status).toBe(502);
		}
	});

	it("rejects an explicit non-mp4 fileName without contacting the daemon", async () => {
		const daemon = startDaemon(() => new Response("unexpected", { status: 500 }));
		const error = clientError(await rejectionOf(exportVideo(daemon.url, { format: "mp4", fileName: "a.html" })));
		expect(error.code).toBe("BAD_REQUEST");
		expect(error.status).toBe(400);
		expect(error.message).toContain("a.html");
		expect(daemon.requests).toHaveLength(0);
	});

	it("rewrites a raw 404 into a NOT_FOUND naming the explicit file", async () => {
		const daemon = manifestDaemon({ files: [], artifacts: [] });
		const error = clientError(
			await rejectionOf(exportVideo(daemon.url, { format: "mp4", fileName: "clips/none.mp4" })),
		);
		expect(error.code).toBe("NOT_FOUND");
		expect(error.status).toBe(404);
		expect(error.message).toContain("clips/none.mp4");
		expect(daemon.requests.map(request => `${request.method} ${request.path}`)).toEqual([
			"GET /api/projects/p1/raw/clips/none.mp4",
		]);
	});
});
