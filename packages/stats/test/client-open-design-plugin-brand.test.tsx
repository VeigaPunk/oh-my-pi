import { afterEach, describe, expect, it, vi } from "bun:test";
import { OUTCOME_UNKNOWN_HINT } from "@oh-my-pi/open-design/contract";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { OdLocation } from "../src/client/open-design/model";
import { BrandsView } from "../src/client/open-design/views/BrandsView";
import { PluginsView } from "../src/client/open-design/views/PluginsView";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

interface RecordedCall {
	url: string;
	method: string;
	body: unknown;
}

type Responder = (call: RecordedCall) => Response | Promise<Response>;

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
 * touch: `window` timers (JsonBlock's copy-reset cleanup) and
 * `HTMLSelectElement`'s `.options` (React's select updater reads it directly).
 */
function mountDom() {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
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
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	return domWindow;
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
async function flush(rounds = 8): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function mount(node: ReactNode, domWindow: Window): Promise<void> {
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

describe("Open Design plugin and brand views", () => {
	it("turns applying a plugin into a real project and run", async () => {
		const domWindow = mountDom();
		const navigations: OdLocation[] = [];
		const calls = stubFetch(call => {
			if (call.url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (call.url === "/api/open-design/plugins/plug-1") {
				return Response.json({ plugin: { id: "plug-1", title: "Plug", manifest: {} } });
			}
			if (call.url === "/api/open-design/plugins/plug-1/apply") {
				return Response.json({
					ok: true,
					query: "Make a deck",
					projectMetadata: { name: "Deck project" },
					appliedPlugin: { pluginId: "plug-1", snapshotId: "" },
				});
			}
			if (call.url === "/api/open-design/projects") {
				return Response.json({ project: { id: "proj-9", name: "Deck project" } });
			}
			if (call.url === "/api/open-design/runs") {
				return Response.json({ runId: "run-7", conversationId: "c1" });
			}
			return Response.json({});
		});
		await mount(<PluginsView active id="plug-1" navigate={location => navigations.push(location)} />, domWindow);

		const doc = domWindow.document;
		const apply = findButton(doc, "Create project and run");
		await act(async () => {
			apply.click();
		});
		await flush();

		const writes = calls.filter(call => call.method === "POST").map(call => ({ url: call.url, body: call.body }));
		expect(writes).toEqual([
			{ url: "/api/open-design/plugins/plug-1/apply", body: {} },
			{ url: "/api/open-design/projects", body: { name: "Deck project", pluginId: "plug-1" } },
			{ url: "/api/open-design/runs", body: { projectId: "proj-9", message: "Make a deck" } },
		]);
		const notices = Array.from(doc.querySelectorAll('[role="status"]')).map(node => node.textContent ?? "");
		expect(notices.some(text => text.includes("Created Deck project and started its run"))).toBe(true);

		await act(async () => {
			findButton(doc, "Open run").click();
		});
		await act(async () => {
			findButton(doc, "Open Deck project").click();
		});
		expect(navigations).toEqual([
			{ tab: "runs", id: "run-7" },
			{ tab: "projects", id: "proj-9" },
		]);
	});

	it("keeps the unknown run outcome when the plugin's run never answers", async () => {
		const domWindow = mountDom();
		stubFetch(call => {
			if (call.url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (call.url === "/api/open-design/plugins/plug-1") {
				return Response.json({ plugin: { id: "plug-1", title: "Plug", manifest: {} } });
			}
			if (call.url === "/api/open-design/plugins/plug-1/apply") {
				return Response.json({
					ok: true,
					query: "Make a deck",
					projectMetadata: { name: "Deck project" },
					appliedPlugin: { pluginId: "plug-1", snapshotId: "" },
				});
			}
			if (call.url === "/api/open-design/projects") {
				return Response.json({ project: { id: "proj-9", name: "Deck project" } });
			}
			if (call.url === "/api/open-design/runs") {
				return Response.json(
					{ error: { code: "TIMEOUT", message: "run timed out", outcomeUnknown: true } },
					{ status: 408 },
				);
			}
			return Response.json({});
		});
		await mount(<PluginsView active id="plug-1" navigate={() => {}} />, domWindow);

		await act(async () => {
			findButton(domWindow.document, "Create project and run").click();
		});
		await flush();

		const alerts = Array.from(domWindow.document.querySelectorAll('[role="alert"]')).map(
			node => node.textContent ?? "",
		);
		expect(
			alerts.some(text => text.includes("but its run did not start") && text.includes(OUTCOME_UNKNOWN_HINT)),
		).toBe(true);
	});

	it("reports a run that did not start without hiding the created project", async () => {
		const domWindow = mountDom();
		const navigations: OdLocation[] = [];
		const calls = stubFetch(call => {
			if (call.url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (call.url === "/api/open-design/plugins/plug-1") {
				return Response.json({ plugin: { id: "plug-1", title: "Plug", manifest: {} } });
			}
			if (call.url === "/api/open-design/plugins/plug-1/apply") {
				return Response.json({ ok: true, query: "Make a deck", projectMetadata: { name: "Deck project" } });
			}
			if (call.url === "/api/open-design/projects") {
				return Response.json({ project: { id: "proj-9", name: "Deck project" } });
			}
			if (call.url === "/api/open-design/runs") {
				return Response.json({ error: { code: "DAEMON_ERROR", message: "run engine refused" } }, { status: 500 });
			}
			return Response.json({});
		});
		await mount(<PluginsView active id="plug-1" navigate={location => navigations.push(location)} />, domWindow);

		const doc = domWindow.document;
		await act(async () => {
			findButton(doc, "Create project and run").click();
		});
		await flush();

		const alerts = Array.from(doc.querySelectorAll('[role="alert"]')).map(node => node.textContent ?? "");
		const alert = alerts.find(text => text.includes("but its run did not start"));
		if (alert === undefined) throw new Error(`Expected the run failure alert, saw: ${JSON.stringify(alerts)}`);
		expect(alert).toContain("Created Deck project, but its run did not start");
		expect(alert).toContain("run engine refused");

		// The failed run still proves the project was created and reported by name.
		const run = calls.find(call => call.method === "POST" && call.url === "/api/open-design/runs");
		expect(run?.body).toEqual({ projectId: "proj-9", message: "Make a deck" });
		expect(Array.from(doc.querySelectorAll("button")).some(button => button.textContent?.includes("Open run"))).toBe(
			false,
		);

		await act(async () => {
			findButton(doc, "Open Deck project").click();
		});
		expect(navigations).toEqual([{ tab: "projects", id: "proj-9" }]);
	});

	it("renders status, provenance and guide of a finished brand", async () => {
		const domWindow = mountDom();
		stubFetch(call => {
			if (call.url === "/api/open-design/brands/b1") {
				return Response.json({
					meta: { id: "b1", status: "ready", sourceUrl: "https://example.com", createdAt: 1 },
					brand: { name: "Example", colors: { primary: "#ff5701" } },
					guide: "# Voice\nPlain talk.",
				});
			}
			return Response.json({});
		});
		await mount(<BrandsView active id="b1" navigate={() => {}} />, domWindow);

		const doc = domWindow.document;
		const ready = Array.from(doc.querySelectorAll(".badge")).find(badge => badge.textContent === "ready");
		expect(ready?.getAttribute("data-tone")).toBe("ok");

		const rows = Array.from(doc.querySelectorAll("dl.kv > div")).map(row => ({
			label: row.querySelector("dt")?.textContent ?? "",
			value: (row.querySelector("dd")?.textContent ?? "").trim(),
		}));
		expect(rows).toContainEqual({ label: "meta.sourceUrl", value: "https://example.com" });

		const guideLabel = Array.from(doc.querySelectorAll(".section-label")).find(
			node => node.textContent === "Brand guide",
		);
		expect(guideLabel).toBeDefined();
		expect(guideLabel?.parentElement?.querySelector("pre.code-block")?.textContent).toBe("# Voice\nPlain talk.");
	});

	it("refreshes the list while a brand is extracting and stops afterwards", async () => {
		vi.useFakeTimers();
		const domWindow = mountDom();
		let brandRequests = 0;
		stubFetch(call => {
			if (call.url === "/api/open-design/brands") {
				brandRequests++;
				return Response.json({
					brands:
						brandRequests === 1
							? [{ meta: { id: "b1", status: "extracting" }, brand: null }]
							: [{ meta: { id: "b1", status: "ready" }, brand: { name: "Example" } }],
				});
			}
			return Response.json({});
		});
		await mount(<BrandsView active id={null} navigate={() => {}} />, domWindow);

		const doc = domWindow.document;
		const tile = doc.querySelector(".od-tile");
		expect(brandRequests).toBe(1);
		expect(tile?.textContent).toContain("extracting");

		await act(async () => {
			vi.advanceTimersByTime(5_000);
		});
		await flush(10);
		expect(brandRequests).toBe(2);
		expect(tile?.textContent).toContain("Example");
		expect(tile?.textContent).toContain("ready");
		expect(tile?.textContent).not.toContain("extracting");

		await act(async () => {
			vi.advanceTimersByTime(15_000);
		});
		await flush(10);
		expect(brandRequests).toBe(2);
	});
});
