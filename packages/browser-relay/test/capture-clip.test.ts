import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type Document as DOMDocument, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { captureTab, clipTab } from "../extension/worker/capture";
import { OVERLAY_HOST_TAG, type PickResult } from "../extension/messages";
import { Favicon } from "../extension/overlay/favicon";
import { cancelPick } from "../extension/worker/picks";
import { preserveChrome } from "./helpers/Ubrowserrel1";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A structurally valid PNG header at the requested pixel size; decoding only needs IHDR. */
function testPng(width: number, height: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(33);
	bytes.set(PNG_SIGNATURE);
	const view = new DataView(bytes.buffer);
	view.setUint32(8, 13);
	bytes.set([0x49, 0x48, 0x44, 0x52], 12);
	view.setUint32(16, width);
	view.setUint32(20, height);
	return bytes;
}

function pngDataUrl(width: number, height: number): string {
	return `data:image/png;base64,${Buffer.from(testPng(width, height)).toString("base64")}`;
}

/** PNG pixel size from the IHDR chunk: Bun has no createImageBitmap, so the test decodes the real header. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.length < 24 || PNG_SIGNATURE.some((byte, index) => view.getUint8(index) !== byte))
		throw new Error("captureVisibleTab did not return a PNG data URL");
	return { width: view.getUint32(16), height: view.getUint32(20) };
}

class TestBitmap {
	constructor(
		readonly width: number,
		readonly height: number,
	) {}

	close(): void {}
}

let drawCalls: number[][] = [];

class TestOffscreenCanvas {
	constructor(
		readonly width: number,
		readonly height: number,
	) {}

	getContext(kind: string): { drawImage(...args: number[]): void } | null {
		return kind === "2d"
			? {
					drawImage(...args: number[]): void {
						drawCalls.push(args);
					},
				}
			: null;
	}

	async convertToBlob(): Promise<Blob> {
		return new Blob([testPng(this.width, this.height)], { type: "image/png" });
	}
}

/** Bun 1.4 has no createImageBitmap/OffscreenCanvas; these shims decode a real PNG header and re-emit it. */
function installImageGlobals(): () => void {
	const saved = new Map<string, PropertyDescriptor | undefined>();
	for (const key of ["createImageBitmap", "OffscreenCanvas"])
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Reflect.set(globalThis, "createImageBitmap", async (source: Blob) => {
		const { width, height } = pngSize(new Uint8Array(await source.arrayBuffer()));
		return new TestBitmap(width, height);
	});
	Reflect.set(globalThis, "OffscreenCanvas", TestOffscreenCanvas);
	return () => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
}

interface TabState {
	id: number;
	windowId: number;
	active: boolean;
	url: string;
	title: string;
}

const ELEMENT_PICK: PickResult = {
	kind: "element",
	rect: { x: 0, y: 0, width: 10, height: 10 },
	viewport: { width: 100, height: 100 },
	descriptor: "<div>",
	html: "<div>x</div>",
};

let restoreChrome: () => void;
let restoreImages: () => void;
let tabsById: Map<number, TabState>;
let pageDocument: DOMDocument | null;
let servedHtml: string;
let servedUrl: string;
let servedViewport: { width: number; height: number };
let documentId: string;
let documentIdAfterPick: string | null;
let pickResult: PickResult | null;
let pickMessages: { includeHtml?: boolean; pickId?: string }[];
let scriptRuns: number;
let captureSize: { width: number; height: number };
/** Chrome's error text when `captureVisibleTab` refuses; null when it captures. */
let screenshotFailure: string | null;
/** Another tab Chrome brings to the front while it services `captureVisibleTab`, after the image is taken. */
let switchToOnCapture: number | null;
/** Another tab Chrome brings to the front while it services `captureVisibleTab`, back again before it answers. */
let switchAwayAndBackOnCapture: number | null;
/** Chrome's error text when the clip's preflight injection is refused; null when it runs. */
let preflightFailure: string | null;
/** `tabs.onActivated` listeners the code under test registered. */
let activatedListeners: Set<(info: { tabId: number; windowId: number }) => void>;
/** The page's overlay, answering `hide` and `show` as the content script does. */
let overlayCommand: ((op: "hide" | "show") => void) | null;
let switchToOnPick: number | null;
let events: string[];
let updates: Array<{ tabId: number; active?: boolean }>;
let captures: Array<{ windowId: number; activeTabId: number }>;
/** A picker whose `sendMessage` never answers, like a frozen renderer still showing the pick. */
let pickHangs: boolean;
/** The clip's preflight injection never answers; `releasePreflight` lets a test end it late. */
let preflightHangs: boolean;
let releasePreflight: (() => void) | null;
/** The overlay's `hide` never answers. */
let hideHangs: boolean;
/** The compositor's `captureVisibleTab` never answers. */
let captureHangs: boolean;
/** The clip's page-serializing injection never answers. */
let scriptHangs: boolean;
let hideSends: number;
let captureCalls: number;

