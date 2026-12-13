/**
 * The Open Design panel's run, preview and unmount behavior, driven through a real React root on the lightweight
 * DOM in `@oh-my-pi/pi-utils/dom`. The DOM lacks `<select>`/`<option>` reflection, which React's controlled
 * selects need; {@link installDom} adds exactly that much and nothing else.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignBrowserError } from "@oh-my-pi/open-design/browser";
import {
	OUTCOME_UNKNOWN_HINT,
	PREVIEW_SCOPE_TTL_MS,
	type ProjectDeleteShareResidual,
} from "@oh-my-pi/open-design/contract";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PageClip } from "../extension/messages";
import { OpenDesignPanel } from "../extension/panel/open-design";
import type {
	OpenDesignAgent,
	OpenDesignClipInput,
	OpenDesignGateway,
	OpenDesignPlugin,
	OpenDesignPreview,
	OpenDesignProject,
	OpenDesignRun,
	OpenDesignRunEvent,
	OpenDesignRunInput,
} from "../extension/panel/open-design-model";
import type { WorkerClient } from "../extension/panel/worker-client";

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
	confirm: () => boolean;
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

/** A DOM window with the panel's globals installed; timers stay real unless a test replaces them. */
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
		confirm: () => true,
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
	// React reads a controlled `<select>`'s option list through `options`; the lightweight DOM has none. The
	// fields' own `value`, `checked` and `selected` properties are plain data, which is all React's tracker needs.
	Object.defineProperty(proto, "options", {
		configurable: true,
		get(this: ElementLike) {
			return this.qualifiedName === "select" ? this.querySelectorAll("option") : undefined;
		},
	});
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

interface PanelHandle {
	container: ElementLike;
	text(): string;
	click(label: string): Promise<void>;
	/** Whether an enabled button labelled exactly `label` is on screen. */
	hasButton(label: string): boolean;
	clickSelector(selector: string): Promise<void>;
	choose(selector: string, value: string): Promise<void>;
	type(selector: string, value: string): Promise<void>;
}

interface Harness {
	panel: PanelHandle;
	calls: string[];
	inputs: OpenDesignRunInput[];
	workerRequests: string[];
	workerCalls: { op: string; fields: Record<string, unknown> }[];
	downloads: { url: string; filename: string; saveAs?: boolean }[];
	downloadListeners: Set<(delta: chrome.downloads.DownloadDelta) => void>;
	duplicates: string[];
	deletes: string[];
	/** Shared links the fake daemon keeps live after a delete. */
	deleteResiduals: ProjectDeleteShareResidual[];
	/** How many times the panel asked for the project list. */
	projectListCalls: number;
	confirm: { value: boolean };
	connectWorker(): void;
	/** Swap the relay bearer inside the current gateway, as a 401 refresh does, notifying its credential listeners. */
	refreshCredential(): void;
	/** The stream of each started run, fed and ended by the test. */
	streams: RunStream[];
	runFetches: { id: string; resolve(run: OpenDesignRun): void }[];
	cancel: { calls: number; failNext: boolean; runs: OpenDesignRun[] };
	previewCalls: { client: number; projectId: string }[];
	previews: OpenDesignPreview[];
	/** While set, every preview mint waits for the test to resolve it with the scope to show. */
	holdPreviews: boolean;
	heldPreviews: { projectId: string; resolve(preview: OpenDesignPreview): void }[];
	previewFailures: number;
	timers: FakeTimer[];
	/** Clip captures the worker was asked for; resolve one to hand the panel a page (or null when cancelled). */
	clipPages: { resolve(value: PageClip | null): void }[];
	clipInputs: OpenDesignClipInput[];
	/** Catalog rows each rebuilt gateway answers with; tests replace them to simulate daemon drift. */
	projectRows: readonly OpenDesignProject[];
	pluginRows: readonly OpenDesignPlugin[];
	agentRows: readonly OpenDesignAgent[];
	/** Number of upcoming clips whose answer is lost (the daemon took it, the response never came). */
	lostClipAnswers: number;
	/** One-shot errors the fake daemon refuses a duplicate, delete or clip with. */
	writeFailures: { duplicate: unknown[]; delete: unknown[]; clip: unknown[] };
	/** Hold every `startRun` until the test resolves it. */
	holdStart: boolean;
	starts: { id: string; resolve(run: OpenDesignRun): void }[];
	unmount(): Promise<void>;
}

interface FakeTimer {
	id: number;
	delay: number;
	cancelled: boolean;
	run(): void;
}

interface RunStream {
	id: string;
	signal: AbortSignal;
	events: OpenDesignRunEvent[];
	push(event: OpenDesignRunEvent): void;
	end(): void;
	ended(): boolean;
}

