import { afterEach, beforeEach, expect, it } from "bun:test";
import { type Document as DOMDocument, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { captureTab, clipTab } from "../extension/worker/capture";
import { OVERLAY_HOST_TAG, type PickResult } from "../extension/messages";
import { preserveChrome } from "./helpers/Ubrowserrel1";

// A real 1x1 PNG: the data URL chrome.tabs.captureVisibleTab would return.
const PNG_DATA_URL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = Uint8Array.from(atob(PNG_DATA_URL.slice(PNG_DATA_URL.indexOf(",") + 1)), char => char.charCodeAt(0));
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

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

class TestOffscreenCanvas {
	constructor(
		readonly width: number,
		readonly height: number,
	) {}

	getContext(kind: string): { drawImage(): void } | null {
		return kind === "2d" ? { drawImage() {} } : null;
	}

	async convertToBlob(): Promise<Blob> {
		return new Blob([PNG_BYTES], { type: "image/png" });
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
let switchToOnPick: number | null;
let events: string[];
let updates: Array<{ tabId: number; active?: boolean }>;
let captures: Array<{ windowId: number; activeTabId: number }>;

beforeEach(() => {
	restoreChrome = preserveChrome();
	restoreImages = installImageGlobals();
	tabsById = new Map([
		[1, { id: 1, windowId: 1, active: true, url: "https://one.example/", title: "One" }],
		[2, { id: 2, windowId: 1, active: false, url: "https://two.example/", title: "Two" }],
	]);
	pageDocument = null;
	servedHtml = "<html><body>canned</body></html>";
	switchToOnPick = null;
	events = [];
	updates = [];
	captures = [];
	const activeIn = (windowId: number) => [...tabsById.values()].find(tab => tab.windowId === windowId && tab.active);
	const setActive = (id: number) => {
		for (const tab of tabsById.values()) tab.active = tab.id === id;
	};
	const snapshot = (tab: TabState) => ({ ...tab });

	Reflect.set(globalThis, "chrome", {
		tabs: {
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
			sendMessage: async (_id: number, message: { omp?: string; op?: string }) => {
				if (message?.omp === "overlay" && message.op === "pick") {
					events.push("pick");
					// Let the pick be in flight, then the user switches to another tab.
					await Promise.resolve();
					if (switchToOnPick !== null) {
						setActive(switchToOnPick);
						events.push(`switch:${switchToOnPick}`);
					}
					return ELEMENT_PICK;
				}
				if (message?.omp === "overlay" && (message.op === "hide" || message.op === "show")) return true;
				return undefined;
			},
			captureVisibleTab: async (windowId: number) => {
				const active = activeIn(windowId);
				captures.push({ windowId, activeTabId: active?.id ?? -1 });
				events.push(`capture:${active?.id ?? -1}`);
				return PNG_DATA_URL;
			},
		},
		scripting: {
			executeScript: async (options: { func?: Function; args?: unknown[]; files?: string[] }) => {
				if (!options.func) return [];
				// Only the HTML test parses a page; the screenshot tests take a canned result.
				if (!pageDocument) return [{ result: servedHtml }];
				// Run the serialized injected function with `document` bound to the parsed page.
				const run = new Function("document", "args", `return (${options.func.toString()})(...args);`) as (
					document: DOMDocument,
					args: unknown[],
				) => unknown;
				return [{ result: run(pageDocument, options.args ?? []) }];
			},
		},
	});
});

afterEach(() => {
	restoreChrome();
	restoreImages();
});

function pngHeader(base64: string): number[] {
	return [...Buffer.from(base64, "base64").subarray(0, 8)];
}

it("leaves omp's overlay host out of a clip's HTML without touching the live page", async () => {
	const { document } = parseHTML(`
		<html><head><title>Shop</title></head><body>
			<main id="page"><h1>Hello</h1></main>
			<${OVERLAY_HOST_TAG} data-omp="overlay"><div>host</div></${OVERLAY_HOST_TAG}>
		</body></html>`);
	pageDocument = document;
	const clip = await clipTab(1, { selection: false, screenshot: false });
	expect(clip?.html).toContain('<main id="page">');
	expect(clip?.html).toContain("<h1>Hello</h1>");
	expect(clip?.html).not.toContain(`<${OVERLAY_HOST_TAG}`);
	// The injected function clones: the page still carries the overlay's live element.
	expect(document.querySelector(OVERLAY_HOST_TAG)).not.toBeNull();
	expect(document.documentElement?.outerHTML).toContain(`<${OVERLAY_HOST_TAG}`);
});

it("serializes a page without an overlay host unchanged", async () => {
	const { document } = parseHTML("<html><head><title>Plain</title></head><body><p>Hello</p></body></html>");
	pageDocument = document;
	const clip = await clipTab(1, { selection: false, screenshot: false });
	expect(clip?.html).toBe(document.documentElement?.outerHTML);
});

it("activates the clipped tab again before the screenshot when the user switched away during the pick", async () => {
	switchToOnPick = 2;
	const clip = await clipTab(1, { selection: true, screenshot: true });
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
	const clip = await clipTab(1, { selection: true, screenshot: true });
	expect(pngHeader(clip!.screenshotPng!)).toEqual(PNG_SIGNATURE);
	expect(updates).toEqual([]);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
});

it("activates a non-active tab before a viewport capture", async () => {
	tabsById.get(1)!.active = false;
	tabsById.get(2)!.active = true;
	const capture = await captureTab(1, "viewport");
	expect(capture?.tabId).toBe(1);
	expect(pngHeader(capture!.image.data)).toEqual(PNG_SIGNATURE);
	expect(updates).toEqual([{ tabId: 1, active: true }]);
	expect(captures).toEqual([{ windowId: 1, activeTabId: 1 }]);
	expect(events.indexOf("update:1")).toBeLessThan(events.indexOf("capture:1"));
});