beforeEach(() => {
	restoreChrome = preserveChrome();
	restoreImages = installImageGlobals();
	tabsById = new Map([
		[1, { id: 1, windowId: 1, active: true, url: "https://one.example/", title: "One" }],
		[2, { id: 2, windowId: 1, active: false, url: "https://two.example/", title: "Two" }],
	]);
	pageDocument = null;
	servedHtml = "<html><body>canned</body></html>";
	servedUrl = "https://one.example/";
	servedViewport = { width: 100, height: 100 };
	documentId = "document-one";
	documentIdAfterPick = null;
	pickResult = ELEMENT_PICK;
	pickMessages = [];
	scriptRuns = 0;
	captureSize = { width: 100, height: 100 };
	screenshotFailure = null;
	switchToOnCapture = null;
	switchAwayAndBackOnCapture = null;
	preflightFailure = null;
	activatedListeners = new Set();
	overlayCommand = null;
	drawCalls = [];
	switchToOnPick = null;
	events = [];
	updates = [];
	captures = [];
	pickHangs = false;
	preflightHangs = false;
	releasePreflight = null;
	hideHangs = false;
	captureHangs = false;
	scriptHangs = false;
	hideSends = 0;
	captureCalls = 0;
	const activeIn = (windowId: number) => [...tabsById.values()].find(tab => tab.windowId === windowId && tab.active);
	const setActive = (id: number) => {
		const windowId = tabsById.get(id)!.windowId;
		for (const tab of tabsById.values()) {
			if (tab.windowId === windowId) tab.active = tab.id === id;
		}
		for (const listener of activatedListeners) listener({ tabId: id, windowId });
	};
	const snapshot = (tab: TabState) => ({ ...tab });

	Reflect.set(globalThis, "chrome", {
		tabs: {
			onActivated: {
				addListener: (listener: (info: { tabId: number; windowId: number }) => void) =>
					activatedListeners.add(listener),
				removeListener: (listener: (info: { tabId: number; windowId: number }) => void) =>
					activatedListeners.delete(listener),
			},
			get: async (id: number) => {
				const tab = tabsById.get(id);
				if (!tab) throw new Error(`No tab with id: ${id}`);
				return snapshot(tab);
			},
			update: async (id: number, props: { active?: boolean }) => {
				events.push(`update:${id}`);
				updates.push({ tabId: id, active: props.active });
				if (props.active) setActive(id);
				return snapshot(tabsById.get(id)!);
			},
			sendMessage: async (
				_id: number,
				message: { omp?: string; op?: string; includeHtml?: boolean; pickId?: string },
			) => {
				if (message?.omp === "overlay" && message.op === "pick") {
					events.push("pick");
					pickMessages.push({ includeHtml: message.includeHtml, pickId: message.pickId });
					if (pickHangs) return new Promise<never>(() => {});
					// Let the pick be in flight, then the user switches to another tab.
					await Promise.resolve();
					if (switchToOnPick !== null) {
						setActive(switchToOnPick);
						events.push(`switch:${switchToOnPick}`);
					}
					if (documentIdAfterPick !== null) documentId = documentIdAfterPick;
					if (message.includeHtml !== true) {
						if (pickResult === null) return null;
						const { html: _html, ...descriptorOnly } = pickResult as Extract<PickResult, { kind: "element" }>;
						return descriptorOnly;
					}
					return pickResult;
				}
				if (message?.omp === "overlay" && message.op === "hide") {
					hideSends++;
					if (hideHangs) return new Promise<never>(() => {});
					overlayCommand?.("hide");
					return true;
				}
				if (message?.omp === "overlay" && message.op === "show") {
					overlayCommand?.("show");
					return true;
				}
				return undefined;
			},
			captureVisibleTab: async (windowId: number) => {
				captureCalls++;
				if (screenshotFailure !== null) throw new Error(screenshotFailure);
				if (captureHangs) return new Promise<never>(() => {});
				const original = activeIn(windowId);
				if (switchAwayAndBackOnCapture !== null) setActive(switchAwayAndBackOnCapture);
				const active = activeIn(windowId);
				captures.push({ windowId, activeTabId: active?.id ?? -1 });
				events.push(`capture:${active?.id ?? -1}`);
				if (switchAwayAndBackOnCapture !== null && original) setActive(original.id);
				if (switchToOnCapture !== null) {
					setActive(switchToOnCapture);
					events.push(`switch:${switchToOnCapture}`);
				}
				return pngDataUrl(captureSize.width, captureSize.height);
			},
		},
		scripting: {
			executeScript: async (options: { func?: Function; args?: unknown[]; files?: string[] }) => {
				if (!options.func) return [];
				scriptRuns++;
				const preflight = (options.args?.length ?? 0) === 0;
				if (preflight && preflightFailure !== null) throw new Error(preflightFailure);
				if (preflight && preflightHangs) {
					const held = Promise.withResolvers<void>();
					releasePreflight = held.resolve;
					await held.promise;
				}
				if (!preflight && scriptHangs) return new Promise<never>(() => {});
				// Only the HTML test parses a page; the screenshot tests take canned results mirroring both injections.
				if (!pageDocument) {
					const result =
						(options.args?.length ?? 0) === 0
							? { url: servedUrl }
							: {
									html: servedHtml,
									url: servedUrl,
									title: "Served",
									viewport: servedViewport,
								};
					return [{ result, documentId }];
				}
				// Run the serialized injected function with `document` bound to the parsed page.
				class TestDOMParser {
					parseFromString(html: string): DOMDocument {
						return parseHTML(html).document;
					}
				}
				const run = new Function(
					"document",
					"DOMParser",
					"location",
					"window",
					"args",
					`return (${options.func.toString()})(...args);`,
				) as (
					document: DOMDocument,
					parser: typeof TestDOMParser,
					location: { href: string },
					window: { innerWidth: number; innerHeight: number },
					args: unknown[],
				) => unknown;
				return [
					{
						result: run(
							pageDocument,
							TestDOMParser,
							{ href: servedUrl },
							{ innerWidth: servedViewport.width, innerHeight: servedViewport.height },
							options.args ?? [],
						),
						documentId,
					},
				];
			},
		},
	});
});

