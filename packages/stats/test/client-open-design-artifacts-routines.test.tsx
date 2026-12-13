import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML, type DOMWindow } from "@oh-my-pi/pi-utils/dom";
import { act, useCallback, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { invalidateOdQueries } from "../src/client/open-design/invalidate";
import type { OdLocation } from "../src/client/open-design/model";
import { LiveArtifactsView } from "../src/client/open-design/views/LiveArtifactsView";
import { RoutinesView } from "../src/client/open-design/views/RoutinesView";

type FetchInput = string | URL | Request;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;
let originalFetch: typeof fetch | null = null;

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

/** Fresh lightweight DOM with the globals React DOM needs installed. */
function setupDom() {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	// The lightweight DOM has no HTMLSelectElement; React's select updater reads `.options` directly.
	Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
		configurable: true,
		get(this: Element) {
			return this.querySelectorAll("option");
		},
	});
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

/** Route every Open Design read; a handler that returns `undefined` fails the test. */
function stubFetch(handler: (url: string) => Response | Promise<Response> | undefined): void {
	originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: FetchInput) => {
		const url = input instanceof Request ? input.url : String(input);
		const response = handler(url);
		if (response === undefined) throw new Error(`Unexpected Open Design request: ${url}`);
		return response;
	}) as typeof fetch;
}

async function flush(times = 8): Promise<void> {
	for (let i = 0; i < times; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await act(async () => {
			await promise;
		});
	}
}

async function mount(element: ReactElement): Promise<void> {
	const container = globalThis.document.getElementById("root");
	if (!container) throw new Error("Expected the test root");
	root = createRoot(container as unknown as Element);
	const activeRoot = root;
	await act(async () => {
		activeRoot.render(element);
	});
	await flush();
}

async function unmount(): Promise<void> {
	const activeRoot = root;
	if (!activeRoot) return;
	root = null;
	await act(async () => {
		activeRoot.unmount();
	});
}

afterEach(async () => {
	await unmount();
	if (originalFetch) {
		globalThis.fetch = originalFetch;
		originalFetch = null;
	}
	restoreGlobals();
});

function isDisabled(element: Element): boolean {
	// The lightweight DOM exposes button/input members as plain fields.
	const control = element as unknown as HTMLButtonElement;
	return control.disabled === true || element.hasAttribute("disabled");
}

function findButton(document: Document, text: string): Element {
	const button = Array.from(document.querySelectorAll("button")).find(candidate =>
		candidate.textContent?.includes(text),
	);
	if (!button) throw new Error(`Expected a “${text}” button`);
	return button;
}

/** Mirrors the page: `navigate` moves the selected id that is fed back into the view. */
function ArtifactsHarness({ initialId }: { initialId: string }) {
	const [id, setId] = useState<string | null>(initialId);
	const navigate = useCallback((location: OdLocation) => {
		if (location.tab === "artifacts") setId(location.id);
	}, []);
	return <LiveArtifactsView active={true} id={id} navigate={navigate} />;
}

describe("live artifacts project switch", () => {
	it("does not list the previous project's artifacts while the next one loads", async () => {
		invalidateOdQueries();
		const domWindow: DOMWindow = setupDom();
		const projB = Promise.withResolvers<Response>();
		stubFetch(url => {
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/projects")
				return Response.json({
					projects: [
						{ id: "proj-a", name: "A" },
						{ id: "proj-b", name: "B" },
					],
				});
			if (url === "/api/open-design/live-artifacts?projectId=proj-a")
				return Response.json({
					artifacts: [{ id: "art-a", title: "Deck A", status: "active", projectId: "proj-a" }],
				});
			if (url === "/api/open-design/live-artifacts?projectId=proj-b") return projB.promise;
			return undefined;
		});

		await mount(<ArtifactsHarness initialId="proj-a" />);
		const text = () => domWindow.document.body.textContent ?? "";
		expect(text()).toContain("Deck A");

		const select = domWindow.document.querySelector("select");
		if (!select) throw new Error("Expected the project select");
		await act(async () => {
			(select as unknown as HTMLSelectElement).value = "proj-b";
			select.dispatchEvent(new domWindow.Event("change", { bubbles: true }));
		});
		await flush(4);

		// The held query still belongs to proj-a; showing it would build artifacts/B/art-a links.
		expect(domWindow.document.querySelector(".skeleton")).not.toBeNull();
		expect(text()).not.toContain("Deck A");
		expect(text()).not.toContain("art-a");

		projB.resolve(
			Response.json({ artifacts: [{ id: "art-b", title: "Deck B", status: "active", projectId: "proj-b" }] }),
		);
		await flush();
		expect(text()).toContain("Deck B");
	});
});

