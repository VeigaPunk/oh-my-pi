/**
 * Plugin installation result reader for the Open Design proxy.
 *
 * `POST /plugins/install` answers with a server-sent event stream instead of a
 * JSON body. Progress events are informational; the daemon closes the stream
 * with exactly one terminal event: `success` carrying the installed plugin, or
 * `error` carrying a message. Pinned OD `apps/daemon/src/server.ts`
 * (`installOrUpgradePlugin`) names each event after its `kind` and writes the
 * event object as JSON; `apps/daemon/src/plugins/installer.ts` (`InstallEvent`)
 * defines `{ kind: "progress" | "success" | "error", … }`.
 *
 * A daemon that never sends its terminal event would park the install forever,
 * so the stream carries an idle deadline. Non-2xx bodies and terminal messages
 * are sanitized like the client's `daemonError`: bounded, path-redacted and
 * length-capped before they reach a user.
 */

import { DAEMON_ERROR_BODY_LIMIT, isAbortError, readResponseText } from "./body";
import { readOpenDesignEvents, type OpenDesignServerSentEvent } from "./browser";
import type { Plugin } from "./catalog";
import { OpenDesignError } from "./client";
import { redactPaths } from "./validation";

/** Longest silence tolerated between install events before the stream is abandoned. */
export const PLUGIN_INSTALL_IDLE_TIMEOUT_MS = 120_000;

/** Cap on a daemon message after sanitizing; longer messages keep a prefix and an ellipsis. */
const MESSAGE_LIMIT = 300;

export interface ReadPluginInstallOptions {
	/** Longest silence tolerated between install events; defaults to {@link PLUGIN_INSTALL_IDLE_TIMEOUT_MS}. */
	idleTimeoutMs?: number;
}

/**
 * Consume one plugin installation event stream up to its terminal event.
 *
 * Progress events are drained and ignored, so large installs can report
 * phases without buffering anything. A terminal `error` event raises
 * {@link OpenDesignError} `DAEMON_ERROR` with the daemon-reported message,
 * sanitized of paths and control characters; a non-2xx answer is reduced to
 * the same typed error after reading at most 64 KiB of its body; a stream that
 * stays idle past `idleTimeoutMs` raises `TIMEOUT`/408 and has its body
 * cancelled. A stream that ends without a terminal event, or whose terminal
 * `success` payload has no plugin, raises `INVALID_RESPONSE`. Response headers
 * and raw event bodies are never embedded in errors, so daemon auth material
 * cannot leak through this path.
 */
export async function readPluginInstall(response: Response, options: ReadPluginInstallOptions = {}): Promise<Plugin> {
	if (!response.ok) throw await installFailure(response);
	if (!response.body) {
		throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream has no body", 502);
	}

	const idleTimeoutMs = options.idleTimeoutMs ?? PLUGIN_INSTALL_IDLE_TIMEOUT_MS;
	const stream = guardInstallBody(response.body);
	const iterator = readOpenDesignEvents(new Response(stream.body))[Symbol.asyncIterator]();

	// A body that fails mid-stream is a truncated install: report it as an
	// invalid response, but let a caller-initiated abort surface unchanged.
	try {
		for (;;) {
			const result = await nextInstallEvent(iterator, idleTimeoutMs, stream.fail);
			if (result.done === true) break;
			const payload = parseEventData(result.value.data);
			const kind = typeof payload?.kind === "string" ? payload.kind : result.value.event;

			if (kind === "success") {
				const plugin = payload?.plugin;
				if (isPlugin(plugin)) return plugin;
				throw new OpenDesignError("INVALID_RESPONSE", "plugin install success event carried no plugin", 502);
			}
			if (kind === "error") {
				const message = sanitizeMessage(typeof payload?.message === "string" ? payload.message : "");
				throw new OpenDesignError("DAEMON_ERROR", message || "plugin install failed", 502);
			}
			// Progress and unknown events are informational; malformed payloads are ignored.
		}
	} catch (error) {
		if (error instanceof OpenDesignError || isAbortError(error)) throw error;
		throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream ended unexpectedly", 502);
	} finally {
		// Stop the generator (and cancel the guarded body) on every exit, including a terminal event.
		await iterator.return?.(undefined);
	}

	throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream ended before the install finished", 502);
}

/**
 * Await the next install event under the idle deadline.
 *
 * A quiet stream parks the generator inside `reader.read()`, and `return()` alone cannot
 * interrupt that read (async-generator requests queue behind it). Failing the guarded body
 * rejects the read and cancels the daemon stream first; `return()` then settles the generator
 * and runs its own reader cleanup.
 */
