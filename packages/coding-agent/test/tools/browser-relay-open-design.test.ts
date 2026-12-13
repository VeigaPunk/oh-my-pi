/**
 * The relay's Open Design mount is authorized by an ephemeral bearer minted to a live extension socket,
 * never by the daemon's own token. These tests pair a fake extension through the real relay server and
 * drive the HTTP mount with raw fetch, so they observe the exact browser-visible contract:
 * - an unpaired request (no token, wrong token) and a foreign Origin are refused, preflight included;
 * - the paired extension reads and writes, and preflight advertises only that exact origin;
 * - the token dies with its socket and with a replacement hello;
 * - a request whose Host is not this loopback relay is refused before any bearer or scope is considered;
 * - preview scopes die with the bearer that minted them, and a router that cannot be built answers 502.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { OPEN_DESIGN_ROUTES } from "@oh-my-pi/open-design/contract";
import { isRecord } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import {
	OPEN_DESIGN_RELAY_AUTH_HEADER,
	OPEN_DESIGN_RELAY_AUTH_VALUE,
	type RelayToExtMessage,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import {
	isOpenDesignStreamPath,
	type RelayServer,
	startRelayServer,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";

/** A Chrome-shaped extension id (`[a-p]{32}`), as the websocket `Origin` carries it. */
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
/** A second installed extension: same shape, not the one this relay paired. */
const OTHER_EXTENSION_ORIGIN = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
const FOREIGN_ORIGIN = "http://evil.example";
const OPEN_DESIGN_PREFIX = "/api/open-design";
/** Not a proxy route: reaching the router's 404 proves the request was authorized without touching the daemon. */
const UNKNOWN_PATH = "/no-such-route";
const BEARER = "f".repeat(48);

type CallResult = Extract<RelayToExtMessage, { t: "callResult" }>;

interface Pairing {
	baseUrl: string;
	token: string;
}

/** An in-process extension socket: records relay→extension messages, and mirrors the server's close hook. */
class FakeExtensionSocket implements RelaySocket {
	readonly messages: RelayToExtMessage[] = [];
	closed = false;
	#onClose: (() => void) | null = null;
	#waiters = new Map<number, (reply: CallResult) => void>();

	send(text: string): void {
		const message = JSON.parse(text) as RelayToExtMessage;
		this.messages.push(message);
		if (message.t !== "callResult") return;
		this.#waiters.get(message.id)?.(message);
		this.#waiters.delete(message.id);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.#onClose?.();
	}

	/** Run `handler` when the relay closes this socket, like the server's websocket close event does. */
	whenClosed(handler: () => void): void {
		this.#onClose = handler;
	}

	callResult(id: number): CallResult | undefined {
		return this.messages.find((msg): msg is CallResult => msg.t === "callResult" && msg.id === id);
	}

	/** Resolves with the relay's answer to call `id`; waits on the real message, never on wall-clock time. */
	waitForCallResult(id: number): Promise<CallResult> {
		const answered = this.callResult(id);
		if (answered) return Promise.resolve(answered);
		const { promise, resolve } = Promise.withResolvers<CallResult>();
		this.#waiters.set(id, resolve);
		return promise;
	}
}

function isPairing(value: unknown): value is Pairing {
	if (typeof value !== "object" || value === null) return false;
	const record = value as { baseUrl?: unknown; token?: unknown };
	return typeof record.baseUrl === "string" && typeof record.token === "string";
}

const relays: RelayServer[] = [];
const extensions: FakeExtensionSocket[] = [];
let callSeq = 0;
/** Restores a global `fetch` replaced by {@link stubDaemonFile}; `afterEach` clears a leak from a failed test. */
let restoreFetch: (() => void) | null = null;

function startRelay(log?: (message: string, data?: Record<string, unknown>) => void): RelayServer {
	const relay = startRelayServer({ port: 0, log });
	relays.push(relay);
	return relay;
}

afterEach(() => {
	restoreFetch?.();
	restoreFetch = null;
	for (const socket of extensions.splice(0)) socket.close();
	for (const relay of relays.splice(0)) relay.stop();
});

/** Connect a fake extension with the origin-named id and say hello, as the `/ext` upgrade + hello do. */
function connectExtension(relay: RelayServer, instanceId = "open-design-pairing"): FakeExtensionSocket {
	const socket = new FakeExtensionSocket();
	socket.whenClosed(() => relay.bridge.extClosed(socket));
	extensions.push(socket);
	relay.bridge.extConnected(socket, EXTENSION_ID);
	relay.bridge.extMessage(
		socket,
		JSON.stringify({
			t: "hello",
			instanceId,
			userAgent: "test",
			browserVersion: "Chrome/151.0.0.0",
			discardedTabsProtocol: 1,
			panelProtocol: 1,
			tabs: [],
			attachedTabIds: [],
		}),
	);
	return socket;
}

