/**
 * Minted preview capabilities for multi-file project previews.
 *
 * A sandboxed `<iframe>` has an opaque origin: it sends no `Origin`, no `Authorization` and no
 * custom headers, so it cannot satisfy any of the proxy's request rules. A project preview also
 * needs its sibling assets (`styles.css`, images), which the allowlisted proxy cannot address one
 * file at a time. A scope is the capability that makes both work: one unguessable token, bound to
 * one project, valid for a short window, resolving any project-relative path read-only.
 *
 * Scopes live in the router's memory only: they die with the process, never touch the daemon, and
 * are evicted least-recently-used at a fixed cap so a long-running host cannot accumulate them.
 */

import { PREVIEW_SCOPE_TTL_MS } from "./contract";

/** 32 random bytes as base64url: 43 characters, URL- and path-segment-safe. */
export const PREVIEW_SCOPE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Live scopes per router instance. */
export const PREVIEW_SCOPE_LIMIT = 256;

/** Project-relative path a scope may resolve: relative, no traversal, no separators of the wrong kind. */
export function isSafePreviewPath(path: string): boolean {
	if (path.length === 0 || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return false;
	return path.split("/").every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

/** One live capability. */
export interface PreviewScopeEntry {
	/** Project every path under this scope resolves against. */
	readonly projectId: string;
	/** Whoever minted it (a relay bearer, for example); revoking that owner drops the scope. */
	readonly owner?: string;
	/** Epoch ms when the scope stops authorizing. */
	readonly expiresAt: number;
	/** Last resolution, for least-recently-used eviction. */
	lastUsedAt: number;
}

export interface PreviewScopeStoreOptions {
	ttlMs?: number;
	limit?: number;
	/** Clock, injected so expiry is testable without waiting. */
	now?: () => number;
}

export class PreviewScopeStore {
	readonly #scopes = new Map<string, PreviewScopeEntry>();
	readonly #ttlMs: number;
	readonly #limit: number;
	readonly #now: () => number;

	constructor(options: PreviewScopeStoreOptions = {}) {
		this.#ttlMs = options.ttlMs ?? PREVIEW_SCOPE_TTL_MS;
		this.#limit = options.limit ?? PREVIEW_SCOPE_LIMIT;
		this.#now = options.now ?? Date.now;
	}

	/** Live scope count, for tests and diagnostics. */
	get size(): number {
		return this.#scopes.size;
	}

	/** Mint a scope for one project, optionally tied to an owner that can revoke it early. */
	mint(projectId: string, owner?: string): { scope: string; expiresAt: number } {
		const now = this.#now();
		this.#sweep(now);
		while (this.#scopes.size >= this.#limit) {
			const oldest = this.#scopes.keys().next();
			if (oldest.done === true) break;
			this.#scopes.delete(oldest.value);
		}
		const scope = randomScope();
		const expiresAt = now + this.#ttlMs;
		this.#scopes.set(scope, { projectId, ...(owner ? { owner } : {}), expiresAt, lastUsedAt: now });
		return { scope, expiresAt };
	}

	/** The project a live scope authorizes, or undefined for an unknown or expired one. */
	resolve(scope: string): PreviewScopeEntry | undefined {
		const entry = this.#scopes.get(scope);
		if (!entry) return undefined;
		const now = this.#now();
		if (entry.expiresAt <= now) {
			this.#scopes.delete(scope);
			return undefined;
		}
		// Re-insert to keep Map order equal to recency, which is what eviction relies on.
		entry.lastUsedAt = now;
		this.#scopes.delete(scope);
		this.#scopes.set(scope, entry);
		return entry;
	}

	/** Drop every live scope minted by `owner`; a revoked credential must not keep its previews alive. */
	revokeOwner(owner: string): number {
		let removed = 0;
		for (const [scope, entry] of this.#scopes) {
			if (entry.owner !== owner) continue;
			this.#scopes.delete(scope);
			removed++;
		}
		return removed;
	}

	#sweep(now: number): void {
		for (const [scope, entry] of this.#scopes) {
			if (entry.expiresAt <= now) this.#scopes.delete(scope);
		}
	}
}

/** 32 random bytes, base64url without padding. */
function randomScope(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Buffer.from(bytes).toString("base64url");
}
