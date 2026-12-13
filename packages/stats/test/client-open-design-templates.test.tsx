import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type DOMWindow, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { invalidateOdQueries } from "../src/client/open-design/invalidate";
import { TemplatesView } from "../src/client/open-design/views/TemplatesView";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

interface RecordedCall {
	url: string;
	method: string;
	body: unknown;
}

type Responder = (call: RecordedCall) => Response | Promise<Response>;

const API = "/api/open-design";
const PHOTO_PROMPT = "A bridge at dusk, 35mm";

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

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

/**
 * The query cache is module-global and keyed by the Open Design generation, so
 * an earlier test's template list would otherwise answer a later test's mount.
 * Writes bump it too; a test that writes is already isolated, but this keeps
 * tests that do not write from sharing a cache entry with the one before.
 */
beforeEach(() => {
	invalidateOdQueries();
});

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
		});
		root = null;
	}
	vi.useRealTimers();
	restoreGlobals();
});

/**
 * The lightweight DOM hosts React but lacks the browser globals these views
 * touch: `window` timers (the drawer's copy-reset cleanup), `HTMLSelectElement`'s
 * `.options` (React's select updater reads it directly), a clipboard, and a
 * ResizeObserver for `Segmented`.
 */
function mountDom(copied: string[]): DOMWindow {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	Object.defineProperty(domWindow.navigator, "clipboard", {
		configurable: true,
		value: {
			writeText: async (text: string) => {
				copied.push(text);
			},
		},
	});
	Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
		configurable: true,
		get(this: Element) {
			return this.querySelectorAll("option");
		},
	});
	for (const name of ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const) {
		Object.defineProperty(domWindow, name, {
			configurable: true,
			value: (globalThis[name] as (...args: never[]) => unknown).bind(globalThis),
		});
	}
	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("navigator", domWindow.navigator);
	installGlobal("Node", domWindow.Node);
	installGlobal("Element", domWindow.Element);
	installGlobal("HTMLElement", domWindow.HTMLElement);
	installGlobal("SVGElement", domWindow.SVGElement);
	installGlobal("ResizeObserver", NoopResizeObserver);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	return domWindow;
}

/** Proxy path without its query string; only list reads carry one here. */
function pathOf(url: string): string {
	return url.split("?")[0] ?? url;
}

function stubFetch(respond: Responder): RecordedCall[] {
	const calls: RecordedCall[] = [];
	const stub = async (input: FetchInput, init?: FetchInit): Promise<Response> => {
		const call: RecordedCall = {
			url: input instanceof Request ? input.url : String(input),
			method: (init?.method ?? "GET").toUpperCase(),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null),
		};
		calls.push(call);
		return respond(call);
	};
	installGlobal("fetch", stub);
	return calls;
}

/** Let every settled fetch promise and React update in the current act queue run. */
async function flush(rounds = 12): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function mount(node: ReactNode, domWindow: DOMWindow): Promise<void> {
	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(node);
	});
	await flush();
}

function findButton(doc: Document, text: string): HTMLButtonElement {
	const button = Array.from(doc.querySelectorAll("button")).find(candidate => candidate.textContent?.includes(text));
	if (!button) {
		const seen = Array.from(doc.querySelectorAll("button")).map(candidate => candidate.textContent);
		throw new Error(`Expected a “${text}” button, saw: ${JSON.stringify(seen)}`);
	}
	return button as unknown as HTMLButtonElement;
}

function isDisabled(button: HTMLButtonElement): boolean {
	return button.disabled || button.hasAttribute("disabled");
}