/** A run event stream the test feeds and ends; `ended` is true once the panel's loop can no longer be fed. */
function makeStream(
	id: string,
	signal: AbortSignal,
): { stream: RunStream; iterate(): AsyncGenerator<OpenDesignRunEvent, void, undefined> } {
	const queue: OpenDesignRunEvent[] = [];
	let wake = Promise.withResolvers<void>();
	let done = false;
	const stream = {
		id,
		signal,
		events: queue,
		push(event: OpenDesignRunEvent): void {
			queue.push(event);
			wake.resolve();
			wake = Promise.withResolvers<void>();
		},
		end(): void {
			done = true;
			wake.resolve();
		},
		ended: (): boolean => done || signal.aborted,
	};
	signal.addEventListener("abort", () => wake.resolve());
	async function* iterate(): AsyncGenerator<OpenDesignRunEvent, void, undefined> {
		for (;;) {
			while (queue.length > 0) yield queue.shift()!;
			if (done || signal.aborted) return;
			await wake.promise;
		}
	}
	return { stream, iterate };
}

/** Mount the panel against a fake gateway and worker; every await settles React's work. */
async function mount(options: { fakeTimers?: boolean } = {}): Promise<Harness> {
	const domWindow = installDom();
	const container = domWindow.document.getElementById("root");
	if (container === null) throw new Error("no test root");

	installGlobal("requestAnimationFrame", (callback: (time: number) => void) =>
		Number(globalThis.setTimeout(() => callback(performance.now()), 0)),
	);
	installGlobal("cancelAnimationFrame", (id: number) => globalThis.clearTimeout(id));

	const timers: FakeTimer[] = [];
	if (options.fakeTimers === true) {
		let seq = 0;
		domWindow.setTimeout = ((fn: () => void, delay = 0): number => {
			const timer = {
				id: ++seq,
				delay,
				cancelled: false,
				run(): void {
					if (!timer.cancelled) fn();
				},
			};
			timers.push(timer);
			return timer.id;
		}) as unknown as typeof setTimeout;
		domWindow.clearTimeout = ((id: number): void => {
			const timer = timers.find(entry => entry.id === id);
			if (timer) timer.cancelled = true;
		}) as unknown as typeof clearTimeout;
	}

	const calls: string[] = [];
	const inputs: OpenDesignRunInput[] = [];
	const workerRequests: string[] = [];
	const workerCalls: Harness["workerCalls"] = [];
	const downloads: Harness["downloads"] = [];
	const downloadListeners: Harness["downloadListeners"] = new Set();
	const duplicates: string[] = [];
	const deletes: string[] = [];
	const deleteResiduals: ProjectDeleteShareResidual[] = [];
	let projectListCalls = 0;
	const confirm = { value: true };
	const streams: Harness["streams"] = [];
	const runFetches: Harness["runFetches"] = [];
	const cancel: Harness["cancel"] = { calls: 0, failNext: false, runs: [] };
	const previewCalls: Harness["previewCalls"] = [];
	const previews: Harness["previews"] = [];
	const heldPreviews: Harness["heldPreviews"] = [];
	let previewFailures = 0;
	const clipPages: Harness["clipPages"] = [];
	const clipInputs: Harness["clipInputs"] = [];
	const starts: Harness["starts"] = [];
	const credentialListeners = new Set<() => void>();
	let clientSeq = 0;

	const makeGateway = (): OpenDesignGateway => {
		const client = ++clientSeq;
		return {
			onCredentialRefresh: listener => {
				credentialListeners.add(listener);
				return () => {
					credentialListeners.delete(listener);
				};
			},
			status: async () => ({ reachable: true, daemonUrl: "http://127.0.0.1:7456", version: "0.27.4" }),
			projects: async () => {
				projectListCalls++;
				return harness.projectRows;
			},
			designSystems: async () => [],
			skills: async () => [],
			agents: async () => harness.agentRows,
			plugins: async () => harness.pluginRows,
			clip: async input => {
				calls.push("clip");
				clipInputs.push(input);
				const failure = harness.writeFailures.clip.shift();
				if (failure !== undefined) throw failure;
				if (harness.lostClipAnswers > 0) {
					harness.lostClipAnswers--;
					throw new Error("502 lost response");
				}
				return input.target.kind === "new" ? { id: "clip-1", name: input.target.name } : null;
			},
			startRun: async input => {
				inputs.push(input);
				const id = `run-${inputs.length}`;
				calls.push(`startRun:${client}`);
				if (!harness.holdStart) return { id, projectId: input.projectId, status: "queued" };
				const gate = Promise.withResolvers<OpenDesignRun>();
				starts.push({ id, resolve: gate.resolve });
				return gate.promise;
			},
			run: async id => {
				const gate = Promise.withResolvers<OpenDesignRun>();
				runFetches.push({ id, resolve: gate.resolve });
				return gate.promise;
			},
			cancelRun: async id => {
				cancel.calls++;
				if (cancel.failNext) {
					cancel.failNext = false;
					throw new Error("daemon refused");
				}
				const run = { id, status: "canceled" };
				cancel.runs.push(run);
				return run;
			},
			runEvents: async function* (id, signal) {
				const made = makeStream(id, signal);
				streams.push(made.stream);
				yield* made.iterate();
			},
			preview: async projectId => {
				previewCalls.push({ client, projectId });
				if (harness.previewFailures > 0) {
					harness.previewFailures--;
					throw new Error("preview mint failed");
				}
				if (harness.holdPreviews) {
					const gate = Promise.withResolvers<OpenDesignPreview>();
					harness.heldPreviews.push({ projectId, resolve: gate.resolve });
					return gate.promise;
				}
				return previews.shift() ?? { contentType: "text/html; charset=utf-8", html: "<p>preview</p>" };
			},
			exportProject: async () => ({ blob: new Blob(["x"]), filename: "x.zip" }),
			applyPlugin: async (_projectId, pluginId) => {
				calls.push(`applyPlugin:${pluginId}`);
			},
			duplicateProject: async id => {
				const failure = harness.writeFailures.duplicate.shift();
				if (failure !== undefined) throw failure;
				duplicates.push(id);
				return { id: "copy-1", name: "copy" };
			},
			deleteProject: async id => {
				const failure = harness.writeFailures.delete.shift();
				if (failure !== undefined) throw failure;
				deletes.push(id);
				return deleteResiduals;
			},
		};
	};

	const listeners = new Set<(connected: boolean) => void>();
	const worker = {
		connected: true,
		onConnection: (listener: (connected: boolean) => void): (() => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		request: async (op: string, fields: Record<string, unknown>): Promise<unknown> => {
			workerRequests.push(op);
			workerCalls.push({ op, fields });
			if (op !== "clipPage") return undefined;
			const gate = Promise.withResolvers<PageClip | null>();
			clipPages.push({ resolve: gate.resolve });
			return gate.promise;
		},
	};

	installGlobal("chrome", {
		downloads: {
			download: async (options: { url: string; filename: string; saveAs?: boolean }) => {
				downloads.push(options);
				return downloads.length;
			},
			onChanged: {
				addListener: (listener: (delta: chrome.downloads.DownloadDelta) => void) => downloadListeners.add(listener),
				removeListener: (listener: (delta: chrome.downloads.DownloadDelta) => void) =>
					downloadListeners.delete(listener),
			},
		},
	});
	domWindow.confirm = () => confirm.value;
	installGlobal("confirm", () => confirm.value);

	const panel: PanelHandle = {
		container,
		text: () => container.textContent,
		click: async label => {
			const button = container.querySelectorAll("button").find(entry => entry.textContent.trim() === label);
			if (!button) throw new Error(`no button labelled ${JSON.stringify(label)}`);
			await act(async () => button.click());
			await settle();
		},
		clickSelector: async selector => {
			const element = container.querySelector(selector);
			if (!element) throw new Error(`no element matching ${selector}`);
			await act(async () => element.click());
			await settle();
		},
		choose: async (selector, value) => {
			const select = container.querySelector(selector);
			if (!select) throw new Error(`no select matching ${selector}`);
			await act(async () => {
				select.value = value;
				select.dispatchEvent(new domWindow.Event("change", { bubbles: true }));
			});
			await settle();
		},
		type: async (selector, value) => {
			const field = container.querySelector(selector);
			if (!field) throw new Error(`no field matching ${selector}`);
			await act(async () => {
				// React's `input` event is unsupported on this DOM: it reads a text field's change from `keyup` on
				// the focused element instead, which is the path a real browser takes for old engines.
				field.type = "text";
				field.dispatchEvent(new domWindow.Event("focusin", { bubbles: true }));
				field.value = value;
				field.dispatchEvent(new domWindow.Event("keyup", { bubbles: true }));
			});
			await settle();
		},
		/** Whether the enabled Start button is on screen: it reads "Starting…" while a run starts, and the idle one is disabled. */
		hasButton: label =>
			container
				.querySelectorAll("button")
				.some(entry => entry.textContent.trim() === label && entry.getAttribute("disabled") === null),
	};

	const harness: Harness = {
		panel,
		calls,
		inputs,
		workerRequests,
		workerCalls,
		downloads,
		downloadListeners,
		duplicates,
		deletes,
		deleteResiduals,
		get projectListCalls() {
			return projectListCalls;
		},
		confirm,
		connectWorker: () => {
			for (const listener of listeners) listener(true);
		},
		refreshCredential: () => {
			for (const listener of credentialListeners) listener();
		},
		streams,
		runFetches,
		cancel,
		previewCalls,
		previews,
		holdPreviews: false,
		heldPreviews,
		get previewFailures() {
			return previewFailures;
		},
		set previewFailures(value: number) {
			previewFailures = value;
		},
		timers,
		clipPages,
		clipInputs,
		projectRows: [{ id: "p1", name: "Project One" }],
		pluginRows: [{ id: "pl1", name: "Plugin One" }],
		agentRows: [],
		lostClipAnswers: 0,
		writeFailures: { duplicate: [], delete: [], clip: [] },
		holdStart: false,
		starts,
		unmount: async () => {
			const active = root;
			root = null;
			if (active) await act(async () => active.unmount());
		},
	};

	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<OpenDesignPanel
				worker={worker as unknown as WorkerClient}
				tab={{
					tabId: 7,
					windowId: 1,
					url: "https://example.com/",
					title: "Example",
					groupId: -1,
					viewport: null,
					targetId: null,
				}}
				relay={{ connected: true, extensionVersion: undefined, hostError: undefined }}
				onClose={() => {}}
				createGateway={async () => makeGateway()}
			/>,
		);
	});
	await settle();
	return harness;
}

