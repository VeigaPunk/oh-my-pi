import { afterEach, describe, expect, it } from "bun:test";
import { type DOMWindow, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ArtifactBody, FileTable } from "../src/tool-render/tools/open-design";

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installWindow(window: DOMWindow): void {
	const globals: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		Node: window.Node,
		Element: window.Element,
		HTMLElement: window.HTMLElement,
		HTMLIFrameElement: window.HTMLIFrameElement,
		SVGElement: window.SVGElement,
		Event: window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [name, value] of Object.entries(globals)) {
		originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
	}
}

async function mount(node: ReactNode): Promise<DOMWindow> {
	const window = parseHTML('<html><body><div id="root"></div></body></html>').window;
	installWindow(window);
	const container = window.document.getElementById("root");
	if (!container) throw new Error("Expected a test root");
	root = createRoot(container as unknown as Element);
	await act(async () => root?.render(node));
	return window;
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals.clear();
});

describe("open_design interactions", () => {
	it("expands only a sandboxed CSP preview and removes it on collapse", async () => {
		const content = '<meta http-equiv=refresh content="0;url=https://evil.test/"><p>Safe</p>';
		const window = await mount(
			<ArtifactBody details={{ kind: "artifact", id: "p/index.html", name: "index.html", content }} />,
		);
		const document = window.document;
		const toggle = document.querySelector(".tv-od-preview-toggle") as unknown as HTMLButtonElement;
		expect(document.querySelector("iframe")).toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await act(async () => toggle.click());
		const iframe = document.querySelector("iframe");
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
		expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
		expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(iframe?.getAttribute("loading")).toBe("lazy");
		expect(iframe?.hasAttribute("src")).toBe(false);
		expect(iframe?.getAttribute("srcdoc")).toContain("default-src 'none'");
		expect(iframe?.getAttribute("srcdoc")).not.toContain("evil.test");
		expect(toggle.getAttribute("aria-controls")).toBe(iframe?.id ?? null);
		await act(async () => toggle.click());
		expect(document.querySelector("iframe")).toBeNull();
	});

	it("expands and collapses the real file table after eight rows", async () => {
		const files = Array.from({ length: 9 }, (_, index) => ({ name: `page-${index}.html` }));
		const window = await mount(<FileTable files={files} total={9} />);
		const document = window.document;
		expect(document.querySelectorAll(".tv-od-file-row")).toHaveLength(8);
		const toggle = document.querySelector(".tv-expand") as unknown as HTMLButtonElement;
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await act(async () => toggle.click());
		expect(document.querySelectorAll(".tv-od-file-row")).toHaveLength(9);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.getAttribute("aria-controls")).toBe(document.querySelector("table")?.id ?? null);
		await act(async () => toggle.click());
		expect(document.querySelectorAll(".tv-od-file-row")).toHaveLength(8);
	});
});
