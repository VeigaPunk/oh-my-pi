/**
 * The header's session button names and the Open Design action's state, driven through a real React root on the
 * lightweight DOM in `@oh-my-pi/pi-utils/dom` (the same window `open-design-panel.test.tsx` installs, with the
 * IE-era hooks React's input fallback asks for).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Header, type HeaderProps } from "../extension/panel/header";

interface ElementLike {
	qualifiedName?: string;
	textContent: string;
	[key: string]: unknown;
	getAttribute(name: string): string | null;
	setAttribute(name: string, value: string): void;
	removeAttribute(name: string): void;
	querySelector(selector: string): ElementLike | null;
	querySelectorAll(selector: string): ElementLike[];
	dispatchEvent(event: unknown): boolean;
	click(): void;
	value: string;
}

interface DomWindow {
	document: { getElementById(id: string): ElementLike | null };
	setTimeout: typeof setTimeout;
	clearTimeout: typeof clearTimeout;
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

/** A DOM window with the header's globals installed; timers stay real. */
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

	const proto = domWindow.HTMLElement.prototype;
	// React's input-event fallback (taken whenever `oninput` is not a document property) focuses a field through
	// these IE-era hooks; the lightweight DOM has none.
	Object.defineProperty(proto, "attachEvent", { configurable: true, value: () => {} });
	Object.defineProperty(proto, "detachEvent", { configurable: true, value: () => {} });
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

const settle = (): Promise<void> => act(async () => void (await new Promise(done => setTimeout(done, 5))));

/** The header needs a title and a surface; everything else is empty or a no-op. */
const BASE: HeaderProps = {
	title: "Build a pricing page",
	working: false,
	openDesign: false,
	onOpenDesign: () => {},
	hosts: [],
	rpcSessions: [],
	attached: null,
	recentDirs: [],
	defaultCwd: "/tmp/example",
	switcherOpen: false,
	onSwitcher: () => {},
	onAttach: () => {},
	onOpenRpc: () => {},
	onNewIn: () => {},
	onNewChat: () => {},
	pastSessions: null,
	onResume: () => {},
	more: [],
};

interface HeaderHandle {
	container: ElementLike;
	sessionButton(): ElementLike;
	/** A button labelled exactly `label` by its `aria-label`. */
	labelledButton(label: string): ElementLike | undefined;
}

async function mountHeader(overrides: Partial<HeaderProps> = {}): Promise<HeaderHandle> {
	const domWindow = installDom();
	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("no #root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<Header {...BASE} {...overrides} />);
	});
	await settle();
	return {
		container,
		sessionButton: () => {
			const button = container.querySelector(".pn-session-btn");
			if (!button) throw new Error("no .pn-session-btn");
			return button;
		},
		labelledButton: label =>
			container.querySelectorAll("button").find(button => button.getAttribute("aria-label") === label),
	};
}

describe("panel header session button", () => {
	for (const openDesign of [true, false]) {
		it(`names the session button after the visible title on the ${openDesign ? "design" : "chat"} surface`, async () => {
			const header = await mountHeader({ openDesign, title: "Build a pricing page" });
			const button = header.sessionButton();
			expect(button.getAttribute("aria-label")).toBe("Chat sessions — Build a pricing page");
			expect(button.getAttribute("aria-haspopup")).toBe("listbox");
			const name = button.querySelector(".pn-session-name");
			expect(name?.textContent).toBe("Build a pricing page");
			expect(button.textContent).not.toContain("Open Design");
		});
	}

	it("keeps the Open Design action active on the design surface", async () => {
		const header = await mountHeader({ openDesign: true });
		const active = header.labelledButton("Open Design");
		expect(active?.getAttribute("type")).toBe("button");
		expect(String(active?.getAttribute("class"))).toContain("pn-icon-btn--on");
	});

	it("keeps the Open Design action inactive on the chat surface", async () => {
		const header = await mountHeader({ openDesign: false });
		const inactive = header.labelledButton("Open Design");
		expect(inactive?.getAttribute("type")).toBe("button");
		expect(String(inactive?.getAttribute("class"))).not.toContain("pn-icon-btn--on");
	});
});