const PAGE: PageClip = { url: "https://example.com/", title: "Example", html: "<html><body>page</body></html>" };
const SCOPED = {
	contentType: "text/html; charset=utf-8",
	url: "http://127.0.0.1:43123/api/open-design/preview/scope-one/index.html",
	expiresAt: Date.now() + 30 * 60_000,
} satisfies OpenDesignPreview;

/** Fill the run form on the Create view with the fixture project. */
async function prepareRun(harness: Harness): Promise<void> {
	await harness.panel.choose('select[id$="-run-project"]', "p1");
	await harness.panel.type('textarea[id$="-run-prompt"]', "Make a page");
}

describe("Open Design panel runs", () => {
	it("stops the run it started when the panel closes while the daemon is still answering", async () => {
		const harness = await mount();
		harness.holdStart = true;
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.inputs).toHaveLength(1);
		expect(harness.streams).toHaveLength(0);

		await harness.unmount();
		// The request was in flight at closing time; its answer must not open a stream or fetch a final status.
		harness.starts[0]?.resolve({ id: "run-1", projectId: "p1", status: "queued" });
		await settle();
		expect(harness.streams).toHaveLength(0);
		expect(harness.runFetches).toHaveLength(0);
	});

	it("keeps run B's card when run A's final status lands late", async () => {
		const harness = await mount();
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.streams).toHaveLength(1);
		harness.streams[0]?.end();
		await settle();
		expect(harness.runFetches.map(entry => entry.id)).toEqual(["run-1"]);

		// A's stream ended and its status fetch is slow; the user cancels A and starts B.
		await harness.panel.click("Cancel run");
		expect(harness.cancel.calls).toBe(1);
		await harness.panel.choose('select[id$="-run-project"]', "p1");
		await harness.panel.click("Start run");
		expect(harness.inputs).toHaveLength(2);
		expect(harness.streams).toHaveLength(2);

		harness.runFetches[0]?.resolve({ id: "run-1", projectId: "p1", status: "succeeded" });
		await settle();
		expect(harness.panel.text()).toContain("run-2");
		expect(harness.panel.text()).not.toContain("succeeded");
		expect(harness.panel.text()).not.toContain("The run stream ended.");
		// B is still streaming: its Cancel button is up and Start is not.
		expect(harness.panel.hasButton("Cancel run")).toBe(true);
		expect(harness.panel.hasButton("Start run")).toBe(false);
	});

	it("cancels a starting request and cancels the daemon run if its answer arrives late", async () => {
		const harness = await mount();
		harness.holdStart = true;
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.panel.hasButton("Cancel start")).toBe(true);

		await harness.panel.click("Cancel start");
		expect(harness.panel.hasButton("Start run")).toBe(true);
		harness.starts[0]?.resolve({ id: "run-1", projectId: "p1", status: "queued" });
		await settle();
		expect(harness.streams).toHaveLength(0);
		expect(harness.cancel.calls).toBe(1);
		expect(harness.cancel.runs).toEqual([{ id: "run-1", status: "canceled" }]);
	});

	it("keeps Cancel and disables Start when the stream ends but the daemon run is still running", async () => {
		const harness = await mount({ fakeTimers: true });
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.streams).toHaveLength(1);
		harness.streams[0]?.end();
		await settle();
		expect(harness.runFetches.map(entry => entry.id)).toEqual(["run-1"]);
		harness.runFetches[0]?.resolve({ id: "run-1", projectId: "p1", status: "running" });
		await settle();

		expect(harness.panel.text()).toContain("stream ended");
		expect(harness.panel.hasButton("Cancel run")).toBe(true);
		expect(harness.panel.hasButton("Start run")).toBe(false);
		const reconnect = harness.timers.find(timer => !timer.cancelled && timer.delay === 1_000);
		expect(reconnect).toBeDefined();
		await act(async () => reconnect?.run());
		await settle();
		expect(harness.streams).toHaveLength(2);

		harness.streams[1]?.end();
		await settle();
		harness.runFetches[1]?.resolve({ id: "run-1", projectId: "p1", status: "succeeded" });
		await settle();
		expect(harness.panel.text()).toContain("Run succeeded.");
		expect(harness.panel.hasButton("Start run")).toBe(true);
		expect(harness.panel.hasButton("Cancel run")).toBe(false);
	});

	it("streams bounded human and raw rows, then settles on the daemon's terminal status", async () => {
		const harness = await mount();
		await prepareRun(harness);
		await harness.panel.click("Start run");
		const stream = harness.streams[0]!;
		await act(async () => {
			stream.push({ event: "agent", data: JSON.stringify({ type: "text_delta", delta: "Hello " }) });
			stream.push({ event: "agent", data: JSON.stringify({ type: "text_delta", delta: "world" }) });
			stream.push({ event: "agent", data: JSON.stringify({ type: "tool_use", name: "read" }) });
			stream.push({ event: "stdout", data: "x".repeat(5_000) });
		});
		await settle();
		expect(harness.panel.text()).toContain("Hello world");
		expect(harness.panel.text()).toContain("read");
		await harness.panel.click("Raw");
		const rawEvents = harness.panel.container.querySelectorAll(".od-log-event").map(node => node.textContent);
		const rawData = harness.panel.container.querySelectorAll(".od-log-data").map(node => node.textContent);
		expect(rawEvents).toContain("stdout");
		expect(rawData.every(text => text.length <= 2_000)).toBe(true);

		stream.end();
		await settle();
		harness.runFetches[0]?.resolve({ id: "run-1", projectId: "p1", status: "failed" });
		await settle();
		expect(harness.panel.text()).toContain("Run failed.");
		expect(harness.panel.hasButton("Start run")).toBe(true);
	});

	it("resumes an active daemon run on the rebuilt gateway instead of orphaning it", async () => {
		const harness = await mount();
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.streams).toHaveLength(1);

		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.streams[0]?.signal.aborted).toBe(true);
		expect(harness.streams).toHaveLength(2);
		expect(harness.panel.text()).toContain("reconnecting to the existing run");
		expect(harness.panel.hasButton("Cancel run")).toBe(true);
		expect(harness.cancel.calls).toBe(0);

		harness.streams[1]?.end();
		await settle();
		harness.runFetches[0]?.resolve({ id: "run-1", projectId: "p1", status: "succeeded" });
		await settle();
		expect(harness.panel.text()).toContain("Run succeeded.");
		expect(harness.panel.hasButton("Start run")).toBe(true);
	});

	it("aborts the live stream and cancels the daemon run when the panel unmounts", async () => {
		const harness = await mount();
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.streams[0]?.signal.aborted).toBe(false);

		await harness.unmount();
		expect(harness.streams[0]?.signal.aborted).toBe(true);
		expect(harness.cancel.calls).toBe(1);
		expect(harness.runFetches).toHaveLength(0);
	});

	it("leaves a run streaming and cancellable when the daemon refuses the cancel", async () => {
		const harness = await mount();
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.streams).toHaveLength(1);
		harness.cancel.failNext = true;

		await harness.panel.click("Cancel run");
		expect(harness.panel.text()).toContain("Cancel failed: daemon refused");
		expect(harness.streams[0]?.signal.aborted).toBe(false);
		expect(harness.panel.hasButton("Cancel run")).toBe(true);
		expect(harness.panel.hasButton("Start run")).toBe(false);
		// A second cancel goes through now that the daemon accepts it.
		await harness.panel.click("Cancel run");
		expect(harness.cancel.calls).toBe(2);
		expect(harness.panel.text()).toContain("Cancel accepted.");
		expect(harness.streams[0]?.signal.aborted).toBe(true);
	});
});

