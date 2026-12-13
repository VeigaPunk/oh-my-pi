/**
 * Minimal Chrome DevTools Protocol harness for the collab export e2e pass.
 *
 * The export is opened as a `file://` page in a real headless Chromium so the
 * assertions cover the shipped viewer bundle, not a jsdom stand-in. Puppeteer is
 * not a dependency of this package, so this drives the protocol directly over
 * Bun's `WebSocket`.
 */

export interface CdpRequest {
	url: string;
	method: string;
}

export interface CdpPage {
	evaluate<T = unknown>(expression: string): Promise<T>;
	waitFor<T = unknown>(expression: string, label: string, timeoutMs?: number): Promise<T>;
	screenshot(filePath: string): Promise<number>;
	/** Every request the page issued, the refused ones included. */
	requests(): readonly CdpRequest[];
	/** Every http(s) request the browser refused to load. */
	blocked(): readonly string[];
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
			"--window-size=1440,1600",
			"about:blank",
		],
		{ stdout: "ignore", stderr: "pipe", stdin: "ignore" },
	);
	const socket = new WebSocket(await readDevToolsEndpoint(child));
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("CDP socket failed")), { once: true });
	});

	let nextId = 0;
	const pending = new Map<number, Pending>();
	const requests: CdpRequest[] = [];
	const blocked: string[] = [];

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
		if (message.method === "Network.requestWillBeSent") {
			const request = message.params?.request as { url?: string; method?: string } | undefined;
			if (request?.url) requests.push({ url: request.url, method: request.method ?? "GET" });
			return;
		}
		if (message.method === "Fetch.requestPaused") {
			// Chromium 155 dropped `Network.setBlockedURLs`; interception is the supported way to keep the page off
			// the network, and it also records every URL it refused.
			const params = message.params ?? {};
			const requestId = String(params.requestId);
			const request = params.request as { url?: string } | undefined;
			if (request?.url) blocked.push(request.url);
			void send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, message.sessionId);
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
			await send("Page.enable", {}, sessionId);
			await send("Runtime.enable", {}, sessionId);
			await send("Network.enable", {}, sessionId);
			await send(
				"Fetch.enable",
				{
					patterns: [
						{ urlPattern: "http://*", requestStage: "Request" },
						{ urlPattern: "https://*", requestStage: "Request" },
					],
				},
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
				requests: () => requests,
				blocked: () => blocked,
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