/** Ask the paired extension's socket for its Open Design base URL and bearer, then await the answer. */
async function pairExtension(
	relay: RelayServer,
	instanceId = "open-design-pairing",
): Promise<{ socket: FakeExtensionSocket; pairing: Pairing }> {
	const socket = connectExtension(relay, instanceId);
	const id = ++callSeq;
	relay.bridge.extMessage(socket, JSON.stringify({ t: "call", id, call: { op: "openDesign" } }));
	const reply = await socket.waitForCallResult(id);
	const result = reply.result;
	if (!reply.ok || !isPairing(result)) throw new Error("openDesign panel call did not return { baseUrl, token }");
	return { socket, pairing: result };
}

function unpairedBase(relay: RelayServer): string {
	return `http://127.0.0.1:${relay.port}${OPEN_DESIGN_PREFIX}`;
}

/** A scope-addressed preview URL: the capability itself is the authorization, so it carries no headers. */
function scopeUrl(pairing: Pairing, scope: string): string {
	return `${pairing.baseUrl}/preview/${scope}/index.html`;
}

/** Mint a preview scope through the relay mount, as the side panel does, and return its opaque scope. */
async function mintPreviewScope(pairing: Pairing, projectId: string): Promise<string> {
	const response = await fetch(`${pairing.baseUrl}/projects/${projectId}/preview-scope`, {
		method: "POST",
		headers: { origin: EXTENSION_ORIGIN, "content-type": "application/json", ...authorization(pairing.token) },
		body: "{}",
	});
	expect(response.status).toBe(200);
	const minted = (await response.json()) as { scope?: unknown; url?: unknown };
	if (typeof minted.scope !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(minted.scope))
		throw new Error("preview-scope did not return an opaque scope");
	expect(minted.url).toBe(`${OPEN_DESIGN_PREFIX}/preview/${minted.scope}/index.html`);
	return minted.scope;
}

/**
 * Answer the Open Design client's daemon file reads in-process: a scope is minted and stored by the relay
 * itself, so serving it must not depend on a real daemon listening on the loopback default. Every other
 * request (the test's own calls to the relay) passes through to the real transport.
 */
function stubDaemonFile(html: string): void {
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (new URL(url).pathname.includes("/raw/")) {
			return Promise.resolve(new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
		}
		return realFetch(input, init);
	}) as typeof fetch;
	restoreFetch = () => {
		globalThis.fetch = realFetch;
		restoreFetch = null;
	};
}

function authorization(token: string): { authorization: string } {
	return { authorization: `Bearer ${token}` };
}

/** A contract path with its parameters filled in, so the same table drives every route. */
function actionPath(route: { path: string }): string {
	return route.path.replace(/:id\b/g, "project-1").replace(/:name\b/g, "index.html");
}

function expectRejected(response: Response): void {
	expect([401, 403]).toContain(response.status);
	expect(response.headers.get("access-control-allow-origin")).not.toBe("*");
}