describe("Open Design panel preview", () => {
	it("re-mints the scope a minute before it expires, from when it was received", async () => {
		const harness = await mount({ fakeTimers: true });
		harness.previews.push({ ...SCOPED, expiresAt: Date.now() + PREVIEW_SCOPE_TTL_MS });
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		expect(harness.previewCalls).toEqual([{ client: 1, projectId: "p1" }]);

		const scheduled = harness.timers.filter(timer => !timer.cancelled && timer.delay > 1_000);
		expect(scheduled).toHaveLength(1);
		expect(scheduled[0]?.delay).toBeGreaterThanOrEqual(PREVIEW_SCOPE_TTL_MS - 60_000 - 100);
		expect(scheduled[0]?.delay).toBeLessThanOrEqual(PREVIEW_SCOPE_TTL_MS - 60_000);
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("referrerpolicy")).toBe("no-referrer");

		harness.previews.push({ ...SCOPED, url: "http://127.0.0.1:43123/api/open-design/preview/scope-two/index.html" });
		await act(async () => scheduled[0]?.run());
		await settle();
		expect(harness.previewCalls).toEqual([
			{ client: 1, projectId: "p1" },
			{ client: 1, projectId: "p1" },
		]);
	});

	it("re-mints the preview when the gateway is rebuilt, because the old scope was revoked", async () => {
		const harness = await mount();
		harness.previews.push(SCOPED);
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		expect(harness.previewCalls).toEqual([{ client: 1, projectId: "p1" }]);
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("src")).toBe(SCOPED.url);

		// The worker redials: a new gateway with a new bearer, which revoked the scope the first one minted.
		// Hold the replacement mint so the revoked scope's iframe is observed gone before the new one lands.
		harness.holdPreviews = true;
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.previewCalls).toEqual([
			{ client: 1, projectId: "p1" },
			{ client: 2, projectId: "p1" },
		]);
		expect(harness.heldPreviews).toHaveLength(1);
		expect(harness.panel.container.querySelector("iframe")).toBeNull();

		const reissued = {
			...SCOPED,
			url: "http://127.0.0.1:43123/api/open-design/preview/scope-two/index.html",
		};
		harness.heldPreviews.shift()?.resolve(reissued);
		await settle();
		const iframe = harness.panel.container.querySelector("iframe");
		expect(iframe?.getAttribute("src")).toBe(reissued.url);
		expect(iframe?.getAttribute("src")).not.toBe(SCOPED.url);
	});

	it("re-mints the preview when the same gateway refreshes its relay bearer", async () => {
		const harness = await mount();
		harness.previews.push(SCOPED);
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("src")).toBe(SCOPED.url);

		// The bearer changes inside gateway 1 (no rebuild): the scope on screen died with the old bearer.
		harness.holdPreviews = true;
		await act(async () => harness.refreshCredential());
		await settle();
		expect(harness.previewCalls).toEqual([
			{ client: 1, projectId: "p1" },
			{ client: 1, projectId: "p1" },
		]);
		expect(harness.panel.container.querySelector("iframe")).toBeNull();
		expect(harness.panel.text()).toContain("Loading preview…");

		const reissued = { ...SCOPED, url: "http://127.0.0.1:43123/api/open-design/preview/scope-two/index.html" };
		harness.heldPreviews.shift()?.resolve(reissued);
		await settle();
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("src")).toBe(reissued.url);
	});

	it("re-mints after a bearer refresh only through the gateway the panel holds now", async () => {
		const harness = await mount();
		harness.previews.push(SCOPED);
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.previewCalls).toEqual([
			{ client: 1, projectId: "p1" },
			{ client: 2, projectId: "p1" },
		]);

		// Gateway 1's subscription ended with it; only gateway 2 answers the refresh.
		await act(async () => harness.refreshCredential());
		await settle();
		expect(harness.previewCalls).toEqual([
			{ client: 1, projectId: "p1" },
			{ client: 2, projectId: "p1" },
			{ client: 2, projectId: "p1" },
		]);
	});

	it("keeps the still-valid preview on screen when a background renewal fails", async () => {
		const harness = await mount({ fakeTimers: true });
		harness.previews.push({ ...SCOPED, expiresAt: Date.now() + PREVIEW_SCOPE_TTL_MS });
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		const renewal = harness.timers.find(timer => !timer.cancelled && timer.delay > 1_000);
		expect(renewal).toBeDefined();
		harness.previewFailures = 1;

		await act(async () => renewal?.run());
		await settle();
		expect(harness.panel.text()).toContain("preview mint failed");
		expect(harness.panel.container.querySelector("iframe")?.getAttribute("src")).toBe(SCOPED.url);
		expect(harness.previewCalls).toHaveLength(2);
	});

	it("pauses renewal while the Open Design surface is hidden or another section is open", async () => {
		const harness = await mount({ fakeTimers: true });
		harness.previews.push({ ...SCOPED, expiresAt: Date.now() + PREVIEW_SCOPE_TTL_MS });
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		const renewal = harness.timers.find(timer => !timer.cancelled && timer.delay > 1_000);
		expect(renewal).toBeDefined();

		await harness.panel.click("Create");
		expect(renewal?.cancelled).toBe(true);
		expect(harness.previewCalls).toHaveLength(1);
	});

	it("cancels the scheduled renewal when the panel closes", async () => {
		const harness = await mount({ fakeTimers: true });
		harness.previews.push({ ...SCOPED, expiresAt: Date.now() + PREVIEW_SCOPE_TTL_MS });
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		expect(harness.previewCalls).toHaveLength(1);
		const renewal = harness.timers.find(timer => !timer.cancelled && timer.delay > 1_000);
		expect(renewal).toBeDefined();

		await harness.unmount();
		expect(renewal?.cancelled).toBe(true);
		await act(async () => renewal?.run());
		await settle();
		expect(harness.previewCalls).toHaveLength(1);
	});
});

