/**
 * Minimal Chrome DevTools Protocol harness for the collab export e2e pass.
 *
 * The export is opened as a `file://` page in a real headless Chromium so the
 * assertions cover the shipped viewer bundle, not a jsdom stand-in. Puppeteer is
 * not a dependency of this package, so this drives the protocol directly over
 * Bun's `WebSocket`.
 *
 * Out-of-process frames matter here. A sandboxed `srcdoc` preview is an OOPIF in
 * Chromium 155: the page session sees none of its traffic, so a page-session-only
 * interceptor cannot refuse — or even notice — a preview script that navigates its
 * own frame to the network. This harness auto-attaches every child target
 * (`Target.setAutoAttach`, flattened), enables Network/Log/Fetch on each child
 * session and refuses http(s) there too, aggregating each frame's requests and
 * refusals into the page that owns it.
 *
 * `--host-resolver-rules` makes every hostname unresolvable, so a leak cannot
 * leave the machine even if an assertion misses it. Loopback stays resolvable
 * (`EXCLUDE 127.0.0.1`) so a test can prove a refusal against a real listener
 * rather than against a DNS failure.
 */

export interface CdpRequest {
	url: string;
	method: string;
}

export interface CdpFrame {
	/** Target type, e.g. `iframe` for a sandboxed preview. */
	type: string;
	url: string;
}

export interface CdpPage {
	evaluate<T = unknown>(expression: string): Promise<T>;
	waitFor<T = unknown>(expression: string, label: string, timeoutMs?: number): Promise<T>;
	screenshot(filePath: string): Promise<number>;
	/** Every request the page and its out-of-process frames issued, the refused ones included. */
	requests(): readonly CdpRequest[];
	/** Every http(s) request the browser refused to load, frames included. */
	blocked(): readonly string[];
	/** Content-Security-Policy refusals logged by the page or by its frames. */
	violations(): readonly string[];
	/** The out-of-process targets the browser attached under this page. */
	frames(): readonly CdpFrame[];
	close(): Promise<void>;
}

export interface CdpBrowser {
	page(url: string): Promise<CdpPage>;
	close(): Promise<void>;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface WireMessage {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { message?: string };
	sessionId?: string;
}

/** One page's traffic, frames included. Keyed by the page session that owns it. */
interface PageState {
	requests: CdpRequest[];
	blocked: string[];
	violations: string[];
	frames: Map<string, CdpFrame>;
}

const FETCH_PATTERNS = [
	{ urlPattern: "http://*", requestStage: "Request" },
	{ urlPattern: "https://*", requestStage: "Request" },
];

async function readDevToolsEndpoint(child: Bun.Subprocess<"ignore", "ignore", "pipe">): Promise<string> {
	const reader = (child.stderr as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const chunk = await Promise.race([reader.read(), Bun.sleep(5_000).then(() => null)]);
		if (chunk === null) continue;
		if (chunk.done) break;
		buffered += decoder.decode(chunk.value);
		const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffered);
		if (match?.[1]) {
			reader.releaseLock();
			return match[1];
		}
	}
	reader.releaseLock();
	throw new Error(`Chromium never reported a DevTools endpoint: ${buffered.slice(0, 400)}`);
}

