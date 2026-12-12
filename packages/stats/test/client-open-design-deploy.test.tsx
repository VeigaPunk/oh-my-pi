import { afterEach, describe, expect, it } from "bun:test";
import { type DOMWindow, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { OdProjectFile } from "../src/client/open-design/types";
import { ProjectDetail } from "../src/client/open-design/views/ProjectDetail";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

interface RecordedCall {
	url: string;
	method: string;
	body: Record<string, unknown> | null;
}

const FILES: OdProjectFile[] = [
	{ name: "index.html", size: 120, mtime: 1_700_000_000_000, kind: "html", mime: "text/html" },
	{ name: "about.html", size: 80, mtime: 1_700_000_000_000, kind: "html", mime: "text/html" },
];

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
const realFetch = globalThis.fetch;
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

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
		});
		root = null;
	}
	globalThis.fetch = realFetch;
	restoreGlobals();
});

interface MountOptions {
	projectId: string;
	files: OdProjectFile[];
	/** Answer a deploy write; returning null falls through to the read routes. */
	intercept?: (call: RecordedCall) => Response | Promise<Response> | null;
}

interface Mounted {
	domWindow: DOMWindow;
	calls: RecordedCall[];
}

async function mountProject(options: MountOptions): Promise<Mounted> {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>');
	// The lightweight DOM has no HTMLSelectElement; React's select updater reads `.options` directly.
	Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
		configurable: true,
		get(this: Element) {
			return this.querySelectorAll("option");
		},
	});
	// The page mints preview scopes on an interval, and JsonBlock resets its copy notice on a timeout.
	Object.defineProperties(domWindow, {
		setTimeout: {
			configurable: true,
			value: (callback: () => void, delay?: number) => globalThis.setTimeout(callback, delay) as unknown as number,
		},
		clearTimeout: { configurable: true, value: (handle?: number) => globalThis.clearTimeout(handle) },
		setInterval: { configurable: true, value: () => 0 },
		clearInterval: { configurable: true, value: () => {} },
	});
	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("navigator", domWindow.navigator);
	installGlobal("Node", domWindow.Node);
	installGlobal("Element", domWindow.Element);
	installGlobal("HTMLElement", domWindow.HTMLElement);
	installGlobal("SVGElement", domWindow.SVGElement);
	installGlobal(
		"ResizeObserver",
		class MockResizeObserver {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		},
	);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	const calls: RecordedCall[] = [];
	const projectBase = `/api/open-design/projects/${options.projectId}`;
	const stub = async (input: FetchInput, init?: FetchInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		const method = (init?.method ?? "GET").toUpperCase();
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
		const call: RecordedCall = { url, method, body };
		calls.push(call);
		if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
		const intercepted = options.intercept?.(call);
		if (intercepted) return intercepted;
		if (method === "POST" && url === `${projectBase}/preview-scope`)
			return Response.json({ scope: "scope-1", url: "about:blank#scope-1", expiresAt: Date.now() + 30 * 60_000 });
		if (url === projectBase)
			return Response.json({
				project: {
					id: options.projectId,
					name: "Demo project",
					skillId: null,
					designSystemId: null,
					createdAt: 1,
					updatedAt: 1,
				},
			});
		if (url === `${projectBase}/files`) return Response.json({ files: options.files });
		if (url === `${projectBase}/deployments`) return Response.json({ deployments: [] });
		if (url === `${projectBase}/conversations`) return Response.json({ conversations: [] });
		if (url.startsWith(`${projectBase}/media/tasks`)) return Response.json({ tasks: [] });
		return Response.json({});
	};
	globalThis.fetch = stub as unknown as typeof fetch;

	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<ProjectDetail projectId={options.projectId} active onBack={() => {}} onNavigate={() => {}} />);
	});
	return { domWindow, calls };
}