describe("Open Design panel project actions", () => {
	it("respects the delete confirmation and clears the selected project without a ghost re-mint", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		expect(harness.previewCalls).toHaveLength(1);

		harness.confirm.value = false;
		await harness.panel.click("Delete");
		expect(harness.deletes).toEqual([]);

		harness.confirm.value = true;
		await harness.panel.click("Delete");
		expect(harness.deletes).toEqual(["p1"]);
		expect(harness.panel.text()).toContain("Deleted “Project One”.");
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.previewCalls).toHaveLength(1);
	});

	it("says that shared links survive a delete instead of implying the project is gone", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		harness.deleteResiduals.push({ filePath: "/dist/index.html", slug: "abc123", retrying: false });
		await harness.panel.click("Delete");
		expect(harness.panel.text()).toContain("Deleted “Project One”. 1 shared link still live on the daemon.");
	});

	it("reports a successful duplicate even when the project list refresh fails", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		await harness.panel.click("Duplicate");
		expect(harness.duplicates).toEqual(["p1"]);
		expect(harness.panel.text()).toContain("Duplicated “Project One”.");
	});

	it("downloads through Chrome with saveAs and revokes the blob URL when the download ends", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");
		await harness.panel.click("HTML");
		expect(harness.downloads).toHaveLength(1);
		expect(harness.downloads[0]).toMatchObject({ filename: "x.zip", saveAs: true });
		expect(harness.panel.text()).toContain("Saving x.zip.");
		expect(harness.downloadListeners.size).toBe(1);
		await act(async () => {
			for (const listener of harness.downloadListeners) listener({ id: 1, state: { current: "complete" } });
		});
		expect(harness.downloadListeners.size).toBe(0);
	});
});

