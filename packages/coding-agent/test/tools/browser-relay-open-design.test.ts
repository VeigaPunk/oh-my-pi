/**
 * The relay's Open Design mount is authorized by an ephemeral bearer minted to a live extension socket,
 * never by the daemon's own token. These tests pair a fake extension through the real relay server and
 * drive the HTTP mount with raw fetch, so they observe the exact browser-visible contract:
 * - an unpaired request (no token, wrong token) and a foreign Origin are refused, preflight included;
 * - the paired extension reads and writes, and preflight advertises only that exact origin;
 * - the token dies with its socket and with a replacement hello.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { RelaySocket } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/bridge";
import type { RelayToExtMessage } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/protocol";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";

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

function startRelay(log?: (message: string, data?: Record<string, unknown>) => void): RelayServer {
	const relay = startRelayServer({ port: 0, log });
	relays.push(relay);
	return relay;
}

afterEach(() => {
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

function authorization(token: string): { authorization: string } {
	return { authorization: `Bearer ${token}` };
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
