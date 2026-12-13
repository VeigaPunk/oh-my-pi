/**
 * HTTP + WebSocket server for the browser relay, bound to loopback only (whatever reaches it drives the user's browser).
 * Impersonates Chrome's CDP discovery so clients connect with a plain `browserURL`:
 * - `GET /json/version` → 200 with `webSocketDebuggerUrl` once an extension said hello, else 503; both name
 *   `ompRelayInstance`. `GET /json` / `/json/list` → page targets.
 * - `WS /cdp` → CDP clients (`?claim=<targetId>` from an omp tab worker); `WS /ext` → other browsers' native hosts.
 * - `POST /omp/extensions/recheck`, `POST /omp/relay/restart` → install-sync and upgrade hooks for the omp CLI.
 * - `/api/open-design/*` → the Open Design proxy, reachable only with a bearer minted to a paired extension.
 */
import {
	createOpenDesignRouter,
	isPreviewScopePath,
	OPEN_DESIGN_PREFIX,
	OpenDesignClient,
	OpenDesignError,
	type OpenDesignRouter,
	PreviewScopeStore,
} from "@oh-my-pi/open-design";
import { macOSFrontApp } from "@oh-my-pi/pi-natives";
import { parseFlag } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { Settings } from "../../../config/settings";
import { resolveOpenDesignConnection } from "../../open-design-config";
import { RelayBridge } from "./bridge";
import { extensionIdForPath, installedRelayExtensionStamp } from "./extension-files";
import { readRelayInstalls, registeredRelayExtensionIds, syncRelayInstalls } from "./installs";
import {
	OPEN_DESIGN_RELAY_AUTH_HEADER,
	OPEN_DESIGN_RELAY_AUTH_VALUE,
	RELAY_RECHECK_PATH,
	RELAY_RESTART_PATH,
	relayExtensionIdFromOrigin,
} from "./protocol";

/** Options for {@link startRelayServer}. */
export interface RelayServerOptions {
	port: number;
	/** Accept the browser only over its chat native messaging port. */
	chatOnly?: boolean;
	/** A `POST /omp/relay/restart`; returns whether the server is going away. Absent, every restart is refused. */
	onRestart?(request: { version: string; idleOnly: boolean }): boolean;
	/** Group tabs the agent actively drives under one per-window Chrome tab group (default on); `false` disables. */
	group?: boolean | { title: string; color: string };
	/** Override the shared extension install registry, for isolated relays. */
	installRegistryFile?: string;
	log?: (message: string, data?: Record<string, unknown>) => void;
}

/** A running relay server. */
export interface RelayServer {
	bridge: RelayBridge;
	port: number;
	stop(): void;
}

/** `extensionId`: what an `ext` upgrade's `Origin` named; `claim`: the target an omp tab worker drives. */
interface SocketData {
	role: "cdp" | "ext";
	connId?: number;
	extensionId?: string;
	claim?: string;
}

type RelayWebSocket = Bun.ServerWebSocket<SocketData>;

const WS_KEEPALIVE_MS = 30_000;
/** Screenshots travel base64-encoded through both websocket legs. */
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
const DEFAULT_GROUP = { title: "omp", color: "cyan" } as const;
/** Methods the Open Design mount answers; its router still refuses anything outside its own route table. */
const OPEN_DESIGN_METHODS = "GET, POST, DELETE, OPTIONS";
/** Finite proxy calls keep an idle deadline; only the two event streams disable it. */
const OPEN_DESIGN_IDLE_TIMEOUT_S = 120;
const OPEN_DESIGN_MOUNT_RETRY_MS = 5_000;

/**
 * Build the Open Design proxy on its first request: the operator's daemon URL and the daemon client are only
 * needed once something asks for Open Design, never at relay startup.
 */
async function mountOpenDesign(
	bridge: RelayBridge,
	scopes: PreviewScopeStore,
	log: (message: string, data?: Record<string, unknown>) => void,
): Promise<OpenDesignRouter> {
	const connection = resolveOpenDesignConnection(await Settings.loadReadOnly({ cwd: process.cwd() }), {
		cwd: process.cwd(),
	});
	return createOpenDesignRouter({
		client: new OpenDesignClient(connection),
		authorizeWrite: req => bridge.openDesignAccess(req).state === "ok",
		previewScopes: scopes,
		// A scope belongs to the bearer that minted it: revoking the bearer (socket closed, replaced) drops it.
		scopeOwner: req => bearerOf(req),
		// The router turns its own failures into typed responses, so they never reach the mount's `catch`.
		onError: (error, request) =>
			log("open design route failed", {
				...openDesignLogContext(request, new URL(request.url).pathname, error),
				typed: error instanceof OpenDesignError,
			}),
	});
}