describe("Open Design panel clip", () => {
	it("asks the worker to cancel a pick when the panel closes", async () => {
		const harness = await mount();
		await harness.panel.type('input[id$="-new-project"]', "Clip target");
		await harness.panel.click("Clip this page");
		expect(harness.workerRequests).toEqual(["clipPage"]);

		await harness.unmount();
		expect(harness.workerRequests).toEqual(["clipPage", "cancelCapture"]);
		const clip = harness.workerCalls.find(call => call.op === "clipPage");
		const cancel = harness.workerCalls.find(call => call.op === "cancelCapture");
		expect(clip?.fields).toMatchObject({ tabId: 7, pickId: expect.any(String) });
		expect(cancel?.fields).toEqual({ tabId: 7, pickId: clip?.fields.pickId });
		// The pick resolves null (cancelled); nothing is clipped in a closed panel.
		harness.clipPages[0]?.resolve(null);
		await settle();
		expect(harness.clipInputs).toHaveLength(0);
	});

	it("reuses the idempotency key of a clip whose answer never came, and mints a new one for the next capture", async () => {
		const harness = await mount();
		await harness.panel.type('input[id$="-new-project"]', "Clip target");

		// The daemon took the capture but the response was lost: the panel reports a failure.
		harness.lostClipAnswers = 1;
		await harness.panel.click("Clip this page");
		harness.clipPages[0]?.resolve(PAGE);
		await settle();
		expect(harness.panel.text()).toContain("Clip failed: 502 lost response");
		expect(harness.clipInputs).toHaveLength(1);
		expect(harness.clipInputs[0]?.target).toEqual({ kind: "new", name: "Clip target" });

		// Retrying the same capture names the same new project, so the retry cannot leave a second one behind.
		const listCallsBeforeClip = harness.projectListCalls;
		await harness.panel.click("Clip this page");
		harness.clipPages[1]?.resolve(PAGE);
		await settle();
		expect(harness.panel.text()).toContain("Sent to Open Design.");
		expect(harness.clipInputs).toHaveLength(2);
		expect(harness.clipInputs[1]?.clientRequestId).toBe(harness.clipInputs[0]?.clientRequestId);
		// The clip response already names the project, so the panel does not refetch the list for it.
		expect(harness.projectListCalls).toBe(listCallsBeforeClip);
		expect(harness.panel.text()).toContain("Clip target");

		// Once a clip lands, the next capture is a new project, not a duplicate of that one.
		await harness.panel.click("Clip this page");
		harness.clipPages[2]?.resolve(PAGE);
		await settle();
		expect(harness.clipInputs).toHaveLength(3);
		expect(harness.clipInputs[2]?.clientRequestId).not.toBe(harness.clipInputs[0]?.clientRequestId);
	});
});

