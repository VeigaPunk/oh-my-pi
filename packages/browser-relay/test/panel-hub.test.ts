import { expect, it } from "bun:test";
import { PANEL_PORT, type PanelToWorker, type WorkerToPanel } from "../extension/messages";
import { PanelHub } from "../extension/worker/panel-hub";

/** A panel's end of a {@link PANEL_PORT} port: feeds the hub frames and collects what it posts back. */
interface FakePort {
	port: chrome.runtime.Port;
	/** Hand `frame` to the hub as if the panel sent it. */
	deliver(frame: PanelToWorker): void;
	frames: WorkerToPanel[];
}

/** A `chrome.events.Event` over `listeners`; the declarative-rule methods never apply to a panel port. */
function event<T>(listeners: T[]) {
	return {
		addListener: (listener: T) => void listeners.push(listener),
		hasListener: (listener: T) => listeners.includes(listener),
		hasListeners: () => listeners.length > 0,
		removeListener: (listener: T) => {
			const at = listeners.indexOf(listener);
			if (at >= 0) listeners.splice(at, 1);
		},
		addRules: async () => [],
		removeRules: async () => {},
		getRules: async () => [],
	};
}

function fakePort(): FakePort {
	const listeners: ((frame: PanelToWorker) => void)[] = [];
	const frames: WorkerToPanel[] = [];
	const port: chrome.runtime.Port = {
		name: PANEL_PORT,
		postMessage: (frame: WorkerToPanel) => {
			frames.push(frame);
		},
		disconnect: () => {},
		onDisconnect: event<(port: chrome.runtime.Port) => void>([]),
		onMessage: event(listeners),
	};
	return {
		port,
		deliver: frame => {
			for (const listener of listeners) listener(frame);
		},
		frames,
	};
}

/** Yield microtasks until `done` holds: the hub answers asynchronously, and awaiting the frame beats a timed wait. */
async function until(done: () => boolean): Promise<void> {
	while (!done()) await Promise.resolve();
}

it("hands a request the window its panel named in hello and answers ok", async () => {
	const helloWindows: number[] = [];
	const hub = new PanelHub((_port, windowId) => helloWindows.push(windowId));
	let seen: number | undefined;
	hub.handle("relayStatus", async (_request, panel) => {
		seen = panel.windowId;
		return { connected: true, extensionVersion: "dev", hostError: undefined };
	});
	const panel = fakePort();
	hub.accept(panel.port);
	panel.deliver({ kind: "hello", windowId: 7 });
	panel.deliver({ kind: "request", id: 1, request: { op: "relayStatus" } });
	await until(() => panel.frames.length > 0);
	expect(seen).toBe(7);
	expect(helloWindows).toEqual([7]);
	expect(panel.frames).toEqual([
		{ kind: "response", id: 1, ok: true, result: { connected: true, extensionVersion: "dev", hostError: undefined } },
	]);
});

it("refuses a request sent before hello without running its handler", async () => {
	let called = false;
	const hub = new PanelHub(() => {});
	hub.handle("relayStatus", async () => {
		called = true;
		return { connected: false, extensionVersion: undefined, hostError: "none" };
	});
	const panel = fakePort();
	hub.accept(panel.port);
	panel.deliver({ kind: "request", id: 2, request: { op: "relayStatus" } });
	await until(() => panel.frames.length > 0);
	expect(called).toBe(false);
	expect(panel.frames).toHaveLength(1);
	const [frame] = panel.frames;
	expect(frame.kind).toBe("response");
	if (frame.kind !== "response" || frame.ok) throw new Error("expected a failing response");
	expect(frame.error).toContain("hello");
});

it("ignores a hello without an integer window and keeps refusing that port", async () => {
	let called = false;
	const helloWindows: number[] = [];
	const hub = new PanelHub((_port, windowId) => helloWindows.push(windowId));
	hub.handle("relayStatus", async () => {
		called = true;
		return { connected: false, extensionVersion: undefined, hostError: "none" };
	});
	const panel = fakePort();
	hub.accept(panel.port);
	panel.deliver({ kind: "hello", windowId: 7.5 });
	expect(helloWindows).toEqual([]);
	panel.deliver({ kind: "request", id: 3, request: { op: "relayStatus" } });
	await until(() => panel.frames.length > 0);
	expect(called).toBe(false);
	expect(panel.frames).toHaveLength(1);
	const [frame] = panel.frames;
	expect(frame.kind).toBe("response");
	if (frame.kind !== "response" || frame.ok) throw new Error("expected a failing response");
	expect(frame.error).toContain("hello");
});