/** Let fetched data and their renders settle. */
async function flush(times = 10): Promise<void> {
	for (let i = 0; i < times; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await act(() => promise);
	}
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (condition()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await act(() => promise);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

function required(domWindow: DOMWindow, selector: string): Element {
	const element = domWindow.document.querySelector(selector);
	if (!element) throw new Error(`Expected ${selector}`);
	return element;
}

function button(domWindow: DOMWindow, text: string, scope?: Element): HTMLButtonElement {
	const search = scope ?? domWindow.document.body;
	const found = Array.from(search.querySelectorAll("button")).find(
		candidate => candidate.textContent?.trim() === text,
	);
	if (!found) throw new Error(`Expected a “${text}” button`);
	return found as unknown as HTMLButtonElement;
}

/** The lightweight DOM models buttons as plain members, so `disabled` may be either form. */
interface Disableable {
	disabled?: boolean;
}

function isDisabled(element: Element): boolean {
	const control = element as unknown as Disableable;
	return control.disabled === true || element.hasAttribute("disabled");
}

async function click(element: Element): Promise<void> {
	// The lightweight DOM has Element.click(); the browser lib only declares it on HTMLElement.
	const control = element as unknown as HTMLElement;
	await act(async () => {
		control.click();
	});
}

async function choose(domWindow: DOMWindow, select: Element, value: string): Promise<void> {
	// The lightweight DOM has no HTMLSelectElement; its HTMLElement carries the value field.
	const control = select as unknown as HTMLSelectElement;
	await act(async () => {
		control.value = value;
		select.dispatchEvent(new domWindow.Event("change", { bubbles: true }));
	});
}

function targetLabels(domWindow: DOMWindow): (string | undefined)[] {
	return Array.from(domWindow.document.querySelectorAll('[aria-label="Deploy target"] [role="radio"]')).map(radio =>
		radio.textContent?.trim(),
	);
}

function checkedTarget(domWindow: DOMWindow): string | undefined {
	const checked = domWindow.document.querySelector('[aria-label="Deploy target"] [role="radio"][aria-checked="true"]');
	return checked?.textContent?.trim();
}

function targetRadio(domWindow: DOMWindow, label: string): Element {
	const found = Array.from(domWindow.document.querySelectorAll('[aria-label="Deploy target"] [role="radio"]')).find(
		radio => radio.textContent?.trim() === label,
	);
	if (!found) throw new Error(`Expected a “${label}” deploy target`);
	return found;
}

function hasPreflightResult(domWindow: DOMWindow): boolean {
	return Array.from(domWindow.document.querySelectorAll("button")).some(
		candidate => candidate.textContent?.trim() === "Preflight result",
	);
}

describe("Open Design deploy", () => {
	it("offers Production only for a provider that deploys it", async () => {
		const { domWindow } = await mountProject({ projectId: "p1-targets", files: FILES });
		await flush(4);

		expect(targetLabels(domWindow)).toEqual(["Preview"]);
		expect(checkedTarget(domWindow)).toBe("Preview");
		const provider = required(domWindow, 'select[aria-label="Deploy provider"]');

		await choose(domWindow, provider, "cloudflare-pages");
		expect(targetLabels(domWindow)).toEqual(["Preview", "Production"]);

		await click(targetRadio(domWindow, "Production"));
		expect(checkedTarget(domWindow)).toBe("Production");

		// Vercel deploys previews only: the offered target disappears and the
		// stale production choice falls back instead of being sent.
		await choose(domWindow, provider, "vercel-self");
		expect(targetLabels(domWindow)).toEqual(["Preview"]);
		expect(checkedTarget(domWindow)).toBe("Preview");
	});

	it("sends the provider and the target it offers", async () => {
		const { domWindow, calls } = await mountProject({
			projectId: "p1",
			files: FILES,
			intercept: call => {
				if (call.method !== "POST") return null;
				if (call.url.endsWith("/deploy/preflight"))
					return Response.json({ providerId: call.body?.providerId, entry: call.body?.fileName, files: [] });
				if (call.url.endsWith("/deploy"))
					return Response.json({ id: "deploy-1", url: "https://example.test/site" });
				return null;
			},
		});
		const preflightBodies = () =>
			calls
				.filter(call => call.method === "POST" && call.url === "/api/open-design/projects/p1/deploy/preflight")
				.map(call => call.body);
		const deployBodies = () =>
			calls
				.filter(call => call.method === "POST" && call.url === "/api/open-design/projects/p1/deploy")
				.map(call => call.body);

		await waitFor(() => !isDisabled(button(domWindow, "Preflight")), "the file selection");
		await click(button(domWindow, "Preflight"));
		await waitFor(() => preflightBodies().length === 1, "the preflight request");
		expect(preflightBodies()).toEqual([{ fileName: "index.html", providerId: "vercel-self" }]);

		await click(button(domWindow, "Deploy"));
		await click(button(domWindow, "Deploy", required(domWindow, '[role="dialog"]')));
		await waitFor(() => deployBodies().length === 1, "the deploy request");
		expect(deployBodies()[0]).toEqual({
			fileName: "index.html",
			target: "preview",
			providerId: "vercel-self",
		});

		await waitFor(() => !isDisabled(button(domWindow, "Deploy")), "the deploy action");
		await choose(domWindow, required(domWindow, 'select[aria-label="Deploy provider"]'), "cloudflare-pages");
		await click(targetRadio(domWindow, "Production"));
		await click(button(domWindow, "Deploy"));
		await click(button(domWindow, "Deploy", required(domWindow, '[role="dialog"]')));
		await waitFor(() => deployBodies().length === 2, "the production deploy request");
		expect(deployBodies()[1]).toEqual({
			fileName: "index.html",
			target: "production",
			providerId: "cloudflare-pages",
		});
	});

	it("renders structured DocumentPreview JSON instead of putting it in an iframe", async () => {
		const files: OdProjectFile[] = [
			...FILES,
			{
				name: "deck.docx",
				path: "deck.docx",
				mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				size: 9,
				mtime: 1,
				kind: "document",
			},
		];
		const { domWindow } = await mountProject({
			projectId: "p-docs",
			files,
			intercept: call =>
				call.url.endsWith("/files/deck.docx/preview")
					? Response.json({
							kind: "document",
							title: "Deck outline",
							sections: [{ title: "Summary", lines: ["First point"] }],
						})
					: null,
		});
		await flush();
		await choose(domWindow, required(domWindow, 'select[aria-label="Preview file"]'), "deck.docx");
		await waitFor(() => (domWindow.document.body.textContent ?? "").includes("First point"), "the document body");
		expect(domWindow.document.querySelector("iframe")).toBeNull();
		expect(
			domWindow.document.querySelector('[role="region"][aria-label="Document preview: Deck outline"]'),
		).not.toBeNull();
	});

	it("keeps a preflight answer for a previous file off the new selection", async () => {
		let resolveFirst: ((response: Response) => void) | null = null;
		const preflightBodies: (Record<string, unknown> | null)[] = [];
		const { domWindow } = await mountProject({
			projectId: "p1-preflight",
			files: FILES,
			intercept: call => {
				if (call.method !== "POST" || !call.url.endsWith("/deploy/preflight")) return null;
				preflightBodies.push(call.body);
				if (preflightBodies.length === 1) {
					const { promise, resolve } = Promise.withResolvers<Response>();
					resolveFirst = resolve;
					return promise;
				}
				if (preflightBodies.length === 2)
					return Response.json({ providerId: "vercel-self", entry: "index.html", files: [] });
				return Response.json({ providerId: "vercel-self", entry: "about.html", files: [] });
			},
		});

		await waitFor(() => !isDisabled(button(domWindow, "Preflight")), "the file selection");
		await click(button(domWindow, "Preflight"));
		await waitFor(() => preflightBodies.length === 1, "the first preflight request");

		// Move to another file while index.html's answer is still on its way.
		await choose(domWindow, required(domWindow, 'select[aria-label="Preview file"]'), "about.html");
		await waitFor(
			() => (domWindow.document.body.textContent ?? "").includes("Deploying about.html"),
			"about.html to be selected",
		);
		await act(async () => {
			resolveFirst?.(Response.json({ providerId: "vercel-self", entry: "index.html", files: [] }));
			resolveFirst = null;
		});
		await waitFor(() => !isDisabled(button(domWindow, "Preflight")), "the first preflight to finish");
		await flush(3);
		expect(preflightBodies[0]).toEqual({ fileName: "index.html", providerId: "vercel-self" });
		expect(hasPreflightResult(domWindow)).toBe(false);

		// A plan the daemon echoes for another entry is not the current file's plan either.
		await click(button(domWindow, "Preflight"));
		await waitFor(() => preflightBodies.length === 2, "the second preflight request");
		expect(preflightBodies[1]).toEqual({ fileName: "about.html", providerId: "vercel-self" });
		await waitFor(() => !isDisabled(button(domWindow, "Preflight")), "the second preflight to finish");
		await flush(3);
		expect(hasPreflightResult(domWindow)).toBe(false);

		await click(button(domWindow, "Preflight"));
		await waitFor(() => preflightBodies.length === 3, "the third preflight request");
		expect(preflightBodies[2]).toEqual({ fileName: "about.html", providerId: "vercel-self" });
		await waitFor(() => hasPreflightResult(domWindow), "the matching preflight result");
		expect(button(domWindow, "Preflight result").textContent?.trim()).toBe("Preflight result");
	});
});