/** The bearer a request carries, as the scope owner key. */
function bearerOf(req: Request): string | undefined {
	const header = req.headers.get("authorization")?.trim();
	const match = header?.match(/^Bearer\s+([A-Za-z0-9_-]+)$/i);
	return match?.[1];
}

/** Hosts the relay answers on: the loopback literals with the port it actually serves. */
function isLoopbackRequestHost(host: string | null, port: number): boolean {
	if (host === null) return false;
	const [name, hostPort] = splitHostPort(host);
	if (!LOOPBACK_HOSTS.has(name)) return false;
	return hostPort === "" || hostPort === String(port);
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

function splitHostPort(host: string): [string, string] {
	if (host.startsWith("[")) {
		const end = host.indexOf("]");
		if (end === -1) return [host, ""];
		return [host.slice(0, end + 1), host.slice(end + 2)];
	}
	const separator = host.lastIndexOf(":");
	if (separator === -1) return [host, ""];
	return [host.slice(0, separator), host.slice(separator + 1)];
}

/** Copy `response`, stamping the paired extension's exact origin so Chrome lets the extension read it. */
function withOpenDesignCors(response: Response, origin: string | null): Response {
	if (origin === null) return response;
	const headers = new Headers(response.headers);
	headers.set("Access-Control-Allow-Origin", origin);
	headers.set("Access-Control-Expose-Headers", `Content-Disposition, ${OPEN_DESIGN_RELAY_AUTH_HEADER}`);
	headers.set("Vary", "Origin");
	return new Response(response.body, { status: response.status, headers });
}

/**
 * Whether a request's answer can take far longer than a JSON round trip, so the request keeps no idle timeout: an SSE
 * stream runs for the length of a design run, an install blocks on the daemon, and an export renders the project
 * before its first byte. The proxy streams those bodies; the ones left with the deadline are reads and writes of JSON.
 */
export function isOpenDesignStreamPath(pathname: string): boolean {
	if (pathname === `${OPEN_DESIGN_PREFIX}/plugins/install`) return true;
	if (!pathname.startsWith(OPEN_DESIGN_PREFIX)) return false;
	const rest = pathname.slice(OPEN_DESIGN_PREFIX.length);
	const runs = "/runs/";
	if (rest.startsWith(runs)) {
		const tail = rest.slice(runs.length);
		const slash = tail.indexOf("/");
		return slash > 0 && tail.slice(slash) === "/events";
	}
	return /^\/projects\/[^/]+\/export$/.test(rest);
}

/** Log request context without persisting a scoped-preview capability or arbitrary error text. */
function openDesignLogContext(req: Request, pathname: string, error: unknown): Record<string, unknown> {
	return {
		method: req.method,
		path: isPreviewScopePath(pathname) ? `${OPEN_DESIGN_PREFIX}/preview/:scope/*` : pathname,
		error: error instanceof Error ? error.name : typeof error,
	};
}

/**
 * One request under {@link OPEN_DESIGN_PREFIX}. Only a paired extension may call it: every method but `OPTIONS`
 * requires a bearer minted to a live extension socket (and, when sent, that socket's exact `Origin`), and a
 * preflight is answered only for a paired extension's origin. CORS never uses a wildcard.
 */
async function handleOpenDesign(
	req: Request,
	pathname: string,
	hostHeader: string | null,
	port: number,
	server: Bun.Server<SocketData>,
	bridge: RelayBridge,
	route: () => Promise<OpenDesignRouter>,
	origin: string | null,
	log: (message: string, data?: Record<string, unknown>) => void,
): Promise<Response> {
	// A DNS-rebound page reaches this port under its own Host; only the loopback literals may use the proxy.
	if (!isLoopbackRequestHost(hostHeader, port)) {
		return new Response("Open Design answers only on 127.0.0.1, localhost, or [::1]", { status: 403 });
	}
	if (req.method === "OPTIONS") {
		const paired = await bridge.openDesignCorsOrigin(origin);
		if (paired === null) return new Response("Forbidden", { status: 403 });
		return new Response(null, {
			status: 204,
			headers: {
				"Access-Control-Allow-Origin": paired,
				"Access-Control-Allow-Methods": "GET, POST, DELETE",
				"Access-Control-Allow-Headers": "Authorization, Content-Type, Last-Event-ID",
				"Access-Control-Max-Age": "600",
				Vary: "Origin",
			},
		});
	}
	if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE")
		return new Response("Method not allowed", { status: 405, headers: { Allow: OPEN_DESIGN_METHODS } });
	// A preview file under a live scope is a sandboxed iframe navigation: no bearer, no Origin, no CORS.
	// The scope is the capability, minted by the panel through this same mount; the Host rule above still applies.
	if (req.method === "GET" && isPreviewScopePath(pathname)) {
		server.timeout(req, OPEN_DESIGN_IDLE_TIMEOUT_S);
		try {
			const openDesign = await route();
			return (await openDesign(req)) ?? new Response("Not found", { status: 404 });
		} catch (error) {
			// Never relay the caught error: it may name a path or the daemon.
			log("open design preview request failed", openDesignLogContext(req, pathname, error));
			return new Response("Open Design request failed", { status: 502 });
		}
	}
	const access = bridge.openDesignAccess(req);
	if (access.state !== "ok") {
		const status = access.state === "unauthorized" ? 401 : 403;
		const refusal = Response.json(
			{
				error: {
					code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
					message:
						status === 401
							? "Open Design requires the paired extension's bearer"
							: "Open Design requires the paired extension's origin",
				},
			},
			{ status, headers: { [OPEN_DESIGN_RELAY_AUTH_HEADER]: OPEN_DESIGN_RELAY_AUTH_VALUE } },
		);
		return withOpenDesignCors(refusal, await bridge.openDesignCorsOrigin(origin));
	}
	server.timeout(req, isOpenDesignStreamPath(pathname) ? 0 : OPEN_DESIGN_IDLE_TIMEOUT_S);
	try {
		const openDesign = await route();
		const response = (await openDesign(req)) ?? new Response("Not found", { status: 404 });
		return withOpenDesignCors(response, access.origin);
	} catch (error) {
		// Never relay a caught error: its message is not ours to expose.
		log("open design request failed", openDesignLogContext(req, pathname, error));
		return new Response("Open Design request failed", { status: 502 });
	}
}

/** True when `raw` is a URL-parseable `ws://` authority without whitespace, slashes, userinfo, fragments or controls. */
function isWsAuthority(raw: string): boolean {
	if (/[\s/\\@#?]|[\x00-\x1f]/.test(raw)) return false;
	try {
		return new URL(`ws://${raw}`).host.length > 0;
	} catch {
		return false;
	}
}

/** Start the relay server on 127.0.0.1. Throws if the port is taken. */
export function startRelayServer(opts: RelayServerOptions): RelayServer {
	const log = opts.log ?? (() => {});
	const registry = { registryFile: opts.installRegistryFile };
	// Preview scopes minted through this relay die with the bearer that minted them.
	const openDesignScopes = new PreviewScopeStore();
	const bridge = new RelayBridge({
		log,
		openDesign: {
			baseUrl: () => `http://127.0.0.1:${actualPort}${OPEN_DESIGN_PREFIX}`,
			registeredExtensionIds: () => registeredRelayExtensionIds(registry),
			isDirectSocket: socket => sockets.has(socket as RelayWebSocket),
			revokedBearer: token => openDesignScopes.revokeOwner(token),
		},
		group: opts.group === false ? null : typeof opts.group === "object" ? opts.group : DEFAULT_GROUP,
		async installedStamp(extensionId) {
			if (opts.chatOnly) return null;
			const installs = await readRelayInstalls(registry);
			const install = installs.find(row => !row.missing && extensionIdForPath(row.dir) === extensionId);
			return install ? installedRelayExtensionStamp(install.dir) : null;
		},
		async updateExtension(extensionId) {
			if (opts.chatOnly) return false;
			// Only a folder omp manages can be rewritten; Chrome named it by its path, so its id says which.
			if (!(await registeredRelayExtensionIds(registry)).includes(extensionId)) {
				log("connected extension is not a registered install; not updating it", { extensionId });
				return false;
			}
			const results = await syncRelayInstalls({ mode: "relay", ...registry });
			const failed = results.filter(result => result.status === "failed");
			for (const result of failed) log("extension install sync failed", result);
			return failed.length === 0 && results.some(result => "ompVersion" in result && result.ompVersion === VERSION);
		},
	});
	const sockets = new Set<RelayWebSocket>();
	// The Open Design client is built once, on the first request under its prefix; a persistent settings failure
	// gets a short cooldown instead of letting every local request drive a full settings reload.
	let openDesign: Promise<OpenDesignRouter> | null = null;
	let openDesignFailedAt = 0;
	const routeOpenDesign = (): Promise<OpenDesignRouter> => {
		if (openDesign === null && Date.now() - openDesignFailedAt < OPEN_DESIGN_MOUNT_RETRY_MS)
			return Promise.reject(new Error("Open Design mount is cooling down"));
		openDesign ??= mountOpenDesign(bridge, openDesignScopes, log).catch(error => {
			openDesign = null;
			openDesignFailedAt = Date.now();
			throw error;
		});
		return openDesign;
	};
	const instance = crypto.randomUUID();
	// Only macOS can hand the front app back; elsewhere the relay never reads it.
	if (process.platform === "darwin" && parseFlag(process.env.PI_BROWSER_RELAY_KEEP_FRONT, true)) {
		bridge.keepFrontAppWith(macOSFrontApp);
	}

	let actualPort = opts.port;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: opts.port,
		fetch(req, srv): Response | Promise<Response> | undefined {
			const fallback = `127.0.0.1:${opts.port}`;
			const rawHost = req.headers.get("host")?.trim();
			const host = rawHost && isWsAuthority(rawHost) ? rawHost : fallback;
			const requestUrl =
				rawHost && rawHost !== host && req.url.startsWith(`http://${rawHost}`)
					? req.url.slice(`http://${rawHost}`.length)
					: req.url;
			const url = new URL(requestUrl, `http://${fallback}`);
			const path = url.pathname.replace(/\/+$/, "") || "/";
			const origin = req.headers.get("origin");
			if (path === OPEN_DESIGN_PREFIX || path.startsWith(`${OPEN_DESIGN_PREFIX}/`))
				return handleOpenDesign(
					req,
					path,
					req.headers.get("host"),
					actualPort,
					srv,
					bridge,
					routeOpenDesign,
					origin,
					log,
				);
			if (path === "/cdp" || (path === "/ext" && !opts.chatOnly)) {
				const ext = path === "/ext";
				// Browsers set Origin on websocket upgrades; native CDP clients don't. `/cdp` rejects any Origin so a web
				// page can't drive the relay; `/ext` accepts only extensions.
				if (origin && (!ext || !origin.startsWith("chrome-extension://")))
					return new Response("Forbidden", { status: 403 });
				const data: SocketData = ext
					? { role: "ext", extensionId: relayExtensionIdFromOrigin(origin) ?? undefined }
					: { role: "cdp", claim: url.searchParams.get("claim") ?? undefined };
				if (srv.upgrade(req, { data })) return undefined;
				return new Response("websocket upgrade required", { status: 426 });
			}
			if (path === RELAY_RECHECK_PATH || path === RELAY_RESTART_PATH) {
				if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
				// Like `/cdp`: browsers send Origin, the omp CLI does not; a web page must not trigger reloads or restarts.
				if (origin) return new Response("Forbidden", { status: 403 });
				if (path === RELAY_RECHECK_PATH) {
					bridge.recheckExtensions();
					return new Response(null, { status: 204 });
				}
				const restarting = opts.onRestart?.({
					version: url.searchParams.get("version") ?? "",
					idleOnly: url.searchParams.get("idle") === "1",
				});
				return new Response(null, { status: restarting ? 202 : 409 });
			}
			if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
			if (path === "/json/version") {
				if (bridge.ready)
					return Response.json({ ...bridge.versionInfo(`ws://${host}/cdp`), ompRelayInstance: instance });
				const unavailable = {
					ompRelayVersion: VERSION,
					ompRelayInstance: instance,
					error: "relay extension is not connected",
					ompRelayCdpClients: bridge.cdpClientCount,
				};
				return Response.json(unavailable, { status: 503 });
			}
			if (path === "/json" || path === "/json/list") return Response.json(bridge.listTargets());
			return new Response("Not found", { status: 404 });
		},
		websocket: {
			maxPayloadLength: MAX_PAYLOAD_BYTES,
			// Disabled: Bun caps idleTimeout at 255s, and the keepalive pings below detect dead peers via close.
			idleTimeout: 0,
			open(ws: RelayWebSocket): void {
				sockets.add(ws);
				if (ws.data.role === "ext") bridge.extConnected(ws, ws.data.extensionId);
				else ws.data.connId = bridge.cdpConnected(ws, ws.data.claim);
			},
			message(ws: RelayWebSocket, message: string | Buffer): void {
				const text = typeof message === "string" ? message : new TextDecoder().decode(message);
				if (ws.data.role === "ext") bridge.extMessage(ws, text);
				else if (ws.data.connId !== undefined) bridge.cdpMessage(ws.data.connId, text);
			},
			close(ws: RelayWebSocket): void {
				sockets.delete(ws);
				if (ws.data.role === "ext") bridge.extClosed(ws);
				else if (ws.data.connId !== undefined) bridge.cdpClosed(ws.data.connId);
			},
		},
	});

	// Puppeteer connections go silent while the agent is idle; protocol-level pings keep them under the idle timeout.
	const keepalive = setInterval(() => {
		for (const ws of sockets) ws.ping();
	}, WS_KEEPALIVE_MS);
	keepalive.unref();
	actualPort = server.port!;

	log("relay listening", { port: actualPort });
	return {
		bridge,
		port: actualPort,
		stop() {
			clearInterval(keepalive);
			server.stop(true);
		},
	};
}
