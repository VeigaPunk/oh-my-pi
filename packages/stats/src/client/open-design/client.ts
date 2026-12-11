import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";

export type { OpenDesignRequestOptions as OdRequestOptions } from "@oh-my-pi/open-design/browser";

const SESSION_ENDPOINT = "/api/open-design/session";
const TOKEN_HEADER = "X-Omp-OpenDesign-Token";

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
			cached ??= fetchImpl(sessionUrl, { cache: "no-store" }).then(async res => {
				const body: unknown = res.ok ? await res.json() : null;
				if (body && typeof body === "object" && "token" in body && typeof body.token === "string")
					return body.token;
				throw new Error(
					"Open Design changes are only available when the dashboard is opened on this machine (localhost).",
				);
			});
			return cached;
		},
		clear() {
			cached = null;
		},
	};
}

/**
 * Send a write with the session token, retrying once with a fresh token when
 * the dashboard refuses it: a page opened before a stats-server restart holds
 * a token the new process never issued, and must recover without a reload.
 */
export function createOdTokenFetch(fetchImpl: Fetch, session: OdSessionStore): Fetch {
	return async (input, init) => {
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" || method === "HEAD") return fetchImpl(input, init);
		const headers = new Headers(init?.headers);
		headers.set("X-Omp-Stats-Action", "1");
		const attempt = async () => {
			headers.set(TOKEN_HEADER, await session.token());
			return fetchImpl(input, { ...init, headers });
		};
		const first = await attempt();
		if (first.status !== 403) return first;
		session.clear();
		let retried: Response;
		try {
			retried = await attempt();
		} catch {
			// No fresh token (for example the page is no longer on loopback): the
			// original refusal describes the failure better than a token-fetch error.
			return first;
		}
		if (retried.status === 403) session.clear();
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
	fetch: createOdTokenFetch((input, init) => fetch(input, init), session),
});
