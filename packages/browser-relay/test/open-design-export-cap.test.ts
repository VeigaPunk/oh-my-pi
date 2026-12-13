/**
 * The panel's Open Design gateway must bound previews and exports by the shared byte limits while streaming: the
 * relay strips `Content-Length` from proxied replies, so a counting read (`readBoundedBody`) is the only cap. These
 * tests stub `fetch` with chunked bodies that never allocate the whole body, and assert the reader cancels the
 * stream once the limit is crossed.
 */
import { afterEach, expect, it } from "bun:test";
import { OpenDesignError } from "@oh-my-pi/open-design/errors";
import { createOpenDesignGateway } from "../extension/panel/open-design-gateway";
import type { WorkerClient } from "../extension/panel/worker-client";

const originalFetch = globalThis.fetch;
const MIB = 1024 * 1024;

const MOUNT = "/api/open-design";
const PREVIEW_URL_PATH = `${MOUNT}/projects/p1/preview-url`;
const PREVIEW_FILE_PATH = `${MOUNT}/projects/p1/files/design.pdf/preview`;
const EXPORT_PATH = `${MOUNT}/projects/p1/export`;

/** The relay mount's credential; the gateway forwards it as a bearer, never in the URL. */
function credentialWorker(): WorkerClient {
	return {
		request: async (op: string) => {
			if (op !== "openDesign") throw new Error(`Unexpected worker request: ${op}`);
			return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: "ephemeral-test-value" };
		},
	} as unknown as WorkerClient;
}

afterEach(() => {
	Reflect.set(globalThis, "fetch", originalFetch);
});

interface ChunkedBodyOptions {
	/** Size of the one buffer every pull enqueues, so no body-sized allocation happens in the test. */
	readonly chunkBytes: number;
	/** Chunks to serve before closing; an over-limit reader cancels long before this. */
	readonly chunkCount: number;
	readonly onPull?: () => void;
	readonly onCancel?: () => void;
}

/** A chunked response body made of shared-buffer pulls, with pull and cancel observable. */
function chunkedBody(options: ChunkedBodyOptions): ReadableStream<Uint8Array> {
	const chunk = new Uint8Array(options.chunkBytes);
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			options.onPull?.();
			if (sent >= options.chunkCount) {
				controller.close();
				return;
			}
			sent++;
			controller.enqueue(chunk);
		},
		cancel() {
			options.onCancel?.();
		},
	});
}

/** Replace `fetch` with a pathname router; an unrouted request fails the test loudly. Returns fetched paths. */
function stubFetch(routes: Record<string, () => Response>): string[] {
	const seen: string[] = [];
	Reflect.set(globalThis, "fetch", async (input: string | URL | Request) => {
		const pathname = new URL(String(input)).pathname;
		seen.push(pathname);
		const respond = routes[pathname];
		if (respond === undefined) throw new Error(`unexpected fetch: ${pathname}`);
		return respond();
	});
	return seen;
}

/** The rejection reason, failing the test if the call resolves instead. */
async function rejectionReason(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected the call to reject");
		},
		reason => reason,
	);
}

/** Narrow the rejection reason to the shared typed error; anything else fails with its own text. */
function expectOpenDesignError(error: unknown): OpenDesignError {
	if (!(error instanceof OpenDesignError)) throw new Error(`expected an OpenDesignError, got ${String(error)}`);
	return error;
}

it("caps a chunked preview at the 100 MiB document budget", async () => {
	let pulls = 0;
	let cancelled = false;
	let previewResponse: Response | undefined;
	const seen = stubFetch({
		[PREVIEW_URL_PATH]: () => Response.json({ url: "/api/projects/p1/raw/design.pdf", file: "design.pdf" }),
		[PREVIEW_FILE_PATH]: () => {
			previewResponse = new Response(
				chunkedBody({
					chunkBytes: MIB,
					chunkCount: 1_000,
					onPull: () => pulls++,
					onCancel: () => {
						cancelled = true;
					},
				}),
				// No content-length: the relay re-streams the body and strips the daemon's header.
				{ headers: { "content-type": "application/pdf" } },
			);
			return previewResponse;
		},
	});
	const gateway = await createOpenDesignGateway(credentialWorker());
	const error = expectOpenDesignError(await rejectionReason(gateway.preview("p1")));
	expect(error.message).toContain("100 MiB");
	expect(seen).toEqual([PREVIEW_URL_PATH, PREVIEW_FILE_PATH]);
	expect(cancelled).toBe(true);
	// 100 one-MiB chunks fit the budget; the 101st trips it, so only the refill pull after it can overshoot.
	expect(pulls).toBeLessThanOrEqual(103);
	expect(previewResponse?.headers.get("content-length")).toBeNull();
});

it("caps a chunked export at the same 100 MiB document budget", async () => {
	let pulls = 0;
	let cancelled = false;
	const seen = stubFetch({
		[EXPORT_PATH]: () =>
			new Response(
				chunkedBody({
					chunkBytes: MIB,
					chunkCount: 1_000,
					onPull: () => pulls++,
					onCancel: () => {
						cancelled = true;
					},
				}),
				{
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-disposition": 'attachment; filename="design.html"',
					},
				},
			),
	});
	const gateway = await createOpenDesignGateway(credentialWorker());
	const error = expectOpenDesignError(await rejectionReason(gateway.exportProject("p1", "html")));
	expect(error.message).toContain("100 MiB");
	expect(error.code).toBe("INVALID_RESPONSE");
	expect(seen).toEqual([EXPORT_PATH]);
	expect(cancelled).toBe(true);
	expect(pulls).toBeLessThanOrEqual(103);
	// `mp4` and `zip` take 1 GiB through exportByteLimit and the same read; html stands in for every 100 MiB
	// document format, so one streamed format covers the counting cap without staging a gigabyte.
});

it("accepts a chunked export under the limit and sizes the blob by counted bytes", async () => {
	const chunkBytes = 1024;
	const chunkCount = 3;
	let contentLength: string | null = "unread";
	const seen = stubFetch({
		[EXPORT_PATH]: () => {
			const response = new Response(chunkedBody({ chunkBytes, chunkCount }), {
				headers: {
					"content-type": "application/pdf",
					"content-disposition": 'attachment; filename="design.pdf"',
				},
			});
			contentLength = response.headers.get("content-length");
			return response;
		},
	});
	const gateway = await createOpenDesignGateway(credentialWorker());
	const download = await gateway.exportProject("p1", "pdf");
	expect(seen).toEqual([EXPORT_PATH]);
	expect(contentLength).toBeNull();
	expect(download.filename).toBe("design.pdf");
	expect(download.blob.size).toBe(chunkBytes * chunkCount);
	expect(download.blob.type).toBe("application/pdf");
});

it("fails an already-aborted export read as a typed timeout", async () => {
	let cancelled = false;
	const seen = stubFetch({
		[EXPORT_PATH]: () =>
			new Response(
				chunkedBody({
					chunkBytes: 1024,
					chunkCount: 3,
					onCancel: () => {
						cancelled = true;
					},
				}),
				{
					headers: {
						"content-type": "application/pdf",
						"content-disposition": 'attachment; filename="design.pdf"',
					},
				},
			),
	});
	const gateway = await createOpenDesignGateway(credentialWorker());
	const controller = new AbortController();
	controller.abort();
	const error = expectOpenDesignError(await rejectionReason(gateway.exportProject("p1", "pdf", controller.signal)));
	expect(error.name).toBe("OpenDesignError");
	expect(error.code).toBe("TIMEOUT");
	expect(seen).toEqual([EXPORT_PATH]);
	expect(cancelled).toBe(true);
});