afterEach(() => {
	vi.useRealTimers();
	restoreChrome();
	restoreImages();
});

function pngHeader(base64: string): number[] {
	return [...Buffer.from(base64, "base64").subarray(0, 8)];
}

/**
 * Let pending microtasks run without touching the clock, so a test can wait for a step to start. Bun's `vi` has sync
 * timer advance only; a fired timer's reactions settle the same way.
 */
async function waitForMicrotasks(condition: () => boolean): Promise<void> {
	for (let turn = 0; turn < 1_000; turn++) {
		if (condition()) return;
		await Promise.resolve();
	}
	if (!condition()) throw new Error("the expected asynchronous step never started");
}

it("leaves omp's overlay host out of a clip's HTML without touching the live page", async () => {
	const { document } = parseHTML(`
		<html><head><title>Shop</title></head><body>
			<main id="page"><h1>Hello</h1></main>
			<${OVERLAY_HOST_TAG} data-omp="overlay"><div>host</div></${OVERLAY_HOST_TAG}>
		</body></html>`);
	pageDocument = document;
	const clip = await clipTab(1, 1, { selection: false, screenshot: false });
	expect(clip?.html).toContain('<main id="page">');
	expect(clip?.html).toContain("<h1>Hello</h1>");
	expect(clip?.html).not.toContain(`<${OVERLAY_HOST_TAG}`);
	// The injected function serializes into an inert document: the live page keeps the overlay's element.
	expect(document.querySelector(OVERLAY_HOST_TAG)).not.toBeNull();
	expect(document.documentElement?.outerHTML).toContain(`<${OVERLAY_HOST_TAG}`);
});

