import { createOpenDesignBrowserClient } from "@oh-my-pi/open-design/browser";

export type { OpenDesignRequestOptions as OdRequestOptions } from "@oh-my-pi/open-design/browser";

/**
 * The dashboard's Open Design proxy client. Writes carry the dashboard's
 * action header: it forces a CORS preflight the stats server never approves,
 * so a cross-site page cannot trigger them.
 */
export const odClient = createOpenDesignBrowserClient({
	fetch: (input, init) => {
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" || method === "HEAD") return fetch(input, init);
		const headers = new Headers(init?.headers);
		headers.set("X-Omp-Stats-Action", "1");
		return fetch(input, { ...init, headers });
	},
});
