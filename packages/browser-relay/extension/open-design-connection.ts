/** Trust checks for the short-lived relay proxy URL and its scoped preview capabilities. */
import { OPEN_DESIGN_PREFIX } from "@oh-my-pi/open-design/contract";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Accept only the relay's plain-HTTP loopback mount, without credentials, query, or fragment. */
export function trustedOpenDesignBaseUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("omp relay answered openDesign with an invalid base URL");
	}
	const pathname = url.pathname.replace(/\/$/, "");
	if (
		url.protocol !== "http:" ||
		!LOOPBACK_HOSTS.has(url.hostname) ||
		url.username !== "" ||
		url.password !== "" ||
		pathname !== OPEN_DESIGN_PREFIX ||
		url.search !== "" ||
		url.hash !== ""
	) {
		throw new Error("omp relay answered openDesign with an untrusted base URL");
	}
	return url.toString().replace(/\/$/, "");
}

/** Resolve a scoped preview without allowing its capability or executable frame to leave the relay mount. */
export function trustedOpenDesignPreviewUrl(value: string, baseUrl: string): string {
	const base = new URL(trustedOpenDesignBaseUrl(baseUrl));
	const url = new URL(value, base);
	if (
		url.origin !== base.origin ||
		url.username !== "" ||
		url.password !== "" ||
		!url.pathname.startsWith(`${OPEN_DESIGN_PREFIX}/preview/`) ||
		url.search !== "" ||
		url.hash !== ""
	) {
		throw new Error("Open Design returned an untrusted preview URL");
	}
	return url.toString();
}
