/**
 * Typed failure shared by the Open Design client, router, adapters and stream helpers.
 *
 * Kept in its own browser-safe module so `stream.ts` and `export-policy.ts` can throw it without
 * pulling in the Bun-side client (which uses `Buffer` and node-only adapters).
 */

import type { OpenDesignErrorCode } from "./contract";

/** Typed daemon failure: transport (`UNREACHABLE`/`TIMEOUT`), request rejection, or a bad response. */
export class OpenDesignError extends Error {
	readonly code: OpenDesignErrorCode;
	/** HTTP status from the daemon or proxy; `0` when the request never got a response. */
	readonly status: number;
	/** A non-idempotent write may have committed before its response was lost; do not blindly retry it. */
	readonly outcomeUnknown?: boolean;

	constructor(code: OpenDesignErrorCode, message: string, status: number, options: { outcomeUnknown?: boolean } = {}) {
		super(message);
		this.name = "OpenDesignError";
		this.code = code;
		this.status = status;
		if (options.outcomeUnknown === true) this.outcomeUnknown = true;
	}
}
