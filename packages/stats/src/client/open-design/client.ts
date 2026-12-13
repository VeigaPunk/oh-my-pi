import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";
import { clearOdPreviewScopes } from "./invalidate";
import {
	OPEN_DESIGN_SESSION_PATH,
	OPEN_DESIGN_TOKEN_HEADER,
	OPEN_DESIGN_TOKEN_STALE_HEADER,
	STATS_ACTION_HEADER,
} from "../../open-design-protocol";

export type { OpenDesignRequestOptions as OdRequestOptions } from "@oh-my-pi/open-design/browser";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface OdSessionStore {
	/** This page's write token, fetched once per dashboard server process. */
	token(): Promise<string>;
	/** Drop the cached token; an expected token avoids clearing a newer concurrent mint. */
	clear(expected?: string): void;
}

/** Write-token cache. The token is minted per stats-server process, so a
 * restart invalidates it; {@link OdSessionStore.clear} makes it re-fetchable. */
export function createOdSessionStore(fetchImpl: Fetch, sessionUrl = OPEN_DESIGN_SESSION_PATH): OdSessionStore {
	let cached: Promise<string> | null = null;
	let cachedValue: string | null = null;
	return {
		token() {
			// A rejected fetch is never cached: the dashboard may have been
			// restarting, and the next write must ask again instead of failing
			// forever with the first error.
			if (cached) return cached;
			const pending = fetchImpl(sessionUrl, { cache: "no-store" }).then(async res => {
				const body: unknown = res.ok ? await res.json() : null;
				if (body && typeof body === "object" && "token" in body && typeof body.token === "string") {
					cachedValue = body.token;
					return body.token;
				}
				throw new Error(
					"Open Design changes are only available when the dashboard is opened on this machine (localhost).",
				);
			});
			pending.catch(() => {
				if (cached === pending) cached = null;
			});
			cached = pending;
			return pending;
		},
		clear(expected) {
			if (expected !== undefined && cachedValue !== null && cachedValue !== expected) return;
			cached = null;
			cachedValue = null;
		},
	};
}

const sessionListeners = new Set<(writable: boolean) => void>();

/**
 * Follow write-token outcomes. The page's read-only notice is decided at
 * mount; a write that later obtains (or fails to obtain) a token is a fresh
 * answer, so a dashboard that came back clears the notice without a reload.
 */
export function onOdSessionChange(listener: (writable: boolean) => void): () => void {
	sessionListeners.add(listener);
	return () => sessionListeners.delete(listener);
}

/**
 * Send a write with the session token, retrying once with a fresh token when
 * the dashboard says the token is stale: a page opened before a stats-server
 * restart holds a token the new process never issued, and must recover without
 * a reload. The dashboard refuses such a write before it reaches the daemon, so
 * the retry cannot repeat work. Any other refusal, including the daemon's own
 * 403, is returned untouched.
 */
export function createOdTokenFetch(
	fetchImpl: Fetch,
	session: OdSessionStore,
	onToken?: (obtained: boolean) => void,
): Fetch {
	return async (input, init) => {
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" || method === "HEAD") return fetchImpl(input, init);
		const headers = new Headers(init?.headers);
		headers.set(STATS_ACTION_HEADER, "1");
		const waitForToken = async (known?: string) => {
			if (known !== undefined) return known;
			const pending = session.token();
			const signal = init?.signal;
			if (!signal) return pending;
			if (signal.aborted) throw signal.reason;
			const { promise, reject } = Promise.withResolvers<never>();
			const abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			try {
				return await Promise.race([pending, promise]);
			} finally {
				signal.removeEventListener("abort", abort);
			}
		};
		const attempt = async (knownToken?: string) => {
			let token: string;
			try {
				token = await waitForToken(knownToken);
			} catch (error) {
				try {
					onToken?.(false);
				} catch {
					// Observers cannot prevent the write from reaching the transport.
				}
				throw error;
			}
			try {
				onToken?.(true);
			} catch {
				// Observers cannot prevent the write from reaching the transport.
			}
			headers.set(OPEN_DESIGN_TOKEN_HEADER, token);
			const response = await fetchImpl(input, { ...init, headers });
			return { response, token };
		};
		const stale = (response: Response) =>
			response.status === 403 && response.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER) === "1";
		const firstAttempt = await attempt();
		const first = firstAttempt.response;
		if (!stale(first)) return first;
		// The dashboard refused before the daemon saw the write, so nothing was
		// done; drop its body and retry with a fresh token.
		void first.body?.cancel().catch(() => {});
		session.clear(firstAttempt.token);
		// A stale token means another stats-server process answered: scopes minted by
		// the old one are dead, so held previews must be replaced now, not at expiry.
		clearOdPreviewScopes();
		let freshToken: string;
		try {
			freshToken = await waitForToken();
		} catch (error) {
			if (init?.signal?.aborted) throw error;
			// Only failure to obtain a fresh token falls back to the original refusal.
			// Abort and transport failures from the retry itself propagate unchanged.
			return new Response(null, {
				status: first.status,
				statusText: first.statusText,
				headers: first.headers,
			});
		}
		const retried = await attempt(freshToken);
		if (stale(retried.response)) {
			session.clear(retried.token);
			clearOdPreviewScopes();
		}
		return retried.response;
	};
}

const session = createOdSessionStore((input, init) => fetch(input, init));

/** Whether this page may make Open Design writes; resolves `false` instead of throwing. */
export function canWriteOpenDesign(): Promise<boolean> {
	return session.token().then(
		() => true,
		() => false,
	);
}

/**
 * The dashboard's Open Design proxy client. Writes (including preview-scope
 * minting) carry the dashboard's action header, which forces a CORS preflight
 * the server never approves, plus the per-page session token. Reads, and the
 * iframe loads of scoped previews, carry neither.
 */
export const odClient = createOpenDesignBrowserClient({
	fetch: createOdTokenFetch(
		(input, init) => fetch(input, init),
		session,
		obtained => {
			for (const listener of sessionListeners) {
				try {
					listener(obtained);
				} catch {
					// A view listener must not change another view's write outcome.
				}
			}
		},
	),
});