it("serializes a page without an overlay host unchanged", async () => {
	const { document } = parseHTML("<html><head><title>Plain</title></head><body><p>Hello</p></body></html>");
	pageDocument = document;
	const clip = await clipTab(1, 1, { selection: false, screenshot: false });
	expect(clip?.html).toBe(document.documentElement?.outerHTML);
});

it("activates the clipped tab again before the screenshot when the user switched away during the pick", async () => {
	switchToOnPick = 2;
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(clip?.html).toBe(servedHtml);
	expect(clip?.selectionHtml).toBe("<div>x</div>");
	expect(pngHeader(clip!.screenshotPng!)).toEqual(PNG_SIGNATURE);
	expect(updates).toEqual([{ tabId: 1, active: true }]);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
	const order = ["pick", "switch:2", "update:1", "capture:1"].map(event => events.indexOf(event));
	expect(order.every(index => index >= 0)).toBe(true);
	expect(order).toEqual([...order].sort((left, right) => left - right));
});

it("does not reactivate a tab that stayed active while the pick ran", async () => {
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(pngHeader(clip!.screenshotPng!)).toEqual(PNG_SIGNATURE);
	expect(updates).toEqual([]);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
});

it("activates a non-active tab before a viewport capture", async () => {
	tabsById.get(1)!.active = false;
	tabsById.get(2)!.active = true;
	const capture = await captureTab(1, 1, "viewport");
	expect(capture?.tabId).toBe(1);
	expect(pngHeader(capture!.image.data)).toEqual(PNG_SIGNATURE);
	expect(updates).toEqual([{ tabId: 1, active: true }]);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
	expect(events.indexOf("update:1")).toBeLessThan(events.indexOf("capture:1"));
});

it("activates a background tab before the clip picker", async () => {
	tabsById.get(1)!.active = false;
	tabsById.get(2)!.active = true;
	await clipTab(1, 1, { selection: true, screenshot: false });
	expect(updates[0]).toEqual({ tabId: 1, active: true });
	expect(events.indexOf("update:1")).toBeLessThan(events.indexOf("pick"));
});

it("crops a picked element using the screenshot's device-pixel scale", async () => {
	captureSize = { width: 200, height: 200 };
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(pngSize(Buffer.from(clip!.screenshotPng!, "base64"))).toEqual({ width: 20, height: 20 });
	expect(drawCalls).toHaveLength(1);
	expect(drawCalls[0]?.slice(1, 5)).toEqual([0, 0, 20, 20]);
	expect(drawCalls[0]?.slice(5)).toEqual([0, 0, 20, 20]);
	expect(pickMessages).toEqual([{ includeHtml: true, pickId: expect.any(String) }]);
});

it("falls back to a full viewport screenshot when the page size changed during the pick", async () => {
	servedViewport = { width: 200, height: 200 };
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(pngSize(Buffer.from(clip!.screenshotPng!, "base64"))).toEqual({ width: 100, height: 100 });
	expect(drawCalls).toEqual([]);
});

it.each([
	[
		"This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.",
		"Chrome allows two screenshots a second; try again in a moment.",
	],
	[
		"The 'activeTab' permission is not in effect because this extension has not been in invoked.",
		"Chrome does not let extensions read or capture this page.",
	],
	["Cannot access a chrome:// URL", "Chrome does not let extensions read or capture this page."],
	[
		'Cannot access contents of url "file:///home/user/secret.html". Extension manifest must request permission to access this host.',
		'Chrome blocks extensions from local files; turn on "Allow access to file URLs" for omp.',
	],
	["Taking screenshots has been disabled", "Screenshots are turned off by browser policy."],
	["Failed to capture tab: view is invisible", "The tab was not visible, so Chrome had nothing to capture."],
	["No tab with id: 1.", "The tab was closed."],
	["Tabs cannot be edited right now (user may be dragging a tab).", "Chrome was busy moving a tab; try again."],
	["Failed to capture tab: image readback failed", "Chrome could not capture this tab."],
	["", "Chrome could not capture this tab."],
])("keeps the clip and reports Chrome's %p screenshot refusal as %p", async (chromeText, copy) => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		screenshotFailure = chromeText;
		const clip = await clipTab(1, 1, { selection: true, screenshot: true });
		expect(clip?.html).toBe(servedHtml);
		expect(clip?.screenshotPng).toBeUndefined();
		expect(clip?.screenshotError).toBe(copy);
		// Chrome's own text (which can name the page's URL) stays in the worker log.
		expect(warn).toHaveBeenCalledWith("omp clip: screenshot failed:", chromeText);
	} finally {
		warn.mockRestore();
	}
});