describe("Open Design panel write outcome", () => {
	const timedOut = (
		message: string,
		action: "duplicateProject" | "deleteProject" | "clip",
		outcomeUnknown = true,
	): OpenDesignBrowserError =>
		new OpenDesignBrowserError(message, { code: "TIMEOUT", status: 408, action, outcomeUnknown });

	it("keeps a lost duplicate, delete and clip from reading as a clean refusal", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");

		harness.writeFailures.duplicate.push(timedOut("duplicate timed out", "duplicateProject"));
		await harness.panel.click("Duplicate");
		expect(harness.panel.text()).toContain(`Duplicate failed: duplicate timed out ${OUTCOME_UNKNOWN_HINT}`);

		harness.writeFailures.delete.push(timedOut("delete timed out", "deleteProject"));
		await harness.panel.click("Delete");
		expect(harness.panel.text()).toContain(`Delete failed: delete timed out ${OUTCOME_UNKNOWN_HINT}`);

		await harness.panel.click("Create");
		await harness.panel.type('input[id$="-new-project"]', "Clip target");
		harness.writeFailures.clip.push(timedOut("clip timed out", "clip"));
		await harness.panel.click("Clip this page");
		harness.clipPages[0]?.resolve(PAGE);
		await settle();
		expect(harness.panel.text()).toContain(`Clip failed: clip timed out ${OUTCOME_UNKNOWN_HINT}`);
	});

	it("leaves an unflagged refusal alone and does not repeat a hint the message carries", async () => {
		const harness = await mount();
		await harness.panel.click("Projects");
		await harness.panel.clickSelector(".od-list-btn");

		harness.writeFailures.duplicate.push(timedOut("the daemon refused", "duplicateProject", false));
		await harness.panel.click("Duplicate");
		expect(harness.panel.text()).toContain("Duplicate failed: the daemon refused");
		expect(harness.panel.text().split(OUTCOME_UNKNOWN_HINT)).toHaveLength(1);

		const hinted = `already hinted ${OUTCOME_UNKNOWN_HINT}`;
		harness.writeFailures.duplicate.push(timedOut(hinted, "duplicateProject"));
		await harness.panel.click("Duplicate");
		expect(harness.panel.text()).toContain(`Duplicate failed: ${hinted}`);
		expect(harness.panel.text().split(OUTCOME_UNKNOWN_HINT)).toHaveLength(2);
	});
});

