import { afterEach, describe, expect, it, vi } from "bun:test";
import { type DOMWindow, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LiveProvider } from "../src/client/data/live";
import { clearOdPreviewScopes } from "../src/client/open-design/invalidate";
import type { OdProjectFile } from "../src/client/open-design/types";
import { ProjectDetail } from "../src/client/open-design/views/ProjectDetail";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const API = "/api/open-design";
const THIRTY_MINUTES = 30 * 60_000;
/** The daemon mints 43-character capabilities; a shorter fixture is rejected before rendering. */
const previewScope = (n: number): string => String(n).padStart(43, "0");
const EXPIRED_SCOPE = "e".repeat(43);
const LIVE_SYNC = {
	phase: "idle",
	current: 0,
	total: 0,
	processed: 0,
	lastSyncedAt: null,
	error: null,
} as const;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;
let savedFetch: typeof fetch | null = null;
let receiveLive: ((event: { data: string }) => void) | null = null;
/** Server version counter: every live message must look like a new server state. */
let liveVersion = 0;

function installGlobal(name: string, value: unknown): void {
	originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

function restoreGlobals(): void {
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals.clear();
}

/** `Segmented` measures its thumb through a ResizeObserver the lightweight DOM lacks. */
class NoopResizeObserver {
	constructor(_callback: () => void) {}
	observe(_target: unknown): void {}
	unobserve(_target: unknown): void {}
	disconnect(): void {}
}

/** The stats live stream: only the version matters here, progress stays idle. */
class SyntheticEventSource {
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	set onmessage(listener: (event: { data: string }) => void) {
		receiveLive = listener;
	}
	close(): void {}
}

function installFetch(handler: (url: string, init?: FetchInit) => Promise<Response>): void {
	savedFetch = globalThis.fetch;
	globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		return handler(url, init);
	}) as typeof fetch;
}

/** Path part of a proxy URL; the media-tasks read carries a query string. */
function pathOf(url: string): string {
	return url.split("?")[0] ?? url;
}

function jsonBody(init?: FetchInit): unknown {
	return typeof init?.body === "string" ? JSON.parse(init.body) : null;
}

function htmlFile(name: string): OdProjectFile {
	return { name, path: name, mime: "text/html", size: 1, mtime: 1, kind: "file" };
}

function projectReply(projectId: string): Response {
	return Response.json({
		project: { id: projectId, name: "Demo", skillId: null, designSystemId: null, createdAt: 1, updatedAt: 1 },
	});
}

async function flush(times = 10): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await new Promise<void>(resolve => setTimeout(resolve, 0));
		});
	}
}

async function deliverLive(): Promise<void> {
	liveVersion += 1;
	const message = JSON.stringify({ version: liveVersion, indexingHours: 0, sync: LIVE_SYNC });
	await act(async () => {
		if (!receiveLive) throw new Error("Expected the live EventSource listener");
		receiveLive({ data: message });
	});
}

interface Mounted {
	domWindow: DOMWindow;
	/** Run the page's 60 s preview-scope check (the lightweight DOM has no timers). */
	firePreviewChecks: () => Promise<void>;
	iframeSources: () => string[];
	findButton: (label: string) => HTMLButtonElement;
	selectPreviewFile: (name: string) => Promise<void>;
}