it("discards a clip screenshot when another tab came to the front during the capture", async () => {
	switchToOnCapture = 2;
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
	expect(clip?.html).toBe(servedHtml);
	expect(clip?.selectionHtml).toBe("<div>x</div>");
	expect(clip?.screenshotPng).toBeUndefined();
	expect(clip?.screenshotError).toBe("Another tab was selected while the screenshot was taken; please retry.");
});

it("fails a tab capture when another tab came to the front during the capture", async () => {
	switchToOnCapture = 2;
	await expect(captureTab(1, 1, "viewport")).rejects.toThrow("Another tab was selected");
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
});

it("discards a clip screenshot when another tab came to the front and left again during the capture", async () => {
	switchAwayAndBackOnCapture = 2;
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	// Chrome took the other tab's image, and the clipped tab is in front again by the time it answers.
	expect(captures).toEqual([{ windowId: 1, activeTabId: 2 }]);
	expect(tabsById.get(1)?.active).toBe(true);
	expect(clip?.html).toBe(servedHtml);
	expect(clip?.screenshotPng).toBeUndefined();
	expect(clip?.screenshotError).toBe("Another tab was selected while the screenshot was taken; please retry.");
	expect(activatedListeners.size).toBe(0);
});

it("fails a tab capture when another tab came to the front and left again during the capture", async () => {
	switchAwayAndBackOnCapture = 2;
	await expect(captureTab(1, 1, "viewport")).rejects.toThrow(
		"Another tab was selected while the screenshot was taken; please retry.",
	);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 2 }]);
	expect(activatedListeners.size).toBe(0);
});

it("keeps a screenshot when only another window's tab was activated during the capture", async () => {
	tabsById.set(3, { id: 3, windowId: 2, active: false, url: "https://elsewhere.example/", title: "Else" });
	switchAwayAndBackOnCapture = 3;
	const capture = await captureTab(1, 1, "viewport");
	expect(pngHeader(capture!.image.data)).toEqual(PNG_SIGNATURE);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
});

it.each([
	["Cannot access a chrome:// URL", "Chrome does not let extensions read or capture this page."],
	["The extensions gallery cannot be scripted.", "Chrome does not let extensions read or capture this page."],
	[
		"Cannot access a chrome-extension:// URL of different extension",
		"Chrome does not let extensions read or capture this page.",
	],
	[
		"This page cannot be scripted due to an ExtensionsSettings policy.",
		"Browser policy blocks extensions on this site.",
	],
	[
		'Cannot access contents of url "https://bank.example/account?id=42". Extension manifest must request permission to access this host.',
		"omp has no access to this page; check its Site access on chrome://extensions.",
	],
	[
		'Cannot access contents of url "file:///home/user/secret.html". Extension manifest must request permission to access this host.',
		'Chrome blocks extensions from local files; turn on "Allow access to file URLs" for omp.',
	],
	["Frame with ID 0 is showing error page", "The tab shows an error page; reload it and try again."],
	["Frame with ID 0 was removed.", "The page navigated away; try again."],
	["No tab with id: 1.", "The tab was closed."],
	["Something new at https://bank.example/account?id=42", "Chrome could not read this page."],
])("fails a clip Chrome refuses to script with %p as %p, keeping Chrome's text out of it", async (chromeText, copy) => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		preflightFailure = chromeText;
		const settled = await clipTab(1, 1, { selection: true, screenshot: true }).then(
			() => null,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(settled).toBe(copy);
		expect(settled).not.toContain("bank.example");
		expect(warn).toHaveBeenCalledWith("omp clip failed:", chromeText);
		expect(pickMessages).toEqual([]);
		expect(captures).toEqual([]);
	} finally {
		warn.mockRestore();
	}
});

it("fails a tab capture Chrome refuses with short copy, keeping Chrome's text in the log", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const chromeText =
			'Cannot access contents of url "https://bank.example/account?id=42". Extension manifest must request permission to access this host.';
		screenshotFailure = chromeText;
		await expect(captureTab(1, 1, "viewport")).rejects.toThrow(
			"omp has no access to this page; check its Site access on chrome://extensions.",
		);
		expect(warn).toHaveBeenCalledWith("omp capture failed:", chromeText);
	} finally {
		warn.mockRestore();
	}
});

