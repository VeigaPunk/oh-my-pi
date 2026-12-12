import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";

export type { OpenDesignRequestOptions as OdRequestOptions } from "@oh-my-pi/open-design/browser";

const SESSION_ENDPOINT = "/api/open-design/session";
const TOKEN_HEADER = "X-Omp-OpenDesign-Token";
/**
 * Set by the dashboard on the 403 it answers when the page's write token is
 * the only thing wrong (the stats server restarted while the page stayed
 * open). A 403 without it is the daemon's own refusal and is never replayed.
 */
const TOKEN_STALE_HEADER = "X-Omp-OpenDesign-Token-Stale";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface OdSessionStore {
	/** This page's write token, fetched once per dashboard server process. */
	token(): Promise<string>;
	/** Drop the cached token so the next write fetches a fresh one. */
	clear(): void;
}

/** Write-token cache. The token is minted per stats-server process, so a
 * restart invalidates it; {@link OdSessionStore.clear} makes it re-fetchable. */
export function createOdSessionStore(fetchImpl: Fetch, sessionUrl = SESSION_ENDPOINT): OdSessionStore {
	let cached: Promise<string> | null = null;
	return {
		token() {
			// A rejected fetch is never cached: the dashboard may have been
			// restarting, and the next write must ask again instead of failing
			// forever with the first error.
			if (cached) return cached;
			const pending = fetchImpl(sessionUrl, { cache: "no-store" }).then(async res => {
				const body: unknown = res.ok ? await res.json() : null;
				if (body && typeof body === "object" && "token" in body && typeof body.token === "string")
					return body.token;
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
		clear() {
			cached = null;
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
		headers.set("X-Omp-Stats-Action", "1");
		const attempt = async () => {
			let token: string;
			try {
				token = await session.token();
			} catch (error) {
				onToken?.(false);
				throw error;
			}
			onToken?.(true);
			headers.set(TOKEN_HEADER, token);
			return fetchImpl(input, { ...init, headers });
		};
		const stale = (response: Response) => response.status === 403 && response.headers.get(TOKEN_STALE_HEADER) === "1";
		const first = await attempt();
		if (!stale(first)) return first;
		// The dashboard refused before the daemon saw the write, so nothing was
		// done; drop its body and retry with a fresh token.
		void first.body?.cancel().catch(() => {});
		session.clear();
		let retried: Response;
		try {
			retried = await attempt();
		} catch {
			// No fresh token (for example the page is no longer on loopback): the
			// original refusal is still the better answer, but its body is gone.
			return new Response(null, { status: first.status, statusText: first.statusText });
		}
		if (stale(retried)) session.clear();
		return retried;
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
			for (const listener of sessionListeners) listener(obtained);
		},
	),
});