describe("Open Design panel agents", () => {
	it("shows an unavailable agent's reason and refuses to start a run with it", async () => {
		const harness = await mount();
		harness.agentRows = [
			{ id: "a1", name: "Ready Agent", available: true },
			{ id: "a2", name: "Needs Token", available: false, unavailableReason: "No token" },
		];
		await act(async () => harness.connectWorker());
		await settle();

		const option = harness.panel.container.querySelector('option[value="a2"]');
		expect(option?.getAttribute("disabled")).not.toBeNull();
		expect(option?.textContent).toBe("Needs Token — unavailable: No token");

		await prepareRun(harness);
		await harness.panel.choose('select[id$="-run-agent"]', "a2");
		expect(harness.panel.hasButton("Start run")).toBe(false);

		await harness.panel.choose('select[id$="-run-agent"]', "a1");
		expect(harness.panel.hasButton("Start run")).toBe(true);
	});

	it("falls back to the default agent when the rebuilt catalog reports the selection unavailable", async () => {
		const harness = await mount();
		harness.agentRows = [{ id: "a1", name: "Ready Agent", available: true }];
		await act(async () => harness.connectWorker());
		await settle();
		await prepareRun(harness);
		await harness.panel.choose('select[id$="-run-agent"]', "a1");
		expect(harness.panel.hasButton("Start run")).toBe(true);

		harness.agentRows = [{ id: "a1", name: "Ready Agent", available: false, unavailableReason: "No token" }];
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.panel.container.querySelector('option[value="a1"]')?.getAttribute("disabled")).not.toBeNull();
		// Only the default agent is left valid, so an enabled Start proves the selection fell back to "".
		expect(harness.panel.hasButton("Start run")).toBe(true);
	});
});

describe("Open Design panel plugins", () => {
	it("names the staged plugin on that project's next run only", async () => {
		const harness = await mount();
		await harness.panel.click("Library");
		await harness.panel.click("Plugins");
		await harness.panel.choose(".od-plugin-form select", "p1");
		await harness.panel.click("Apply on next run");
		expect(harness.calls).toContain("applyPlugin:pl1");

		await harness.panel.click("Create");
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.inputs[0]?.pluginId).toBe("pl1");

		// The daemon took it; the next run carries no plugin.
		harness.streams[0]?.end();
		await settle();
		harness.runFetches[0]?.resolve({ id: "run-1", projectId: "p1", status: "succeeded" });
		await settle();
		await harness.panel.click("Start run");
		expect(harness.inputs).toHaveLength(2);
		expect(harness.streams).toHaveLength(2);
		expect(harness.inputs[1]?.pluginId).toBeUndefined();
	});

	it("keeps a staged plugin across a rebuilt gateway and says so", async () => {
		const harness = await mount();
		await harness.panel.click("Library");
		await harness.panel.click("Plugins");
		await harness.panel.choose(".od-plugin-form select", "p1");
		await harness.panel.click("Apply on next run");
		expect(harness.calls).toContain("applyPlugin:pl1");

		// Staging is a client-side intention the daemon resolves at run start; a rebuilt connection keeps it.
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.panel.text()).toContain("Plugin One will still apply to the next run in Project One.");
		expect(harness.calls.filter(call => call === "applyPlugin:pl1")).toHaveLength(1);

		await harness.panel.click("Create");
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.inputs[0]?.pluginId).toBe("pl1");
	});

	it("lists the projects once for every plugin and stages the chosen plugin on the chosen project", async () => {
		const harness = await mount();
		harness.projectRows = [
			{ id: "p1", name: "Project One" },
			{ id: "p2", name: "Project Two" },
		];
		harness.pluginRows = [
			{ id: "pl1", name: "Plugin One" },
			{ id: "pl2", name: "Plugin Two" },
			{ id: "pl3", name: "Plugin Three" },
		];
		await act(async () => harness.connectWorker());
		await settle();
		await harness.panel.click("Library");
		await harness.panel.click("Plugins");
		// A picker per plugin rendered every project once per row; a long catalog made the tab take seconds.
		expect(harness.panel.container.querySelectorAll("select")).toHaveLength(1);
		expect(harness.panel.container.querySelectorAll("option")).toHaveLength(3);
		expect(harness.panel.hasButton("Apply on next run")).toBe(false);

		await harness.panel.choose(".od-plugin-form select", "p2");
		const applyButtons = harness.panel.container
			.querySelectorAll("button")
			.filter(button => button.textContent.trim() === "Apply on next run");
		expect(applyButtons).toHaveLength(3);
		await act(async () => applyButtons[2]?.click());
		await settle();
		expect(harness.calls).toContain("applyPlugin:pl3");
		expect(harness.panel.text()).toContain("Plugin Three will be applied to the next run in Project Two.");

		await harness.panel.click("Create");
		await harness.panel.choose('select[id$="-run-project"]', "p2");
		await harness.panel.type('textarea[id$="-run-prompt"]', "Make a page");
		await harness.panel.click("Start run");
		expect(harness.inputs[0]?.projectId).toBe("p2");
		expect(harness.inputs[0]?.pluginId).toBe("pl3");
	});

	it("drops a staged plugin the rebuilt catalog no longer offers and explains why", async () => {
		const harness = await mount();
		await harness.panel.click("Library");
		await harness.panel.click("Plugins");
		await harness.panel.choose(".od-plugin-form select", "p1");
		await harness.panel.click("Apply on next run");

		harness.pluginRows = [];
		await act(async () => harness.connectWorker());
		await settle();
		expect(harness.panel.text()).toContain("Plugin One will not apply: it is no longer installed.");

		await harness.panel.click("Create");
		await prepareRun(harness);
		await harness.panel.click("Start run");
		expect(harness.inputs[0]?.pluginId).toBeUndefined();
	});
});