describe("a clip while omp is working in the tab", () => {
	const GLOBALS = ["document", "window", "location"] as const;
	const saved = new Map<string, PropertyDescriptor | undefined>();

	/** Bind the overlay's favicon to the parsed page, as the content script sees it, and mark the session working. */
	function workingFavicon(document: DOMDocument): Favicon {
		const values = { document, window: { setTimeout, clearTimeout }, location: { href: servedUrl } };
		for (const name of GLOBALS) {
			saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
		}
		const favicon = new Favicon();
		favicon.set(true);
		// The overlay's hide and show conceal and restore the favicon swap along with its shadow chrome.
		overlayCommand = op => favicon.conceal(op === "hide");
		return favicon;
	}

	afterEach(() => {
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
		saved.clear();
	});

	it("copies the page's own icon link, not the omp mark", async () => {
		const { document } = parseHTML(
			'<html><head><link rel="icon" href="/own.png"></head><body><p>Hello</p></body></html>',
		);
		pageDocument = document;
		const favicon = workingFavicon(document);
		expect(document.querySelector("link")?.getAttribute("href")).toStartWith("data:image/svg+xml,");

		const clip = await clipTab(1, 1, { selection: false, screenshot: false });
		const copied = parseHTML(clip?.html ?? "").document.querySelectorAll("link");
		expect(copied.map(link => [link.getAttribute("rel"), link.getAttribute("href")])).toEqual([["icon", "/own.png"]]);
		expect(clip?.html).not.toContain("data:image/svg+xml");
		// The session is still working: the mark is back on the live tab once the clip has its copy.
		expect(document.querySelector("link")?.getAttribute("href")).toStartWith("data:image/svg+xml,");
		favicon.dispose();
	});

	it("leaves out the icon link omp added to a page that declares none", async () => {
		const { document } = parseHTML("<html><head><title>Plain</title></head><body><p>Hello</p></body></html>");
		pageDocument = document;
		const favicon = workingFavicon(document);
		expect(document.querySelector("link")).not.toBeNull();

		const clip = await clipTab(1, 1, { selection: false, screenshot: true });
		expect(clip?.html).not.toContain("<link");
		expect(clip?.html).not.toContain("data:image/svg+xml");
		expect(document.querySelector("link")).not.toBeNull();
		favicon.dispose();
	});
});

it("rejects a clip whose document changed while the user was picking", async () => {
	documentIdAfterPick = "document-two";
	await expect(clipTab(1, 1, { selection: true, screenshot: true })).rejects.toThrow("page changed");
	expect(captures).toEqual([]);
});

it("does not read HTML or capture after the picker is cancelled", async () => {
	pickResult = null;
	const clip = await clipTab(1, 1, { selection: true, screenshot: true });
	expect(clip).toBeNull();
	expect(scriptRuns).toBe(1);
	expect(captures).toEqual([]);
});

it("refuses a tab outside the panel's window before it scripts or captures anything", async () => {
	tabsById.set(3, { id: 3, windowId: 2, active: true, url: "https://elsewhere.example/", title: "Else" });
	await expect(clipTab(1, 3, { selection: false, screenshot: false })).rejects.toThrow("panel's window");
	// The preflight injection is the clip path's first scripting call, and it never ran.
	expect(scriptRuns).toBe(0);
	await expect(captureTab(1, 3, "viewport")).rejects.toThrow("panel's window");
	expect(captures).toEqual([]);
}, 5_000);

it("redacts secret input values from a clip's copy without changing the live page", async () => {
	const { document } = parseHTML(`
		<html><body><form>
			<input type="password" name="password" value="hunter2">
			<input type="hidden" name="csrf" value="token-123">
			<input autocomplete="section-a current-password" name="user-password" value="stale-pass">
			<input type="text" name="q" value="normal">
			<textarea name="t">secret text</textarea>
		</form></body></html>`);
	pageDocument = document;
	const clip = await clipTab(1, 1, { selection: false, screenshot: false });
	const html = clip?.html ?? "";
	expect(html).not.toContain("hunter2");
	expect(html).not.toContain("token-123");
	expect(html).not.toContain("stale-pass");
	expect(html).toContain('value="normal"');
	// A textarea's text is content, not an attribute secret: the clip keeps it on purpose.
	expect(html).toContain("secret text");
	// Only the inert copy is redacted; the page the user is on keeps its prefilled value.
	expect(document.querySelector('input[name="password"]')?.getAttribute("value")).toBe("hunter2");
}, 5_000);