async function mountDetail(projectId: string): Promise<Mounted> {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	// The lightweight DOM has no HTMLSelectElement; React's select updater reads `.options` directly.
	Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
		configurable: true,
		get(this: Element) {
			return this.querySelectorAll("option");
		},
	});

	// `window.setInterval`/`clearInterval` do not exist on this DOM: keep the
	// registered callbacks so a test can run the page's periodic scope check.
	const checks = new Map<number, () => void>();
	let checkSeq = 0;
	Object.defineProperty(domWindow, "setInterval", {
		configurable: true,
		value: (callback: () => void) => {
			checkSeq += 1;
			checks.set(checkSeq, callback);
			return checkSeq;
		},
	});
	Object.defineProperty(domWindow, "clearInterval", {
		configurable: true,
		value: (id: number) => {
			checks.delete(id);
		},
	});
	Object.defineProperty(domWindow, "setTimeout", {
		configurable: true,
		value: (callback: () => void, delay?: number) => globalThis.setTimeout(callback, delay),
	});
	Object.defineProperty(domWindow, "clearTimeout", {
		configurable: true,
		value: (id: number) => globalThis.clearTimeout(id),
	});

	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("navigator", domWindow.navigator);
	installGlobal("Node", domWindow.Node);
	installGlobal("Element", domWindow.Element);
	installGlobal("HTMLElement", domWindow.HTMLElement);
	installGlobal("SVGElement", domWindow.SVGElement);
	installGlobal("EventSource", SyntheticEventSource);
	installGlobal("ResizeObserver", NoopResizeObserver);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	receiveLive = null;

	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected a test root");
	root = createRoot(container as unknown as Element);
	const activeRoot = root;
	await act(async () => {
		activeRoot.render(
			<LiveProvider>
				<ProjectDetail projectId={projectId} active onBack={() => {}} onNavigate={() => {}} />
			</LiveProvider>,
		);
	});

	return {
		domWindow,
		async firePreviewChecks() {
			const callbacks = [...checks.values()];
			await act(async () => {
				for (const callback of callbacks) callback();
			});
		},
		iframeSources() {
			return Array.from(domWindow.document.querySelectorAll("iframe"), iframe => iframe.getAttribute("src") ?? "");
		},
		findButton(label: string) {
			const button = Array.from(domWindow.document.querySelectorAll("button")).find(
				candidate => (candidate.textContent ?? "").trim() === label,
			);
			if (!button) throw new Error(`Expected a “${label}” button`);
			// The lightweight DOM's elements are the browser's for this test's purposes.
			return button as unknown as HTMLButtonElement;
		},
		async selectPreviewFile(name: string) {
			const select = domWindow.document.querySelector('select[aria-label="Preview file"]');
			if (!select) throw new Error("Expected the preview file picker");
			// The lightweight DOM types every node as `Element`; a select carries `value`.
			const picker = select as unknown as HTMLSelectElement;
			await act(async () => {
				picker.value = name;
				select.dispatchEvent(new domWindow.Event("change", { bubbles: true }));
			});
		},
	};
}

function isDisabled(button: HTMLButtonElement): boolean {
	return button.disabled || button.hasAttribute("disabled");
}

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
		});
		root = null;
	}
	if (savedFetch) {
		globalThis.fetch = savedFetch;
		savedFetch = null;
	}
	restoreGlobals();
	receiveLive = null;
	vi.restoreAllMocks();
});

