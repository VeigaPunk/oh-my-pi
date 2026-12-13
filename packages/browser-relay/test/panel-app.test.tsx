/**
 * The panel app's reaction to a schedule firing, driven through a real React root on the lightweight DOM in
 * `@oh-my-pi/pi-utils/dom`: a run that fires while the design surface is up must not pull the user out of it and
 * must not vanish either, while a panel showing nothing takes the run it fired.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PanelEvent, RpcSessionInfo } from "../extension/messages";
import type { WorkerClient } from "../extension/panel/worker-client";

interface ElementLike {
	qualifiedName?: string;
	textContent: string;
	[key: string]: unknown;
	getAttribute(name: string): string | null;
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	click(): void;
}

interface DomWindow {
	document: { getElementById(id: string): ElementLike | null };
	setTimeout: typeof setTimeout;
	clearTimeout: typeof clearTimeout;
	setInterval: typeof setInterval;
	clearInterval: typeof clearInterval;
	HTMLElement: { prototype: object };
	Event: new (type: string, init?: { bubbles?: boolean }) => unknown;
	[key: string]: unknown;
}

const saved = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

/** The panel's globals over a parsed window; timers stay real. */
function installDom(): DomWindow {
	const domWindow = parseHTML(
		'<!doctype html><html><body><div id="root"></div></body></html>',
	) as unknown as DomWindow;
	const source = domWindow as unknown as Record<string, unknown>;
	for (const key of Object.getOwnPropertyNames(domWindow)) {
		if (key in globalThis) continue;
		const value = source[key];
		if (typeof value === "function" || (typeof value === "object" && value !== null)) installGlobal(key, value);
	}
	Object.assign(domWindow, {
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		setInterval: globalThis.setInterval.bind(globalThis),
		clearInterval: globalThis.clearInterval.bind(globalThis),
	});
	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	if (!("navigator" in globalThis)) installGlobal("navigator", { userAgent: "bun" });
	// React reads its input-event fallback through these IE-era hooks; the lightweight DOM has none.
	const proto = domWindow.HTMLElement.prototype;
	Object.defineProperty(proto, "attachEvent", { configurable: true, value: () => {} });
	Object.defineProperty(proto, "detachEvent", { configurable: true, value: () => {} });
	// React reads a controlled `<select>`'s option list through `options`; the lightweight DOM has none.
	Object.defineProperty(proto, "options", {
		configurable: true,
		get(this: ElementLike) {
			return this.qualifiedName === "select" ? this.querySelectorAll("option") : undefined;
		},
	});
	Object.defineProperty(domWindow.document, "compatMode", { configurable: true, value: "CSS1Compat" });
	return domWindow;
}

afterEach(async () => {
	const active = root;
	root = null;
	if (active) await act(async () => active.unmount());
	for (const [name, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	saved.clear();
});

const settle = async (): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 5);
	await act(async () => void (await promise));
};

interface RequestCall {
	op: string;
	fields: Record<string, unknown>;
}

interface Harness {
	container: ElementLike;
	text(): string;
	requests: RequestCall[];
	/** A button by its accessible name, as the header's palette and plus controls carry theirs. */
	click(label: string): Promise<void>;
	/** Deliver one worker event to every panel listener, as the port does. */
	fire(event: PanelEvent): Promise<void>;
}