async function nextInstallEvent(
	iterator: AsyncIterator<OpenDesignServerSentEvent, void, undefined>,
	idleTimeoutMs: number,
	fail: (reason: unknown) => void,
): Promise<IteratorResult<OpenDesignServerSentEvent, void>> {
	const idle = new OpenDesignError("TIMEOUT", "plugin install stream went idle", 408);
	const { promise: timeout, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(idle), idleTimeoutMs);
	try {
		const pending = iterator.next();
		// After a timeout the parked read still settles; keep its rejection handled.
		pending.catch(() => {});
		return await Promise.race([pending, timeout]);
	} catch (error) {
		if (error !== idle) throw error;
		fail(idle);
		await iterator.return?.(undefined);
		throw idle;
	} finally {
		clearTimeout(timer);
	}
}

interface GuardedInstallBody {
	/** Replacement body consumed by the SSE reader. */
	body: ReadableStream<Uint8Array>;
	/** Fail the parked body read, cancelling the daemon stream. */
	fail(reason: unknown): void;
}

/**
 * Wrap the install body in a stream the idle deadline can fail.
 *
 * `readOpenDesignEvents` owns the only reader on the daemon body, so without a handle on the
 * source a stalled read could never be cancelled. The passthrough respects backpressure: one
 * chunk is buffered, and the next source read only starts when the SSE reader asks for data.
 */
function guardInstallBody(source: ReadableStream<Uint8Array>): GuardedInstallBody {
	const reader = source.getReader();
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const body = new ReadableStream<Uint8Array>({
		start(target) {
			controller = target;
		},
		async pull(target) {
			try {
				const { done, value } = await reader.read();
				if (done) target.close();
				else target.enqueue(value);
			} catch (error) {
				target.error(error);
			}
		},
		cancel(reason) {
			return reader.cancel(reason).catch(() => {});
		},
	});
	return {
		body,
		fail(reason) {
			// Cancel first so a pending source read resolves; erroring the passthrough unblocks
			// the generator's `reader.read()` with the idle timeout.
			void reader.cancel(reason).catch(() => {});
			controller?.error(reason);
		},
	};
}

/** Map a non-2xx install response to `DAEMON_ERROR`, consuming (or cancelling) its body. */
async function installFailure(response: Response): Promise<OpenDesignError> {
	const fallback = `plugin install failed with HTTP ${response.status}`;
	let message: string | undefined;
	try {
		const text = await readResponseText(response, { limit: DAEMON_ERROR_BODY_LIMIT, truncate: true });
		message = parseFailureMessage(text);
	} catch {
		// The body may already be gone; the status alone still identifies the failure.
	}
	return new OpenDesignError("DAEMON_ERROR", sanitizeMessage(message ?? "") || fallback, response.status);
}

/** Reduce a daemon error body to its message, mirroring the client's `daemonError` envelopes. */
function parseFailureMessage(text: string): string | undefined {
	if (text.trim().length === 0) return undefined;
	let payload: unknown;
	try {
		payload = JSON.parse(text) as unknown;
	} catch {
		// Not JSON: the body itself is the daemon's message.
		return text;
	}
	if (typeof payload === "string") return payload.length > 0 ? payload : undefined;
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
	const fields = payload as Record<string, unknown>;
	const error = fields.error;
	if (typeof error === "string" && error.length > 0) {
		// Flat `{ error: "CODE", message }` envelope keeps the detail; `{ error: "text" }` is the text.
		return typeof fields.message === "string" && fields.message.length > 0 ? fields.message : error;
	}
	if (error !== null && typeof error === "object") {
		const nested = error as Record<string, unknown>;
		if (typeof nested.message === "string" && nested.message.length > 0) return nested.message;
		return undefined;
	}
	if (typeof fields.message === "string" && fields.message.length > 0) return fields.message;
	return undefined;
}

/**
 * Reduce a daemon message to a bounded, path-free single line safe to show a user.
 *
 * Bodies are already read within a 64 KiB cap and event data within the SSE line cap, so
 * redaction runs on a bounded string; a path anywhere in it is still caught before the cap.
 */
function sanitizeMessage(message: string): string {
	const text = redactPaths(message)
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 3)}...` : text;
}

/** Parse one SSE `data:` payload, treating non-object or invalid JSON as absent. */
function parseEventData(data: string): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return undefined;
	}
	// JSON object shape is checked above; fields stay `unknown` until validated.
	return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
}

/** Narrow the daemon's installed-plugin record to the proxy's {@link Plugin}. */
function isPlugin(value: unknown): value is Plugin {
	if (value === null || typeof value !== "object" || !("id" in value)) return false;
	return typeof value.id === "string" && value.id.length > 0;
}
