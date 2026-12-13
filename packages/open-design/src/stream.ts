/**
 * Bounded readers for download and preview bodies.
 *
 * Every byte-counting consumer (the agent tool, the CLI, the stats dashboard, the relay extension)
 * reads through these two helpers so one shared policy decides when a body is too large. The module
 * is browser-safe: no Node builtins, so browser code imports it through
 * `@oh-my-pi/open-design/stream` (or the package root).
 *
 * Over-limit and abort both cancel the reader, so a stalled or hostile daemon cannot keep the
 * connection alive after the caller has given up.
 */

import { OpenDesignError } from "./errors";

/** Human-readable byte count for limits and errors. */
export function formatByteLimit(limit: number): string {
	if (limit >= 1024 * 1024 && limit % (1024 * 1024) === 0) return `${limit / (1024 * 1024)} MiB`;
	if (limit >= 1024 && limit % 1024 === 0) return `${limit / 1024} KiB`;
	return `${limit} bytes`;
}

function assertLimit(limit: number): void {
	if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
		throw new OpenDesignError("BAD_REQUEST", "Open Design body limit must be a non-negative byte count", 400);
	}
}

function abortedError(): OpenDesignError {
	return new OpenDesignError("TIMEOUT", "Open Design response body was aborted", 408);
}

function isAbortError(error: unknown): boolean {
	if (error === null || typeof error !== "object" || !("name" in error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}

/**
 * Pump `body` through `write`, cancelling the reader once `limit` bytes arrived or the signal aborts.
 * Returns the number of bytes handed to `write`.
 */
async function pumpBody(
	body: ReadableStream<Uint8Array>,
	limit: number,
	signal: AbortSignal | undefined,
	write: (chunk: Uint8Array) => Promise<void>,
): Promise<number> {
	assertLimit(limit);
	const reader = body.getReader();
	let total = 0;
	try {
		for (;;) {
			if (signal?.aborted) throw abortedError();
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;
			total += value.byteLength;
			if (total > limit) {
				throw new OpenDesignError(
					"INVALID_RESPONSE",
					`Open Design response body exceeds ${formatByteLimit(limit)}`,
					502,
				);
			}
			await write(value);
		}
		if (signal?.aborted) throw abortedError();
		return total;
	} catch (error) {
		await reader.cancel().catch(() => {});
		if (error instanceof OpenDesignError) throw error;
		if (isAbortError(error) || signal?.aborted) throw abortedError();
		throw new OpenDesignError("INVALID_RESPONSE", "Open Design response body could not be read", 502);
	} finally {
		reader.releaseLock();
	}
}

/**
 * Read a whole body into one byte array, refusing more than `limit` bytes.
 *
 * Throws {@link OpenDesignError} `INVALID_RESPONSE` (502) past the limit and `TIMEOUT` (408) when the
 * signal aborts; both paths cancel the underlying stream first.
 */
export async function readBoundedBody(
	body: ReadableStream<Uint8Array>,
	limit: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	const total = await pumpBody(body, limit, signal, async chunk => {
		chunks.push(chunk);
	});
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Stream a body into `write`, refusing more than `limit` bytes.
 *
 * Same cancellation and error semantics as {@link readBoundedBody}; resolves to the byte count.
 */
export async function sinkBoundedBody(
	body: ReadableStream<Uint8Array>,
	limit: number,
	write: (chunk: Uint8Array) => Promise<void>,
	signal?: AbortSignal,
): Promise<number> {
	return pumpBody(body, limit, signal, write);
}