it("serializes open shadow roots as declarative shadow DOM without changing the live page", async () => {
	const { document } = parseHTML('<html><body><section id="host"><span>light</span></section></body></html>');
	const host = document.querySelector("#host")!;
	// An explicit body keeps the markup under `document.body`; a bare fragment would parse as the document element.
	const shadow = parseHTML('<body><div><p id="inner">shadow text</p><section id="nested"></section></div></body>')
		.document.body;
	Object.defineProperty(host, "shadowRoot", { value: shadow, configurable: true });
	const nested = shadow.querySelector("#nested");
	expect(nested).not.toBeNull();
	Object.defineProperty(nested!, "shadowRoot", {
		value: parseHTML("<body><em>nested shadow</em></body>").document.body,
		configurable: true,
	});
	pageDocument = document;
	const clip = await clipTab(1, 1, { selection: false, screenshot: false });
	expect(clip?.html).toContain('<template shadowrootmode="open">');
	expect(clip?.html).toContain("shadow text");
	expect(clip?.html).toContain("nested shadow");
	expect(host.querySelector("template")).toBeNull();
}, 5_000);

it("ends a pending pick locally when it is cancelled, with no timer and no late capture", async () => {
	pickHangs = true;
	const pending = clipTab(1, 1, { selection: true, screenshot: false }, "pick-cancel");
	await waitForMicrotasks(() => pickMessages.length === 1);
	expect(cancelPick("pick-cancel")).toBe(true);
	// The cancel resolves the wait itself: neither the picker nor a clock ever answers.
	expect(await pending).toBeNull();
	expect(captures).toEqual([]);
}, 5_000);

it("sends no pick when the cancel arrives while the preflight is still pending", async () => {
	preflightHangs = true;
	const pending = clipTab(1, 1, { selection: true, screenshot: false }, "pick-early");
	await waitForMicrotasks(() => releasePreflight !== null);
	expect(cancelPick("pick-early")).toBe(true);
	// The preflight is raced against the cancel: the clip ends now, and the injection's late answer is dropped.
	expect(await pending).toBeNull();
	expect(pickMessages).toEqual([]);
	expect(captures).toEqual([]);
	releasePreflight!();
}, 5_000);

it("captures after the overlay hide deadline instead of waiting on a silent overlay", async () => {
	vi.useFakeTimers();
	try {
		hideHangs = true;
		const pending = captureTab(1, 1, "viewport");
		await waitForMicrotasks(() => hideSends === 1);
		vi.advanceTimersByTime(300);
		const capture = await pending;
		expect(capture?.tabId).toBe(1);
		expect(pngHeader(capture!.image.data)).toEqual(PNG_SIGNATURE);
	} finally {
		vi.clearAllTimers();
		vi.useRealTimers();
	}
}, 5_000);

it("fails a capture that never answers at the compositor's 20 s deadline", async () => {
	vi.useFakeTimers();
	try {
		captureHangs = true;
		// Bun's `expect(...).rejects` blocks under fake timers, so settle the promise by hand and inspect its message.
		const settled = captureTab(1, 1, "viewport").then(
			() => null,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await waitForMicrotasks(() => captureCalls === 1);
		vi.advanceTimersByTime(20_000);
		expect(await settled).toBe("The page did not answer in time; reload it and try again.");
	} finally {
		vi.clearAllTimers();
		vi.useRealTimers();
	}
}, 5_000);

it("fails a clip whose page serialization never answers at the 30 s deadline", async () => {
	vi.useFakeTimers();
	try {
		scriptHangs = true;
		const settled = clipTab(1, 1, { selection: false, screenshot: false }).then(
			() => null,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await waitForMicrotasks(() => scriptRuns === 2);
		vi.advanceTimersByTime(30_000);
		expect(await settled).toBe("The page did not answer in time; reload it and try again.");
	} finally {
		vi.clearAllTimers();
		vi.useRealTimers();
	}
}, 5_000);
