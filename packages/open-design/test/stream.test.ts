/**
 * `src/stream.ts`: bounded body reads, cancellation and error mapping against hostile sources.
 */
import { describe, expect, it } from "bun:test";
import { OpenDesignError } from "../src/errors";
import { formatByteLimit, readBoundedBody, sinkBoundedBody } from "../src/stream";

function bytes(...values: number[]): Uint8Array {
	return new Uint8Array(values);
}

/** A stream that queues `chunks` one per pull, then closes; records cancellation. */
function streamOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[index++];
			if (chunk === undefined) controller.close();
			else controller.enqueue(chunk);
		},
		cancel() {
			onCancel?.();
		},
	});
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

function streamError(error: unknown): OpenDesignError {
	expect(error).toBeInstanceOf(OpenDesignError);
	return error as OpenDesignError;
}

describe("readBoundedBody", () => {
	it("returns the exact bytes in order across chunks", async () => {
		const chunks = [bytes(0, 1, 2, 255), bytes(3, 4, 5), bytes(6, 7, 8, 9, 250)];
		const result = await readBoundedBody(streamOf(chunks), 1024);
		expect(result).toEqual(bytes(0, 1, 2, 255, 3, 4, 5, 6, 7, 8, 9, 250));
		expect(result.byteLength).toBe(12);
	});

	it("stops an endless source once it crosses the limit", async () => {
		const chunk = bytes(1, 1, 1, 1);
		let produced = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				produced += 1;
				controller.enqueue(chunk.slice());
			},
			cancel() {
				cancelled = true;
			},
		});

		const error = streamError(await rejectionOf(readBoundedBody(body, 8)));
		expect({ code: error.code, status: error.status }).toEqual({ code: "INVALID_RESPONSE", status: 502 });
		expect(cancelled).toBe(true);
		// Three 4-byte chunks cross 8 bytes; a runaway pump would keep counting.
		expect(produced).toBeGreaterThan(2);
		expect(produced).toBeLessThanOrEqual(8);
	});

	it("maps an abort after the first chunk to TIMEOUT and cancels the source", async () => {
		const abort = new AbortController();
		let cancelled = false;
		let produced = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				produced += 1;
				controller.enqueue(bytes(7));
				abort.abort();
			},
			cancel() {
				cancelled = true;
			},
		});

		const error = streamError(await rejectionOf(readBoundedBody(body, 1024, abort.signal)));
		expect({ code: error.code, status: error.status }).toEqual({ code: "TIMEOUT", status: 408 });
		expect(cancelled).toBe(true);
		// At most one chunk was handed over plus the stream's idle read-ahead.
		expect(produced).toBeLessThanOrEqual(2);
	});

	it("maps an already-aborted signal to TIMEOUT without reading", async () => {
		const abort = new AbortController();
		abort.abort();
		let cancelled = false;
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(bytes(1));
			},
			cancel() {
				cancelled = true;
			},
		});

		const error = streamError(await rejectionOf(readBoundedBody(body, 1024, abort.signal)));
		expect({ code: error.code, status: error.status }).toEqual({ code: "TIMEOUT", status: 408 });
		expect(cancelled).toBe(true);
		expect(pulled).toBe(0);
	});

	it("maps a throwing pull to INVALID_RESPONSE", async () => {
		const body = new ReadableStream<Uint8Array>({
			pull() {
				throw new Error("boom");
			},
		});
		const error = streamError(await rejectionOf(readBoundedBody(body, 1024)));
		expect({ code: error.code, status: error.status }).toEqual({ code: "INVALID_RESPONSE", status: 502 });
	});
});

describe("sinkBoundedBody", () => {
	it("writes every chunk in order and resolves to the total byte count", async () => {
		const chunks = [bytes(1, 2), bytes(3, 4, 5), bytes(6)];
		const written: Uint8Array[] = [];
		const total = await sinkBoundedBody(streamOf(chunks), 16, async chunk => {
			written.push(chunk.slice());
		});
		expect(written).toEqual(chunks);
		expect(total).toBe(6);
	});

	it("rejects over the limit without writing the offending chunk", async () => {
		const chunks = [bytes(1, 1, 1, 1), bytes(2, 2, 2, 2), bytes(3, 3, 3, 3)];
		const written: Uint8Array[] = [];
		const error = streamError(
			await rejectionOf(
				sinkBoundedBody(streamOf(chunks), 8, async chunk => {
					written.push(chunk.slice());
				}),
			),
		);
		expect({ code: error.code, status: error.status }).toEqual({ code: "INVALID_RESPONSE", status: 502 });
		expect(written).toEqual(chunks.slice(0, 2));
	});
});

describe("formatByteLimit", () => {
	it("renders binary units", () => {
		expect(formatByteLimit(1024 * 1024)).toBe("1 MiB");
		expect(formatByteLimit(64 * 1024)).toBe("64 KiB");
		expect(formatByteLimit(512)).toBe("512 bytes");
	});
});

describe("limit validation", () => {
	it("rejects non-finite and negative limits with BAD_REQUEST", async () => {
		for (const limit of [Number.POSITIVE_INFINITY, Number.NaN, -1]) {
			const error = streamError(await rejectionOf(readBoundedBody(streamOf([bytes(1)]), limit)));
			expect({ code: error.code, status: error.status }).toEqual({ code: "BAD_REQUEST", status: 400 });
		}

		const error = streamError(await rejectionOf(sinkBoundedBody(streamOf([bytes(1)]), -1, async () => {})));
		expect({ code: error.code, status: error.status }).toEqual({ code: "BAD_REQUEST", status: 400 });
	});
});