describe("Open Design prompt template drawer", () => {
	it("shows the prompt body, copies it, and seeds the project with it", async () => {
		const copied: string[] = [];
		const domWindow = mountDom(copied);
		const calls = stubFetch(call => {
			const path = pathOf(call.url);
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/prompt-templates`) {
				return Response.json({
					promptTemplates: [
						{ id: "photo-1", surface: "image", title: "Photo recipe", summary: "Studio light" },
					],
				});
			}
			if (path === `${API}/prompt-templates/image/photo-1`) {
				return Response.json({
					promptTemplate: {
						id: "photo-1",
						surface: "image",
						title: "Photo recipe",
						prompt: PHOTO_PROMPT,
					},
				});
			}
			if (path === `${API}/projects`) return Response.json({ project: { id: "p-new", name: "Photo recipe" } });
			return Response.json({});
		});
		await mount(<TemplatesView active id="prompt:photo-1" navigate={() => {}} />, domWindow);

		const doc = domWindow.document;
		expect(doc.body.textContent).toContain(PHOTO_PROMPT);

		const detailReads = calls.filter(
			call => call.method === "GET" && pathOf(call.url) === `${API}/prompt-templates/image/photo-1`,
		);
		expect(detailReads).toHaveLength(1);

		await act(async () => {
			findButton(doc, "Copy prompt").click();
		});
		await flush();
		expect(copied).toEqual([PHOTO_PROMPT]);
		expect(findButton(doc, "Copied").textContent).toContain("Copied");

		await act(async () => {
			findButton(doc, "Create project").click();
		});
		await flush();

		const creates = calls.filter(call => call.method === "POST" && pathOf(call.url) === `${API}/projects`);
		expect(creates).toHaveLength(1);
		expect(creates[0]?.body).toMatchObject({
			name: "Photo recipe",
			metadata: {
				kind: "image",
				promptTemplate: {
					id: "photo-1",
					surface: "image",
					title: "Photo recipe",
					prompt: PHOTO_PROMPT,
					summary: "Studio light",
				},
			},
		});
	});

	it("never seeds a project when the prompt body fetch fails", async () => {
		const domWindow = mountDom([]);
		const calls = stubFetch(call => {
			const path = pathOf(call.url);
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/prompt-templates`) {
				return Response.json({
					promptTemplates: [
						{ id: "photo-1", surface: "image", title: "Photo recipe", summary: "Studio light" },
					],
				});
			}
			if (path === `${API}/prompt-templates/image/photo-1`) {
				return Response.json(
					{ error: { code: "NOT_FOUND", message: "prompt template not found" } },
					{ status: 404 },
				);
			}
			return Response.json({});
		});
		await mount(<TemplatesView active id="prompt:photo-1" navigate={() => {}} />, domWindow);

		const doc = domWindow.document;
		expect(isDisabled(findButton(doc, "Create project"))).toBe(true);
		expect(isDisabled(findButton(doc, "Create & open run form"))).toBe(true);

		const alerts = Array.from(doc.querySelectorAll('[role="alert"]')).map(node => node.textContent ?? "");
		expect(alerts.some(text => text.includes("prompt template not found"))).toBe(true);

		expect(
			calls.filter(call => call.method === "POST" && pathOf(call.url) === `${API}/projects`),
		).toHaveLength(0);
	});

	it("keys the detail read by the template's surface", async () => {
		const domWindow = mountDom([]);
		const calls = stubFetch(call => {
			const path = pathOf(call.url);
			if (path === `${API}/session`) return Response.json({ token: "test-token" });
			if (path === `${API}/prompt-templates`) {
				return Response.json({ promptTemplates: [{ id: "clip-1", surface: "video", title: "Clip recipe" }] });
			}
			if (path === `${API}/prompt-templates/video/clip-1`) {
				return Response.json({
					promptTemplate: {
						id: "clip-1",
						surface: "video",
						title: "Clip recipe",
						prompt: "A rooftop chase, 24fps",
					},
				});
			}
			return Response.json({});
		});
		await mount(<TemplatesView active id="prompt:clip-1" navigate={() => {}} />, domWindow);

		expect(
			calls.some(
				call => call.method === "GET" && pathOf(call.url) === `${API}/prompt-templates/video/clip-1`,
			),
		).toBe(true);
		expect(domWindow.document.querySelector("pre.code-block")?.textContent).toBe("A rooftop chase, 24fps");
	});
});