/** A worker that answers what the app reads at boot and nothing else; requests are recorded. */
async function mountApp(): Promise<Harness> {
	const domWindow = installDom();
	const container = domWindow.document.getElementById("root");
	if (container === null) throw new Error("no test root");

	installGlobal("requestAnimationFrame", (callback: (time: number) => void) =>
		Number(globalThis.setTimeout(() => callback(performance.now()), 0)),
	);
	installGlobal("cancelAnimationFrame", (id: number) => globalThis.clearTimeout(id));
	// The transcript watches its own box; a test harness has no layout to observe.
	installGlobal(
		"ResizeObserver",
		class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		},
	);
	installGlobal(
		"IntersectionObserver",
		class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
			takeRecords(): unknown[] {
				return [];
			}
		},
	);
	installGlobal("chrome", {
		storage: {
			local: { get: async (_key: string) => ({}), set: async (_items: Record<string, unknown>) => undefined },
			session: { get: async (_key: string) => ({}), set: async (_items: Record<string, unknown>) => undefined },
			onChanged: { addListener: (_listener: () => void) => {}, removeListener: (_listener: () => void) => {} },
		},
		tabs: { query: async (_query: unknown) => [] },
	});

	// Imported only now: the collab transcript's custom element subclasses `HTMLElement` at module load.
	const { App } = await import("../extension/panel/app");
	const listeners = new Set<(event: PanelEvent) => void>();
	const requests: RequestCall[] = [];
	const worker = {
		connected: true,
		close(): void {},
		onEvent(listener: (event: PanelEvent) => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		onConnection(_listener: (connected: boolean) => void): () => void {
			return () => undefined;
		},
		request: async (op: string, fields: Record<string, unknown>): Promise<unknown> => {
			requests.push({ op, fields });
			switch (op) {
				case "relayStatus":
					return { connected: false, extensionVersion: undefined, hostError: undefined };
				case "activeTab":
				case "rpcSessions":
				case "collabHosts":
				case "pastSessions":
					return op === "activeTab" ? null : [];
				default:
					return undefined;
			}
		},
	};

	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<App worker={worker as unknown as WorkerClient} windowId={1} />);
	});
	await settle();

	return {
		container,
		text: () => container.textContent,
		requests,
		click: async label => {
			const target = container.querySelectorAll("button").find(entry => entry.getAttribute("aria-label") === label);
			if (target === undefined) throw new Error(`no button labelled ${JSON.stringify(label)}`);
			await act(async () => target.click());
			await settle();
		},
		fire: async event => {
			await act(async () => {
				for (const listener of listeners) listener(event);
			});
			await settle();
		},
	};
}

const SESSION: RpcSessionInfo = {
	sessionKey: "scheduled-run-1",
	cwd: "/tmp/project",
	title: "Weekly report",
	startedAt: 1_700_000_000_000,
	tabIds: [],
};

describe("panel app scheduled runs", () => {
	it("leaves the design surface up and says where the fired run is", async () => {
		const app = await mountApp();
		expect(app.container.querySelector(".pn-surface-design")?.getAttribute("hidden")).toBe("");
		await app.click("Open Design");
		expect(app.container.querySelector(".pn-surface-design")?.getAttribute("hidden")).toBeNull();

		await app.fire({ event: "scheduledRun", shortcutId: "s1", session: SESSION });

		expect(app.container.querySelector(".pn-toasts")).not.toBeNull();
		expect(app.text()).toContain(`Scheduled run “${SESSION.title}” started; open it from the session menu.`);
		// Nothing was pulled over the design surface and no session was attached behind it.
		expect(app.container.querySelector(".pn-surface-design")?.getAttribute("hidden")).toBeNull();
		expect(app.container.querySelector(".pn-session-name")?.textContent).toBe("New chat");
		expect(app.requests.some(entry => entry.op === "rpcOpen")).toBe(false);
		expect(app.requests.some(entry => entry.op === "rpcSend")).toBe(false);
	});

	it("takes a fired run when the panel is showing nothing, without a toast", async () => {
		const app = await mountApp();
		expect(app.container.querySelector(".pn-surface-design")?.getAttribute("hidden")).toBe("");

		await app.fire({ event: "scheduledRun", shortcutId: "s1", session: SESSION });

		// Attaching to a run the worker already started is `rpcSend`; `rpcOpen` would start a different one.
		expect(app.requests.some(entry => entry.op === "rpcSend" && entry.fields.sessionKey === SESSION.sessionKey)).toBe(
			true,
		);
		expect(app.container.querySelector(".pn-session-name")?.textContent).toBe(SESSION.title);
		expect(app.container.querySelector(".pn-toasts")).toBeNull();
		expect(app.text()).not.toContain("open it from the session menu");
	});
});
