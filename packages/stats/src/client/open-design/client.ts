import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";

export type { OpenDesignRequestOptions as OdRequestOptions } from "@oh-my-pi/open-design/browser";

const SESSION_ENDPOINT = "/api/open-design/session";

/**
 * Per-page write token from the stats server. The server hands it out only to
 * a dashboard reached over loopback, so a cross-site page or a remotely served
 * dashboard cannot obtain it. Fetched once; a refusal is remembered rather
 * than retried, and Open Design writes stay unavailable for this page.
 */
let sessionToken: Promise<string> | null = null;

function writeToken(): Promise<string> {
	sessionToken ??= fetch(SESSION_ENDPOINT, { cache: "no-store" }).then(async res => {
		const body: unknown = res.ok ? await res.json() : null;
		if (body && typeof body === "object" && "token" in body && typeof body.token === "string") return body.token;
		throw new Error(
			"Open Design changes are only available when the dashboard is opened on this machine (localhost).",
		);
	});
	return sessionToken;
}

/** Whether this page may make Open Design writes; resolves `false` instead of throwing. */
export function canWriteOpenDesign(): Promise<boolean> {
	return writeToken().then(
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
	fetch: async (input, init) => {
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" || method === "HEAD") return fetch(input, init);
		const headers = new Headers(init?.headers);
		headers.set("X-Omp-Stats-Action", "1");
		headers.set("X-Omp-OpenDesign-Token", await writeToken());
		return fetch(input, { ...init, headers });
	},
});
