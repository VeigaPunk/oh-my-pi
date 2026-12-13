import { describe, expect, it } from "bun:test";
import { OpenDesignError } from "../src/client";
import { readPluginInstall } from "../src/plugin-result";

const encoder = new TextEncoder();

/** Build an SSE response whose body streams the given chunks and then closes. */
function eventStream(chunks: readonly string[], init?: ResponseInit): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		init,
	);
}

async function rejectionOf(promise: Promise<unknown>): Promise<OpenDesignError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(OpenDesignError);
		return error as OpenDesignError;
	}
	throw new Error("expected the promise to reject");
}

describe("readPluginInstall", () => {
	it("drains progress events and returns the terminal plugin", async () => {
		const response = eventStream([
			'event: progress\ndata: {"kind":"progress","message":"downloading"}\n\n',
			'event: success\ndata: {"kind":"success","plugin":{"id":"plugin-1"}}\n\n',
		]);
		const plugin = await readPluginInstall(response);
		expect(plugin.id).toBe("plugin-1");
	});

	it("sanitizes a long path-bearing terminal error message", async () => {
		const message = `/home/secret/workspace/plugins/catalog.json could not be read: ${"x".repeat(10_000)}`;
		const response = eventStream([`event: error\ndata: ${JSON.stringify({ kind: "error", message })}\n\n`]);
		const error = await rejectionOf(readPluginInstall(response));
		expect(error.code).toBe("DAEMON_ERROR");
		expect(error.message.length).toBeLessThanOrEqual(300);
		expect(error.message).toContain("[path]");
		expect(error.message).not.toContain("/home/secret");
	});

	it("parses a daemon error envelope and consumes the non-2xx body", async () => {
		let pulled = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled = true;
					controller.enqueue(
						encoder.encode(
							JSON.stringify({
								error: { code: "plugin-not-found", message: 'No marketplace plugin named "x".' },
							}),
						),
					);
					controller.close();
				},
			}),
			{ status: 404 },
		);
		const error = await rejectionOf(readPluginInstall(response));
		expect(error.code).toBe("DAEMON_ERROR");
		expect(error.status).toBe(404);
		expect(error.message).toBe('No marketplace plugin named "x".');
		expect(pulled).toBe(true);
	});

	it("keeps the generic message when the error body carries none", async () => {
		const error = await rejectionOf(readPluginInstall(new Response(null, { status: 503 })));
		expect(error.code).toBe("DAEMON_ERROR");
		expect(error.status).toBe(503);
		expect(error.message).toBe("plugin install failed with HTTP 503");
	});

	it("times out an idle stream and cancels its body", async () => {
		let cancelled = false;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start() {
					// Never enqueue and never close: only the idle deadline can end this read.
				},
				cancel() {
					cancelled = true;
				},
			}),
		);
		const started = performance.now();
		const error = await rejectionOf(readPluginInstall(response, { idleTimeoutMs: 25 }));
		expect(error.code).toBe("TIMEOUT");
		expect(error.status).toBe(408);
		expect(cancelled).toBe(true);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it("rejects a stream that ends before a terminal event", async () => {
		const response = eventStream(['event: progress\ndata: {"kind":"progress"}\n\n']);
		const error = await rejectionOf(readPluginInstall(response));
		expect(error.code).toBe("INVALID_RESPONSE");
		expect(error.status).toBe(502);
	});
});