export async function launchBrowser(options: { executablePath: string; profileDir: string }): Promise<CdpBrowser> {
	const child = Bun.spawn(
		[
			options.executablePath,
			`--user-data-dir=${options.profileDir}`,
			"--remote-debugging-port=0",
			"--headless=new",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-sync",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--no-sandbox",
			"--allow-file-access-from-files",
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
			"--window-size=1440,1600",
			"about:blank",
		],
		{ stdout: "ignore", stderr: "pipe", stdin: "ignore" },
	);
	const socket = new WebSocket(await readDevToolsEndpoint(child));
	const opened = Promise.withResolvers<void>();
	socket.addEventListener("open", () => opened.resolve(), { once: true });
	socket.addEventListener("error", () => opened.reject(new Error("CDP socket failed")), { once: true });
	await opened.promise;

	let nextId = 0;
	const pending = new Map<number, Pending>();
	/** Page session id → its traffic. */
	const pages = new Map<string, PageState>();
	/** Any session id (page or child frame) → the page session that owns it. */
	const owners = new Map<string, string>();

	const ownerOf = (sessionId: string | undefined): PageState | undefined => {
		if (sessionId === undefined) return undefined;
		return pages.get(owners.get(sessionId) ?? sessionId);
	};

	/** Enable the domains a child target needs, then let it run: auto-attached children start paused. */
	const instrumentChild = async (sessionId: string): Promise<void> => {
		await send("Runtime.enable", {}, sessionId).catch(() => {});
		await send("Network.enable", {}, sessionId).catch(() => {});
		await send("Log.enable", {}, sessionId).catch(() => {});
		await send("Fetch.enable", { patterns: FETCH_PATTERNS }, sessionId).catch(() => {});
		await send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
	};

	socket.addEventListener("message", event => {
		const message = JSON.parse(String(event.data)) as WireMessage;
		if (message.id !== undefined) {
			const entry = pending.get(message.id);
			if (!entry) return;
			pending.delete(message.id);
			if (message.error) entry.reject(new Error(message.error.message ?? "CDP error"));
			else entry.resolve(message.result);
			return;
		}
		if (message.method === "Target.attachedToTarget") {
			// A child frame (the sandboxed preview is one) becomes its own target; record it under the page and
			// instrument its session before it resumes.
			const params = message.params ?? {};
			const childSession = String(params.sessionId);
			const parent =
				message.sessionId === undefined ? undefined : (owners.get(message.sessionId) ?? message.sessionId);
			if (parent !== undefined) {
				owners.set(childSession, parent);
				const info = params.targetInfo as { targetId?: string; type?: string; url?: string } | undefined;
				if (info?.targetId) {
					pages.get(parent)?.frames.set(info.targetId, {
						type: String(info.type ?? ""),
						url: String(info.url ?? ""),
					});
				}
			}
			void instrumentChild(childSession);
			return;
		}
		if (message.method === "Target.targetInfoChanged") {
			const info = message.params?.targetInfo as { targetId?: string; type?: string; url?: string } | undefined;
			const state = ownerOf(message.sessionId);
			if (state && info?.targetId) {
				state.frames.set(info.targetId, { type: String(info.type ?? ""), url: String(info.url ?? "") });
			}
			return;
		}
		if (message.method === "Network.requestWillBeSent") {
			const request = message.params?.request as { url?: string; method?: string } | undefined;
			const state = ownerOf(message.sessionId);
			if (state && request?.url) state.requests.push({ url: request.url, method: request.method ?? "GET" });
			return;
		}
		if (message.method === "Fetch.requestPaused") {
			// Chromium 155 dropped `Network.setBlockedURLs`; interception is the supported way to keep the page off
			// the network, and it also records every URL it refused — frames included.
			const params = message.params ?? {};
			const request = params.request as { url?: string } | undefined;
			const state = ownerOf(message.sessionId);
			if (state && request?.url) state.blocked.push(request.url);
			void send(
				"Fetch.failRequest",
				{ requestId: String(params.requestId), errorReason: "BlockedByClient" },
				message.sessionId,
			);
			return;
		}
		if (message.method === "Log.entryAdded") {
			const entry = message.params?.entry as { text?: string; source?: string } | undefined;
			const text = entry?.text?.trim() ?? "";
			const state = ownerOf(message.sessionId);
			if (
				state &&
				text !== "" &&
				(entry?.source === "security" || /Content Security Policy|violates the following/.test(text))
			) {
				state.violations.push(text);
			}
		}
	});

	function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
		const id = ++nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		pending.set(id, { resolve, reject });
		socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		return promise;
	}

	return {
		async page(url: string): Promise<CdpPage> {
			const created = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
			const attached = (await send("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as {
				sessionId: string;
			};
			const sessionId = attached.sessionId;
			const state: PageState = { requests: [], blocked: [], violations: [], frames: new Map() };
			pages.set(sessionId, state);
			owners.set(sessionId, sessionId);
			await send("Page.enable", {}, sessionId);
			await send("Runtime.enable", {}, sessionId);
			await send("Network.enable", {}, sessionId);
			await send("Log.enable", {}, sessionId);
			await send("Fetch.enable", { patterns: FETCH_PATTERNS }, sessionId);
			// Before navigation, so a frame created during the load is attached and instrumented before it runs.
			await send(
				"Target.setAutoAttach",
				{ autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
				sessionId,
			);
			await send("Page.navigate", { url }, sessionId);

			const evaluate = async <T>(expression: string): Promise<T> => {
				const result = (await send(
					"Runtime.evaluate",
					{ expression, returnByValue: true, awaitPromise: true },
					sessionId,
				)) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
				if (result.exceptionDetails) {
					throw new Error(`Page evaluation failed: ${result.exceptionDetails.text ?? "unknown"} — ${expression}`);
				}
				return result.result?.value as T;
			};

			return {
				evaluate,
				async waitFor<T>(expression: string, label: string, timeoutMs = 30_000): Promise<T> {
					const deadline = Date.now() + timeoutMs;
					let last: unknown;
					while (Date.now() < deadline) {
						last = await evaluate<unknown>(expression);
						if (last) return last as T;
						await Bun.sleep(100);
					}
					throw new Error(`Timed out waiting for ${label} (${expression}); last value ${JSON.stringify(last)}`);
				},
				async screenshot(filePath: string): Promise<number> {
					const shot = (await send("Page.captureScreenshot", { format: "png" }, sessionId)) as { data: string };
					const bytes = Buffer.from(shot.data, "base64");
					await Bun.write(filePath, bytes);
					return bytes.byteLength;
				},
				requests: () => state.requests,
				blocked: () => state.blocked,
				violations: () => state.violations,
				frames: () => [...state.frames.values()],
				async close() {
					await send("Target.closeTarget", { targetId: created.targetId }).catch(() => {});
				},
			};
		},
		async close() {
			socket.close();
			child.kill();
			await child.exited.catch(() => {});
		},
	};
}

/** Click the first element matching `selector` whose text contains `text`. */
export function clickContaining(selector: string, text: string): string {
	return `(() => {
	const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => (node.textContent ?? "").includes(${JSON.stringify(text)}));
	if (!(element instanceof HTMLElement)) return false;
	element.click();
	return true;
})()`;
}