describe("Open Design project preview scope", () => {
	it("does not re-mint the preview scope when the stats live version advances", async () => {
		const projectId = "p1";
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		const scopePosts: { entry?: string }[] = [];
		let filesCalls = 0;
		let scopeSeq = 0;
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) {
				filesCalls += 1;
				return Response.json({ files: [htmlFile("index.html"), htmlFile("about.html")] });
			}
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST") {
				const body = jsonBody(init) as { entry?: string };
				scopePosts.push(body);
				scopeSeq += 1;
				const scope = previewScope(scopeSeq);
				return Response.json({
					scope,
					url: `${API}/preview/${scope}/${body.entry ?? ""}`,
					expiresAt: now + THIRTY_MINUTES,
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();

		expect(scopePosts).toEqual([{ entry: "index.html" }]);
		const mintedUrl = `${API}/preview/${previewScope(1)}/index.html`;
		expect(view.iframeSources()).toEqual([mintedUrl]);

		// Let a live revalidation pass the query hook's 1.5 s throttle, then
		// deliver three server versions: every Open Design read refetches.
		now += 2_000;
		for (let i = 0; i < 3; i++) await deliverLive();
		await flush();

		expect(scopePosts).toHaveLength(1);
		expect(view.iframeSources()).toEqual([mintedUrl]);
		expect(filesCalls).toBeGreaterThan(1);
	});

	it("mints for the entry the reader picked and keeps the held scope for the old one off screen", async () => {
		const projectId = "p2";
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		const scopePosts: { entry?: string }[] = [];
		let scopeSeq = 0;
		// The about.html mint stays pending until the test releases it, so the
		// old entry's held scope has a window in which it could leak on screen.
		const aboutMint = Promise.withResolvers<Response>();
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`)
				return Response.json({ files: [htmlFile("index.html"), htmlFile("about.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST") {
				const body = jsonBody(init) as { entry?: string };
				scopePosts.push(body);
				scopeSeq += 1;
				if (body.entry === "about.html") return aboutMint.promise;
				const scope = previewScope(scopeSeq);
				return Response.json({
					scope,
					url: `${API}/preview/${scope}/${body.entry ?? ""}`,
					expiresAt: now + THIRTY_MINUTES,
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();

		expect(scopePosts).toEqual([{ entry: "index.html" }]);
		expect(view.iframeSources()).toEqual([`${API}/preview/${previewScope(1)}/index.html`]);

		await view.selectPreviewFile("about.html");
		await flush();

		expect(scopePosts).toEqual([{ entry: "index.html" }, { entry: "about.html" }]);
		// While the new entry mints, the old entry's scope must stay off screen.
		expect(view.iframeSources()).toHaveLength(0);

		await act(async () => {
			aboutMint.resolve(
				Response.json({
					scope: previewScope(2),
					url: `${API}/preview/${previewScope(2)}/about.html`,
					expiresAt: now + THIRTY_MINUTES,
				}),
			);
		});
		await flush();
		expect(view.iframeSources()).toEqual([`${API}/preview/${previewScope(2)}/about.html`]);

		// The held scope is still inside its five-minute refresh window: the
		// periodic check must not mint a third one.
		now += 60_000;
		await view.firePreviewChecks();
		await flush();
		expect(scopePosts).toHaveLength(2);
	});

	it("never shows a scope that has expired", async () => {
		const projectId = "p3";
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		let scopePosts = 0;
		const expiredUrl = `${API}/preview/${EXPIRED_SCOPE}/index.html`;
		// Every mint after the expired one stays pending: nothing may replace the
		// dead scope on screen until the periodic check mints a new one.
		const pendingMint = Promise.withResolvers<Response>().promise;
		// The daemon's clock need not agree with ours; `localizePreviewScope` re-anchors a
		// fresh mint on the browser clock, so the fixture starts from a real 30-minute lifetime.
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) return Response.json({ files: [htmlFile("index.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST") {
				scopePosts += 1;
				if (scopePosts === 1) {
					return Response.json({ scope: EXPIRED_SCOPE, url: expiredUrl, expiresAt: now + THIRTY_MINUTES });
				}
				return pendingMint;
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();
		expect(view.iframeSources()).toEqual([expiredUrl]);

		// The held scope is now past its expiry; a live re-render must not show it.
		now += THIRTY_MINUTES + 1;
		await deliverLive();
		await deliverLive();
		await flush();
		expect(view.iframeSources()).not.toContain(expiredUrl);
		expect(view.iframeSources()).toHaveLength(0);
		expect(view.domWindow.document.querySelectorAll(".skeleton").length).toBeGreaterThan(0);

		// The 60 s check notices the expiry (or its proximity) and mints again.
		now += 60_000;
		await view.firePreviewChecks();
		await flush();
		expect(scopePosts).toBe(2);
	});

	it("refreshes a lagging server clock in time and swaps to the staged scope without a third mint", async () => {
		const projectId = "p6";
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		let scopePosts = 0;
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) return Response.json({ files: [htmlFile("index.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST") {
				scopePosts += 1;
				const scope = previewScope(scopePosts);
				// The daemon's clock lags this browser by 15 minutes on the first mint:
				// the observed 45 minutes are capped at the contract's 30-minute TTL.
				return Response.json({
					scope,
					url: `${API}/preview/${scope}/index.html`,
					expiresAt: now + (scopePosts === 1 ? 45 * 60_000 : THIRTY_MINUTES),
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();

		expect(scopePosts).toBe(1);
		const firstUrl = `${API}/preview/${previewScope(1)}/index.html`;
		expect(view.iframeSources()).toEqual([firstUrl]);

		// 26 minutes in, the localized 30-minute scope has 4 minutes left: inside the
		// five-minute refresh window, so the periodic check mints a replacement and
		// stages it behind the still-valid scope.
		now += 26 * 60_000;
		await view.firePreviewChecks();
		await flush();
		expect(scopePosts).toBe(2);
		expect(view.iframeSources()).toEqual([firstUrl]);

		// The staged scope is fresh for another 25 minutes: the held scope's expiry
		// promotes it without minting a third time.
		now += 5 * 60_000;
		await view.firePreviewChecks();
		await flush();
		expect(scopePosts).toBe(2);
		expect(view.iframeSources()).toEqual([`${API}/preview/${previewScope(2)}/index.html`]);
	});

	it("re-mints at once when a stale write token bumps the preview epoch", async () => {
		const projectId = "p7";
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		let scopePosts = 0;
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) return Response.json({ files: [htmlFile("index.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST") {
				scopePosts += 1;
				const scope = previewScope(scopePosts);
				return Response.json({
					scope,
					url: `${API}/preview/${scope}/index.html`,
					expiresAt: now + THIRTY_MINUTES,
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();
		expect(scopePosts).toBe(1);
		expect(view.iframeSources()).toEqual([`${API}/preview/${previewScope(1)}/index.html`]);

		// A stale token proves another stats-server process answered: every scope the
		// old one minted is dead, so the epoch must re-mint without waiting for a timer.
		await act(async () => {
			clearOdPreviewScopes();
		});
		await flush();

		expect(scopePosts).toBe(2);
		expect(view.iframeSources()).toEqual([`${API}/preview/${previewScope(2)}/index.html`]);
	});
});

describe("Open Design project export", () => {
	it("lets MP4 export fall back to the project's rendered video when another file is selected", async () => {
		const projectId = "p4";
		const exportBodies: unknown[] = [];
		// `downloadOdExport` revokes the object URL after 30 s; keep that timer out
		// of the test process without touching React's short timers.
		const realSetTimeout = globalThis.setTimeout.bind(globalThis);
		installGlobal("setTimeout", (callback: () => void, delay?: number) => {
			if ((delay ?? 0) >= 30_000) return 0;
			return realSetTimeout(callback, delay);
		});
		vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-download");
		vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`)
				return Response.json({
					files: [
						htmlFile("index.html"),
						{ name: "promo.mp4", path: "promo.mp4", mime: "video/mp4", size: 16, mtime: 2, kind: "file" },
					],
				});
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST")
				return Response.json({
					scope: previewScope(1),
					url: `${API}/preview/${previewScope(1)}/index.html`,
					expiresAt: Date.now() + THIRTY_MINUTES,
				});
			if (path === `${API}/projects/${projectId}/export` && method === "POST") {
				exportBodies.push(jsonBody(init));
				return new Response("rendered-video", {
					headers: {
						"Content-Disposition": 'attachment; filename="promo.mp4"',
						"Content-Type": "video/mp4",
					},
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();

		const exportButton = view.findButton("MP4");
		expect(isDisabled(exportButton)).toBe(false);
		await act(async () => {
			exportButton.click();
		});
		await flush();

		// The selected HTML entry cannot be exported as MP4: omit `fileName` so the
		// proxy's manifest fallback finds the project's rendered video.
		expect(exportBodies).toEqual([{ format: "mp4" }]);

		await view.selectPreviewFile("promo.mp4");
		await flush();
		const mp4Button = view.findButton("MP4");
		expect(isDisabled(mp4Button)).toBe(false);
		await act(async () => {
			mp4Button.click();
		});
		await flush();

		expect(exportBodies).toEqual([{ format: "mp4" }, { format: "mp4", fileName: "promo.mp4" }]);
	});

	it("streams the export into the save picker instead of a blob download", async () => {
		const projectId = "p5";
		const chunks: Uint8Array[] = [];
		const writableCalls = { close: 0, abort: 0 };
		const writable = {
			write(chunk: Uint8Array) {
				chunks.push(chunk);
				return Promise.resolve();
			},
			close() {
				writableCalls.close += 1;
				return Promise.resolve();
			},
			abort() {
				writableCalls.abort += 1;
				return Promise.resolve();
			},
		};
		const pickerOptions: { suggestedName: string }[] = [];
		installGlobal("showSaveFilePicker", async (options: { suggestedName: string }) => {
			pickerOptions.push(options);
			return { createWritable: async () => writable };
		});
		const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unused");

		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) return Response.json({ files: [htmlFile("index.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST")
				return Response.json({
					scope: previewScope(1),
					url: `${API}/preview/${previewScope(1)}/index.html`,
					expiresAt: Date.now() + THIRTY_MINUTES,
				});
			if (path === `${API}/projects/${projectId}/export` && method === "POST") {
				const encoder = new TextEncoder();
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("hello "));
							controller.enqueue(encoder.encode("world"));
							controller.close();
						},
					}),
					{
						headers: {
							"Content-Disposition": 'attachment; filename="deck.zip"',
							"Content-Type": "application/zip",
						},
					},
				);
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();
		await act(async () => {
			view.findButton("ZIP").click();
		});
		await flush();

		// ZIP archives are named after the project; the picker must see that name.
		expect(pickerOptions).toEqual([{ suggestedName: `${projectId}.zip` }]);
		expect(chunks.map(chunk => new TextDecoder().decode(chunk)).join("")).toBe("hello world");
		expect(writableCalls).toEqual({ close: 1, abort: 0 });
		expect(createObjectUrl).not.toHaveBeenCalled();
		const exportActions = view.domWindow.document.querySelector('[aria-describedby="od-export-help"]');
		expect(exportActions?.querySelector(".od-action-status")?.textContent?.trim()).toBe("Downloaded deck.zip");
	});

	it("aborts a streaming download when Cancel download is pressed", async () => {
		const projectId = "p8";
		const chunks: Uint8Array[] = [];
		const writableCalls = { close: 0, abort: 0 };
		const writable = {
			write(chunk: Uint8Array) {
				chunks.push(chunk);
				return Promise.resolve();
			},
			close() {
				writableCalls.close += 1;
				return Promise.resolve();
			},
			abort() {
				writableCalls.abort += 1;
				return Promise.resolve();
			},
		};
		installGlobal("showSaveFilePicker", async () => ({ createWritable: async () => writable }));
		const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unused");

		const exportSignals: AbortSignal[] = [];
		let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`) return Response.json({ files: [htmlFile("index.html")] });
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST")
				return Response.json({
					scope: previewScope(1),
					url: `${API}/preview/${previewScope(1)}/index.html`,
					expiresAt: Date.now() + THIRTY_MINUTES,
				});
			if (path === `${API}/projects/${projectId}/export` && method === "POST") {
				const signal = init?.signal;
				if (signal) exportSignals.push(signal);
				// One chunk, then the daemon stalls with the stream still open. The
				// signal erroring the body mirrors what a real fetch abort does to it;
				// without that the pending read would never settle in this DOM.
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("partial"));
						streamController = controller;
					},
				});
				signal?.addEventListener("abort", () => {
					try {
						streamController?.error(new DOMException("The operation was aborted.", "AbortError"));
					} catch {
						// The stream already finished; there is nothing left to error.
					}
				});
				return new Response(body, {
					headers: {
						"Content-Disposition": 'attachment; filename="deck.zip"',
						"Content-Type": "application/zip",
					},
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();
		await act(async () => {
			view.findButton("ZIP").click();
		});
		await flush();

		// The stream is in flight: one chunk reached the save target, the rest never came.
		expect(chunks).toHaveLength(1);
		const signal = exportSignals[0];
		if (!signal) throw new Error("Expected the export request's abort signal");
		expect(signal.aborted).toBe(false);

		const cancelButton = view.findButton("Cancel download");
		await act(async () => {
			cancelButton.click();
		});
		await flush();

		expect(signal.aborted).toBe(true);
		expect(writableCalls.abort).toBe(1);
		expect(writableCalls.close).toBe(0);
		expect(createObjectUrl).not.toHaveBeenCalled();
		const exportActions = view.domWindow.document.querySelector('[aria-describedby="od-export-help"]');
		expect(exportActions?.querySelector(".od-action-status")?.textContent?.trim()).toBe("Export cancelled");
	});

	it("refuses an empty export instead of saving an empty file", async () => {
		const projectId = "p9";
		const exportBodies: unknown[] = [];
		const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unused");

		installFetch(async (url, init) => {
			const path = pathOf(url);
			const method = (init?.method ?? "GET").toUpperCase();
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/projects/${projectId}`) return projectReply(projectId);
			if (path === `${API}/projects/${projectId}/files`)
				return Response.json({
					files: [
						htmlFile("index.html"),
						{ name: "deck.pdf", path: "deck.pdf", mime: "application/pdf", size: 8, mtime: 2, kind: "pdf" },
					],
				});
			if (path === `${API}/projects/${projectId}/conversations`) return Response.json({ conversations: [] });
			if (path === `${API}/projects/${projectId}/deployments`) return Response.json({ deployments: [] });
			if (path === `${API}/projects/${projectId}/media/tasks`) return Response.json({ tasks: [] });
			if (path === `${API}/projects/${projectId}/preview-scope` && method === "POST")
				return Response.json({
					scope: previewScope(1),
					url: `${API}/preview/${previewScope(1)}/index.html`,
					expiresAt: Date.now() + THIRTY_MINUTES,
				});
			if (path === `${API}/projects/${projectId}/export` && method === "POST") {
				exportBodies.push(jsonBody(init));
				return new Response("", {
					headers: {
						"Content-Disposition": 'attachment; filename="deck.pdf"',
						"Content-Type": "application/pdf",
					},
				});
			}
			return Response.json({});
		});

		const view = await mountDetail(projectId);
		await flush();
		await view.selectPreviewFile("deck.pdf");
		await flush();

		const pdfButton = view.findButton("PDF");
		expect(isDisabled(pdfButton)).toBe(false);
		await act(async () => {
			pdfButton.click();
		});
		await flush();

		expect(exportBodies).toEqual([{ format: "pdf", fileName: "deck.pdf" }]);
		expect(createObjectUrl).not.toHaveBeenCalled();
		const exportActions = view.domWindow.document.querySelector('[aria-describedby="od-export-help"]');
		const status = exportActions?.querySelector(".od-action-status") ?? null;
		expect(status?.getAttribute("role")).toBe("alert");
		expect(status?.textContent).toContain("Open Design returned an empty export");
	});
});
