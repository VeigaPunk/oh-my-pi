/**
 * Bounded response-body reads for the server-side client and its adapters.
 *
 * `response.json()`/`response.text()` have no size bound, so a large or hostile daemon response
 * (or an oversized success payload on `status`, `previewUrl`, media and clip) could grow the
 * process without limit. Every decoded body goes through {@link readResponseText}, which cancels
 * the reader at the cap. Error bodies use the same reader with `truncate`, keeping the historical
 * "first 64 KiB" behaviour without failing the error path.
 */

import { OpenDesignError } from "./errors";
import { formatByteLimit } from "./stream";

/** Decoded success bodies are capped at 64 MiB (the bound CONTRACT.md documents). */
export const BODY_TEXT_LIMIT = 64 * 1024 * 1024;

/** Daemon error bodies are bounded before parsing or sanitizing. */
export const DAEMON_ERROR_BODY_LIMIT = 64 * 1024;

export interface BoundedTextOptions {
	/** Caller cancellation; an abort is reported as `TIMEOUT`/408. */
	signal?: AbortSignal;
	/** Character budget; defaults to {@link BODY_TEXT_LIMIT}. */
	limit?: number;
	/** A non-idempotent write may have committed before its body was lost; carry that to the error. */
	outcomeUnknown?: boolean;
	/** Return the prefix at the cap instead of throwing; used for daemon error bodies. */
	truncate?: boolean;
}

/**
 * Read a response body as text within `limit`, cancelling the reader as soon as the cap is crossed.
 *
 * Over-limit throws `INVALID_RESPONSE` (or returns the truncated prefix with `truncate`), an abort
 * throws `TIMEOUT`, and an unreadable body throws `INVALID_RESPONSE`; every path cancels the stream.
 */
export async function readResponseText(response: Response, options: BoundedTextOptions = {}): Promise<string> {
	const limit = options.limit ?? BODY_TEXT_LIMIT;
	const reader = response.body?.getReader();
	if (reader === undefined) return "";
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (value) {
				text += decoder.decode(value, { stream: true });
				if (text.length > limit) {
					await reader.cancel().catch(() => {});
					if (options.truncate === true) return text.slice(0, limit);
					throw new OpenDesignError(
						"INVALID_RESPONSE",
						`Open Design response body exceeds ${formatByteLimit(limit)}`,
						502,
						{ outcomeUnknown: options.outcomeUnknown },
					);
				}
			}
			if (done) return text + decoder.decode();
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		if (error instanceof OpenDesignError) throw error;
		if (isAbortError(error) || options.signal?.aborted) {
			throw new OpenDesignError("TIMEOUT", "Open Design response body was aborted", 408, {
				outcomeUnknown: options.outcomeUnknown,
			});
		}
		// An undecodable upstream body is a proxy-side 502, not the daemon's own answer.
		throw new OpenDesignError("INVALID_RESPONSE", "Open Design response body could not be read", 502, {
			outcomeUnknown: options.outcomeUnknown,
		});
	}
}

/** Whether a stream read failed because the caller or a deadline cancelled it. */
export function isAbortError(error: unknown): boolean {
	if (error === null || typeof error !== "object" || !("name" in error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}
