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
 */

import { readOpenDesignEvents } from "./browser";
import type { Plugin } from "./catalog";
import { OpenDesignError } from "./client";

/**
 * Consume one plugin installation event stream up to its terminal event.
 *
 * Progress events are drained and ignored, so large installs can report
 * phases without buffering anything. A terminal `error` event raises
 * {@link OpenDesignError} `DAEMON_ERROR` with the daemon-reported message; a
 * stream that ends without a terminal event, or whose terminal `success`
 * payload has no plugin, raises `INVALID_RESPONSE`. Response headers and raw
 * event bodies are never embedded in errors, so daemon auth material cannot
 * leak through this path.
 */
export async function readPluginInstall(response: Response): Promise<Plugin> {
	if (!response.ok) {
		throw new OpenDesignError("DAEMON_ERROR", `plugin install failed with HTTP ${response.status}`, response.status);
	}
	if (!response.body) {
		throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream has no body", 502);
	}

	// A body that fails mid-stream is a truncated install: report it as an
	// invalid response, but let a caller-initiated abort surface unchanged.
	try {
		for await (const event of readOpenDesignEvents(response)) {
			const payload = parseEventData(event.data);
			const kind = typeof payload?.kind === "string" ? payload.kind : event.event;

			if (kind === "success") {
				const plugin = payload?.plugin;
				if (isPlugin(plugin)) return plugin;
				throw new OpenDesignError("INVALID_RESPONSE", "plugin install success event carried no plugin", 502);
			}
			if (kind === "error") {
				const message =
					typeof payload?.message === "string" && payload.message.trim().length > 0
						? payload.message
						: "plugin install failed";
				throw new OpenDesignError("DAEMON_ERROR", message, 502);
			}
			// Progress and unknown events are informational; malformed payloads are ignored.
		}
	} catch (error) {
		if (error instanceof OpenDesignError || isAbortError(error)) throw error;
		throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream ended unexpectedly", 502);
	}

	throw new OpenDesignError("INVALID_RESPONSE", "plugin install stream ended before the install finished", 502);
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

/** Whether a stream read failed because the caller cancelled it. */
function isAbortError(error: unknown): boolean {
	if (error === null || typeof error !== "object" || !("name" in error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}