describe("live artifact detail", () => {
	it("shows a not-found state for an unknown artifact id", async () => {
		invalidateOdQueries();
		const domWindow: DOMWindow = setupDom();
		stubFetch(url => {
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/live-artifacts?projectId=proj-a")
				return Response.json({ artifacts: [{ id: "art-a", title: "Deck A" }] });
			return undefined;
		});

		await mount(<LiveArtifactsView active={true} id="proj-a/art-missing" navigate={() => {}} />);
		expect(domWindow.document.body.textContent ?? "").toContain("Artifact not found");
		expect(domWindow.document.querySelector("iframe")).toBeNull();
		expect(isDisabled(findButton(domWindow.document, "Refresh"))).toBe(true);

		await unmount();
		await mount(<LiveArtifactsView active={true} id="proj-a/art-a" navigate={() => {}} />);
		expect(domWindow.document.querySelector("iframe")).not.toBeNull();
		expect(isDisabled(findButton(domWindow.document, "Refresh"))).toBe(false);
	});
});

describe("routines table", () => {
	it("reads the routine's last run and formats its schedule", async () => {
		invalidateOdQueries();
		const domWindow: DOMWindow = setupDom();
		stubFetch(url => {
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/routines")
				return Response.json({
					routines: [
						{
							id: "r1",
							name: "Daily brief",
							schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
							enabled: true,
							lastRun: {
								runId: "run-1",
								status: "succeeded",
								trigger: "manual",
								startedAt: Date.now() - 60_000,
							},
						},
						{
							id: "r2",
							name: "Never",
							schedule: { kind: "hourly", minute: 5 },
							enabled: false,
							lastRun: null,
						},
					],
				});
			return undefined;
		});

		await mount(<RoutinesView active={true} id={null} navigate={() => {}} />);

		const rows = Array.from(domWindow.document.querySelectorAll("tbody tr"));
		const rowFor = (label: string) => {
			const row = rows.find(candidate => candidate.textContent?.includes(label));
			if (!row) throw new Error(`Expected a row containing “${label}”`);
			return row;
		};
		const cellsOf = (row: Element) => Array.from(row.querySelectorAll("td"));

		const daily = cellsOf(rowFor("Daily brief"));
		expect(daily[2]?.textContent?.trim()).toBe("daily at 09:00 UTC");
		const dailyLastRun = daily[4]?.textContent?.trim() ?? "";
		expect(dailyLastRun).not.toBe("Never");
		expect(dailyLastRun).toContain("minute");

		const never = cellsOf(rowFor("Never"));
		expect(never[2]?.textContent?.trim()).toBe("hourly at :05");
		expect(never[4]?.textContent?.trim()).toBe("Never");
	});

	it("starts one routine without blocking the other row", async () => {
		invalidateOdQueries();
		const domWindow: DOMWindow = setupDom();
		const r1Run = Promise.withResolvers<Response>();
		const r2Run = Promise.withResolvers<Response>();
		const runPosts: string[] = [];
		stubFetch(url => {
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/routines")
				return Response.json({
					routines: [
						{
							id: "r1",
							name: "Daily brief",
							schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
							enabled: true,
							lastRun: null,
						},
						{
							id: "r2",
							name: "Weekly digest",
							schedule: { kind: "weekly", time: "10:00", timezone: "UTC", weekday: 1 },
							enabled: true,
							lastRun: null,
						},
					],
				});
			if (url === "/api/open-design/routines/r1/run") {
				runPosts.push(url);
				return r1Run.promise;
			}
			if (url === "/api/open-design/routines/r2/run") {
				runPosts.push(url);
				return r2Run.promise;
			}
			return undefined;
		});

		await mount(<RoutinesView active={true} id={null} navigate={() => {}} />);

		const rowFor = (label: string) => {
			const row = Array.from(domWindow.document.querySelectorAll("tbody tr")).find(candidate =>
				candidate.textContent?.includes(label),
			);
			if (!row) throw new Error(`Expected a row containing “${label}”`);
			return row;
		};
		const buttonFor = (row: Element) => {
			const button = row.querySelector("button");
			if (!button) throw new Error("Expected the row's run button");
			return button;
		};
		const click = async (button: Element) => {
			await act(async () => {
				button.dispatchEvent(new domWindow.Event("click", { bubbles: true }));
			});
			await flush(2);
		};

		const r1 = rowFor("Daily brief");
		const r2 = rowFor("Weekly digest");
		expect(buttonFor(r1).textContent).toBe("Run now");
		expect(isDisabled(buttonFor(r1))).toBe(false);
		expect(buttonFor(r2).textContent).toBe("Run now");
		expect(isDisabled(buttonFor(r2))).toBe(false);

		await click(buttonFor(r1));
		expect(buttonFor(r1).textContent).toBe("Starting…");
		expect(isDisabled(buttonFor(r1))).toBe(true);
		expect(buttonFor(r2).textContent).toBe("Run now");
		expect(isDisabled(buttonFor(r2))).toBe(false);

		await click(buttonFor(r2));
		expect(buttonFor(r1).textContent).toBe("Starting…");
		expect(buttonFor(r2).textContent).toBe("Starting…");
		expect(runPosts).toEqual(["/api/open-design/routines/r1/run", "/api/open-design/routines/r2/run"]);

		r1Run.resolve(Response.json({}));
		await flush();
		expect(r1.textContent).toContain("Routine run started.");
		expect(buttonFor(r1).textContent).toBe("Run now");
		expect(buttonFor(r2).textContent).toBe("Starting…");

		r2Run.resolve(Response.json({}));
		await flush();
		expect(r2.textContent).toContain("Routine run started.");
	});
});
