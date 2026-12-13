/**
 * Minimal Chrome DevTools Protocol harness for the side-panel e2e pass.
 *
 * The dashboard, the offline export and the relay side panel are all checked in
 * a real headless Chromium; puppeteer is only a devDependency of the relay, so
 * this file drives the same protocol over Bun's `WebSocket` and keeps every
 * e2e pass in its own package. Skips are the caller's business.
 */

/** One request the page made, with the status its response carried. */
export interface CdpRequest {
	url: string;
	method: string;
	captured: string;
	status?: number;
}

export interface CdpEvaluateOptions {
	/** JSON-serializable value; the expression must not be an object literal without parentheses. */
	awaitPromise?: boolean;
}

export interface CdpPage {
	evaluate<T = unknown>(expression: string, options?: CdpEvaluateOptions): Promise<T>;
	/** Poll `expression` until it yields a truthy value, then return it. */
	waitFor<T = unknown>(expression: string, label: string, timeoutMs?: number): Promise<T>;
	screenshot(filePath: string): Promise<number>;
	requests(): readonly CdpRequest[];
	clearRequests(): void;
	close(): Promise<void>;
}

export interface CdpEvent {
	method: string;
	params: Record<string, unknown>;
}

export interface CdpBrowser {
	page(url: string): Promise<CdpPage>;
	/** Every protocol event the browser sent, for diagnostics. */
	on(handler: (event: CdpEvent) => void): void;
	/** Every top-level target the browser reports, as objects with `type` and `url`. */
	targets(): Promise<Array<{ type: string; url: string; title: string }>>;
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

/** `DevTools listening on ws://…` is the only startup signal Chromium offers on stderr. */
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

/**
 * Launch headless Chromium with a throwaway profile. `extensions` are loaded unpacked, which new headless
 * mode supports and the old one did not.
 */
export async function launchBrowser(options: {
	executablePath: string;
	profileDir: string;
	extensions?: readonly string[];
	/** Full child environment; the side-panel pass points HOME and every XDG dir at scratch. */
	env?: Record<string, string>;
}): Promise<CdpBrowser> {
	const args = [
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
		"--window-size=1440,1200",
	];
	if (options.extensions && options.extensions.length > 0) {
		args.push(`--disable-extensions-except=${options.extensions.join(",")}`);
		args.push(`--load-extension=${options.extensions.join(",")}`);
	}
	args.push("about:blank");

	const child = Bun.spawn([options.executablePath, ...args], {
		stdout: "ignore",
		stderr: "pipe",
		stdin: "ignore",
		...(options.env === undefined ? {} : { env: options.env }),
	});
	const endpoint = await readDevToolsEndpoint(child);

	const socket = new WebSocket(endpoint);
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("CDP socket failed")), { once: true });
	});

	let nextId = 0;
	const pending = new Map<number, Pending>();
	const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
	const eventHandlers: Array<(event: CdpEvent) => void> = [];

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
		if (message.method) {
			const params = message.params ?? {};
			for (const listener of listeners.get(message.method) ?? []) listener(params);
			for (const handler of eventHandlers) handler({ method: message.method, params });
		}
	});

	function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
		const id = ++nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		pending.set(id, { resolve, reject });
		socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		return promise;
	}

	function on(method: string, listener: (params: Record<string, unknown>) => void): void {
		const set = listeners.get(method) ?? new Set();
		set.add(listener);
		listeners.set(method, set);
	}

	async function evaluate<T>(sessionId: string, expression: string, opts: CdpEvaluateOptions): Promise<T> {
		const result = (await send(
			"Runtime.evaluate",
			{ expression, returnByValue: true, awaitPromise: opts.awaitPromise ?? true, userGesture: true },
			sessionId,
		)) as { result?: { value?: unknown; description?: string }; exceptionDetails?: { text?: string } };
		if (result.exceptionDetails) {
			throw new Error(`Page evaluation failed: ${result.exceptionDetails.text ?? "unknown"} — ${expression}`);
		}
		return result.result?.value as T;
	}

	async function openPage(url: string): Promise<CdpPage> {
		const created = (await send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
		const attached = (await send("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as {
			sessionId: string;
		};
		const sessionId = attached.sessionId;
		const requests: CdpRequest[] = [];
		await send("Page.enable", {}, sessionId);
		await send("Runtime.enable", {}, sessionId);
		await send("Network.enable", {}, sessionId);
		on("Network.requestWillBeSent", params => {
			const request = params.request as { url?: string; method?: string } | undefined;
			if (!request?.url) return;
			requests.push({ url: request.url, method: request.method ?? "GET", captured: String(params.requestId) });
		});
		on("Network.responseReceived", params => {
			const response = params.response as { status?: number } | undefined;
			const entry = requests.find(item => item.captured === String(params.requestId));
			if (entry && typeof response?.status === "number") entry.status = response.status;
		});
		on("Runtime.consoleAPICalled", params => {
			// Surface page-side failures the assertions would otherwise miss.
			if (params.type === "error") console.error("page console error:", JSON.stringify(params.args).slice(0, 300));
		});
		await send("Page.navigate", { url }, sessionId);
		return {
			evaluate: <T>(expression: string, opts: CdpEvaluateOptions = {}) => evaluate<T>(sessionId, expression, opts),
			async waitFor<T>(expression: string, label: string, timeoutMs = 20_000): Promise<T> {
				const deadline = Date.now() + timeoutMs;
				let last: unknown;
				while (Date.now() < deadline) {
					last = await evaluate<unknown>(sessionId, expression, {});
					if (last) return last as T;
					await Bun.sleep(100);
				}
				throw new Error(`Timed out waiting for ${label} (${expression}); last value ${JSON.stringify(last)}`);
			},
			async screenshot(filePath: string): Promise<number> {
				const shot = (await send(
					"Page.captureScreenshot",
					{ format: "png", captureBeyondViewport: false },
					sessionId,
				)) as {
					data: string;
				};
				const bytes = Buffer.from(shot.data, "base64");
				await Bun.write(filePath, bytes);
				return bytes.byteLength;
			},
			requests: () => requests,
			clearRequests: () => {
				requests.length = 0;
			},
			close: async () => {
				await send("Target.closeTarget", { targetId: created.targetId }).catch(() => {});
			},
		};
	}

	return {
		page: openPage,
		on(handler) {
			eventHandlers.push(handler);
		},
		async targets() {
			const result = (await send("Target.getTargets", {})) as {
				targetInfos?: Array<{ type?: string; url?: string; title?: string }>;
			};
			return (result.targetInfos ?? []).map(info => ({
				type: String(info.type ?? ""),
				url: String(info.url ?? ""),
				title: String(info.title ?? ""),
			}));
		},
		async close() {
			socket.close();
			child.kill();
			await child.exited.catch(() => {});
		},
	};
}

/** `document.querySelector(selector)` as a JSON expression, or `null`. */
export function querySelector(selector: string): string {
	return `document.querySelector(${JSON.stringify(selector)}) !== null`;
}

/** Click the first element whose trimmed text equals `text`. */
export function clickByText(selector: string, text: string): string {
	return `(() => {
	const wanted = ${JSON.stringify(text)};
	const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => (node.textContent ?? "").trim() === wanted);
	if (!element) return false;
	element.click();
	return true;
})()`;
}

/** Set a React-controlled input's value and dispatch the input event React listens for. */
export function setInputValue(selector: string, value: string): string {
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false;
	const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, ${JSON.stringify(value)});
	element.dispatchEvent(new Event("input", { bubbles: true }));
	return true;
})()`;
}

/** Pick an option by value in a React-controlled select. */
export function setSelectValue(selector: string, value: string): string {
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (!(element instanceof HTMLSelectElement)) return false;
	Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(element, ${JSON.stringify(value)});
	element.dispatchEvent(new Event("change", { bubbles: true }));
	return true;
})()`;
}

/** Click a checkbox/button matching `selector`. */
export function click(selector: string): string {
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (!(element instanceof HTMLElement)) return false;
	element.click();
	return true;
})()`;
}

/** Set the `index`-th React-controlled input matching `selector`. */
export function setInputValueAt(selector: string, index: number, value: string): string {
	return `(() => {
	const element = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
	if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false;
	const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, ${JSON.stringify(value)});
	element.dispatchEvent(new Event("input", { bubbles: true }));
	return true;
})()`;
}

/** The `value` of the first `<option>` whose text is `text`, or null. */
export function optionValueByText(selector: string, text: string): string {
	return `(() => {
	const option = [...document.querySelectorAll(${JSON.stringify(`${selector} option`)})].find(node => (node.textContent ?? "").trim() === ${JSON.stringify(text)});
	return option ? option.value : null;
})()`;
}