describe("browser relay Open Design pairing", () => {
	it("mints a loopback base URL and an opaque bearer for the extension after hello, never logging it", async () => {
		const logs: string[] = [];
		const relay = startRelay((message, data) => {
			logs.push(isRecord(data) ? `${message} ${JSON.stringify(data)}` : message);
		});
		const { pairing } = await pairExtension(relay);

		expect(pairing.baseUrl).toBe(`http://127.0.0.1:${relay.port}${OPEN_DESIGN_PREFIX}`);
		expect(pairing.token).toMatch(/^\S{24,}$/);
		expect(pairing.token === pairing.baseUrl).toBe(false);
		// The daemon's own bearer must never be what a browser surface receives.
		const daemonToken = process.env.OD_API_TOKEN;
		if (daemonToken) expect(pairing.token === daemonToken).toBe(false);
		expect(logs.some(line => line.includes(pairing.token))).toBe(false);

		const response = await fetch(`${pairing.baseUrl}${UNKNOWN_PATH}`, {
			headers: { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) },
		});
		expect(response.status).toBe(404);
	});

	it("marks only its own authentication refusal and makes it readable to the paired extension", async () => {
		const relay = startRelay();
		await pairExtension(relay);
		const url = `${unpairedBase(relay)}${UNKNOWN_PATH}`;
		const response = await fetch(url, {
			headers: { origin: EXTENSION_ORIGIN, ...authorization(BEARER) },
		});
		expect(response.status).toBe(401);
		expect(response.headers.get(OPEN_DESIGN_RELAY_AUTH_HEADER)).toBe(OPEN_DESIGN_RELAY_AUTH_VALUE);
		expect(response.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
		expect(response.headers.get("access-control-expose-headers")).toContain(OPEN_DESIGN_RELAY_AUTH_HEADER);
		const body = (await response.json()) as { error?: { code?: unknown } };
		expect(body.error?.code).toBe("UNAUTHORIZED");
	});

	it("leaves no idle timeout on the answers that stream, and one on every JSON round trip", () => {
		// Bun counts a handler that is waiting on the daemon as idle: a run's event stream, an install and an export
		// must not be cut while the daemon is still producing them.
		for (const path of [
			"/api/open-design/runs/run-1/events",
			"/api/open-design/plugins/install",
			"/api/open-design/projects/project-1/export",
		])
			expect(isOpenDesignStreamPath(path), path).toBe(true);
		for (const path of [
			"/api/open-design/status",
			"/api/open-design/runs",
			"/api/open-design/projects/project-1",
			"/api/open-design/projects/project-1/export/manifest",
			"/api/open-design/preview/scope-one/index.html",
			"/not-open-design/projects/project-1/export",
		])
			expect(isOpenDesignStreamPath(path), path).toBe(false);
	});

	it("refuses reads and writes that carry no pairing token", async () => {
		const relay = startRelay();
		const url = `${unpairedBase(relay)}${UNKNOWN_PATH}`;

		const withoutHeaders = await fetch(url);
		expectRejected(withoutHeaders);

		const originOnly = await fetch(url, { headers: { origin: EXTENSION_ORIGIN } });
		expectRejected(originOnly);

		const wrongBearer = await fetch(url, {
			headers: { origin: EXTENSION_ORIGIN, ...authorization(BEARER) },
		});
		expectRejected(wrongBearer);
		expect((await wrongBearer.text()).includes(BEARER)).toBe(false);

		const write = await fetch(url, {
			method: "POST",
			headers: { origin: EXTENSION_ORIGIN, "content-type": "application/json" },
			body: "{}",
		});
		expectRejected(write);
	});

	it("refuses a foreign or different-extension Origin even with the live pairing token", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);
		const url = `${pairing.baseUrl}${UNKNOWN_PATH}`;

		for (const origin of [FOREIGN_ORIGIN, OTHER_EXTENSION_ORIGIN]) {
			const read = await fetch(url, { headers: { origin, ...authorization(pairing.token) } });
			expectRejected(read);
			expect(read.headers.get("access-control-allow-origin")).not.toBe(origin);

			const write = await fetch(url, {
				method: "POST",
				headers: { origin, "content-type": "application/json", ...authorization(pairing.token) },
				body: "{}",
			});
			expectRejected(write);
		}
	});

	it("refuses all 55 contract routes without a pairing token and from a foreign Origin", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);
		const routes = Object.entries(OPEN_DESIGN_ROUTES);
		// The mount authorizes once, before router dispatch, so the contract itself is the surface to cover: a
		// route added later is exercised without editing this loop, and the count keeps that surface reviewed.
		expect(routes.length, "OPEN_DESIGN_ROUTES must be fully enumerated").toBe(55);

		for (const [action, route] of routes) {
			const url = `${pairing.baseUrl}${actionPath(route)}`;
			// The access gate answers before any router or body read, so POST/DELETE need no body here.
			const unpaired = await fetch(url, { method: route.method });
			expect(unpaired.status, `${action} without the pairing token`).toBe(401);
			expect(unpaired.headers.get(OPEN_DESIGN_RELAY_AUTH_HEADER), `${action} refusal marker`).toBe(
				OPEN_DESIGN_RELAY_AUTH_VALUE,
			);

			const foreign = await fetch(url, {
				method: route.method,
				headers: { origin: FOREIGN_ORIGIN, ...authorization(pairing.token) },
			});
			expect(foreign.status, `${action} from a foreign Origin`).toBe(403);
		}
	});

	it("answers preflight only for the extension the token was minted to", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);

		const preflight = await fetch(`${pairing.baseUrl}${UNKNOWN_PATH}`, {
			method: "OPTIONS",
			headers: {
				origin: EXTENSION_ORIGIN,
				"access-control-request-method": "POST",
				"access-control-request-headers": "authorization, content-type, last-event-id",
			},
		});
		expect([200, 204]).toContain(preflight.status);
		expect(preflight.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
		const allowedHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
		for (const name of ["authorization", "content-type", "last-event-id"]) {
			expect(allowedHeaders).toContain(name);
		}
		const allowedMethods = (preflight.headers.get("access-control-allow-methods") ?? "").toUpperCase();
		for (const method of ["GET", "POST", "DELETE"]) {
			expect(allowedMethods).toContain(method);
		}

		for (const origin of [FOREIGN_ORIGIN, OTHER_EXTENSION_ORIGIN, undefined]) {
			const rejected = await fetch(`${pairing.baseUrl}${UNKNOWN_PATH}`, {
				method: "OPTIONS",
				headers: {
					...(origin ? { origin } : {}),
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization",
				},
			});
			expect([401, 403, 405]).toContain(rejected.status);
			expect(rejected.headers.get("access-control-allow-origin")).not.toBe("*");
			if (origin) expect(rejected.headers.get("access-control-allow-origin")).not.toBe(origin);
		}
	});

	it("admits a scope-served preview file without the bearer, and nothing else", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);
		// A scope is 32 random bytes as base64url; the router answers an unknown one with a bare 404, so
		// reaching that 404 without any Authorization header proves the path itself was admitted.
		const scopePath = `${pairing.baseUrl}/preview/${"A".repeat(43)}/index.html`;

		const preview = await fetch(scopePath);
		expect(preview.status).toBe(404);
		expect(preview.headers.get("access-control-allow-origin")).toBeNull();

		const previewWrite = await fetch(scopePath, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect([401, 403, 405]).toContain(previewWrite.status);

		const otherRead = await fetch(`${pairing.baseUrl}${UNKNOWN_PATH}`);
		expect([401, 403]).toContain(otherRead.status);
	});

	it("lets the paired extension read and write with exact-origin CORS, and a browser GET may omit Origin", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);
		const url = `${pairing.baseUrl}${UNKNOWN_PATH}`;

		const read = await fetch(url, { headers: { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) } });
		expect(read.status).toBe(404);
		expect(read.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);

		const readWithoutOrigin = await fetch(url, { headers: authorization(pairing.token) });
		expect(readWithoutOrigin.status).toBe(404);

		const write = await fetch(url, {
			method: "POST",
			headers: {
				origin: EXTENSION_ORIGIN,
				"content-type": "application/json",
				...authorization(pairing.token),
			},
			body: "{}",
		});
		expect(write.status).toBe(404);

		const remove = await fetch(url, {
			method: "DELETE",
			headers: { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) },
		});
		expect(remove.status).toBe(404);
	});

	it("refuses reads, scoped previews and preflights whose Host is not this loopback relay, even with the bearer", async () => {
		const relay = startRelay();
		const { pairing } = await pairExtension(relay);
		const url = `${pairing.baseUrl}${UNKNOWN_PATH}`;
		const scoped = scopeUrl(pairing, "A".repeat(43));
		const headers = { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) };

		// A DNS-rebound page arrives under its own Host; neither a live bearer nor a scope may admit it.
		for (const host of ["rebind.attacker.com:443", "box.tail1234.ts.net", "127.0.0.1:1"]) {
			const read = await fetch(url, { headers: { host, ...headers } });
			expect(read.status).toBe(403);
			expect(read.headers.get("access-control-allow-origin")).not.toBe(EXTENSION_ORIGIN);

			const bare = await fetch(url, { headers: { host } });
			expect(bare.status).toBe(403);

			const preview = await fetch(scoped, { headers: { host } });
			expect(preview.status).toBe(403);

			const preflight = await fetch(url, {
				method: "OPTIONS",
				headers: {
					host,
					origin: EXTENSION_ORIGIN,
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization",
				},
			});
			expect(preflight.status).toBe(403);
			expect(preflight.headers.get("access-control-allow-origin")).not.toBe(EXTENSION_ORIGIN);
		}

		// The loopback literals on the port actually served stay admitted.
		for (const host of [`127.0.0.1:${relay.port}`, `localhost:${relay.port}`]) {
			const read = await fetch(url, { headers: { host, ...headers } });
			expect(read.status).toBe(404);
			const preview = await fetch(scoped, { headers: { host } });
			expect(preview.status).toBe(404);
			const preflight = await fetch(url, {
				method: "OPTIONS",
				headers: {
					host,
					origin: EXTENSION_ORIGIN,
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization",
				},
			});
			expect([200, 204]).toContain(preflight.status);
			expect(preflight.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
		}
	});

	it("revokes the preview scope of a bearer whose socket closes, and keeps a second live bearer's scope", async () => {
		stubDaemonFile("<html><body>scope served</body></html>");
		const relay = startRelay();
		const first = await pairExtension(relay, "browser-first");
		const second = await pairExtension(relay, "browser-second");
		const firstScope = await mintPreviewScope(first.pairing, "first-project");
		const secondScope = await mintPreviewScope(second.pairing, "second-project");

		const live = await fetch(scopeUrl(first.pairing, firstScope));
		expect(live.status).toBe(200);
		expect(await live.text()).toContain("scope served");
		expect(live.headers.get("content-security-policy")).toBe(
			"sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
		);

		first.socket.close();

		const revoked = await fetch(scopeUrl(first.pairing, firstScope));
		expect(revoked.status).toBe(404);
		expect(await revoked.text()).toBe("Not Found");

		const surviving = await fetch(scopeUrl(second.pairing, secondScope));
		expect(surviving.status).toBe(200);
		expect(await surviving.text()).toContain("scope served");
	});

	it("revokes the scopes of the bearer a new hello replaces, and mints scopes for the replacement", async () => {
		stubDaemonFile("<html><body>scope served</body></html>");
		const relay = startRelay();
		const first = await pairExtension(relay, "same-browser");
		const staleScope = await mintPreviewScope(first.pairing, "stale-project");
		expect((await fetch(scopeUrl(first.pairing, staleScope))).status).toBe(200);

		const second = await pairExtension(relay, "same-browser");
		expect(first.socket.closed).toBe(true);
		const freshScope = await mintPreviewScope(second.pairing, "fresh-project");

		expect((await fetch(scopeUrl(first.pairing, staleScope))).status).toBe(404);
		const fresh = await fetch(scopeUrl(second.pairing, freshScope));
		expect(fresh.status).toBe(200);
		expect(await fresh.text()).toContain("scope served");
	});

	it("answers a scoped preview with 502, not a rejected fetch, when the router cannot be built", async () => {
		const unreadable = spyOn(Settings, "loadReadOnly").mockRejectedValue(
			new Error("settings unavailable at /home/operator/.omp"),
		);
		try {
			const relay = startRelay();
			const { pairing } = await pairExtension(relay);
			const response = await fetch(scopeUrl(pairing, "A".repeat(43)));
			expect(response).toBeInstanceOf(Response);
			expect(response.status).toBe(502);
			const body = await response.text();
			expect(body).toContain("Open Design request failed");
			expect(body).not.toContain("/home/operator");
			// A persistent settings failure is cooled down instead of reloading the whole settings stack per request.
			const again = await fetch(scopeUrl(pairing, "B".repeat(43)));
			expect(again.status).toBe(502);
			expect(unreadable).toHaveBeenCalledTimes(1);
		} finally {
			unreadable.mockRestore();
		}
	});

	it("invalidates the pairing when the extension socket disconnects", async () => {
		const relay = startRelay();
		const { socket, pairing } = await pairExtension(relay);
		const url = `${pairing.baseUrl}${UNKNOWN_PATH}`;

		const paired = await fetch(url, { headers: { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) } });
		expect(paired.status).toBe(404);

		socket.close();

		const afterClose = await fetch(url, { headers: { origin: EXTENSION_ORIGIN, ...authorization(pairing.token) } });
		expectRejected(afterClose);
	});

	it("invalidates the old pairing when a new hello replaces the extension socket", async () => {
		const relay = startRelay();
		const first = await pairExtension(relay, "same-browser");
		const second = await pairExtension(relay, "same-browser");

		expect(first.socket.closed).toBe(true);
		expect(first.pairing.baseUrl).toBe(second.pairing.baseUrl);
		expect(first.pairing.token === second.pairing.token).toBe(false);

		const stale = await fetch(`${first.pairing.baseUrl}${UNKNOWN_PATH}`, {
			headers: { origin: EXTENSION_ORIGIN, ...authorization(first.pairing.token) },
		});
		expectRejected(stale);

		const fresh = await fetch(`${second.pairing.baseUrl}${UNKNOWN_PATH}`, {
			headers: { origin: EXTENSION_ORIGIN, ...authorization(second.pairing.token) },
		});
		expect(fresh.status).toBe(404);
	});
});
