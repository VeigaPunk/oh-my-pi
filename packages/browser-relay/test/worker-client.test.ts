/**
 * The panel side of the {@link PANEL_PORT} port: the timeout table, user-paced picks that never time out, deadline
 * rejection with a late response dropped, disconnect rejection, and the `hello` dial. Chrome is stubbed and timers
 * are fake, so no test ever waits on a real deadline.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { PANEL_PORT, type PanelRequestOp, type PanelToWorker, type WorkerToPanel } from "../extension/messages";
import { requestTimeoutMs, WorkerClient, WorkerRequestError } from "../extension/panel/worker-client";
import { preserveChrome } from "./helpers/Ubrowserrel1";

/** One `chrome.runtime.Port` as the test drives it. */
interface FakeWorkerPort {
	/** Every frame the client posted, in order. */
	readonly sent: PanelToWorker[];
	/** Whether the client dropped the port itself (panel unload). */
	disconnected: boolean;
	postMessage(frame: PanelToWorker): void;
	onMessage: { addListener(listener: (frame: WorkerToPanel) => void): void };
	onDisconnect: { addListener(listener: () => void): void };
	disconnect(): void;
	/** Deliver a worker → panel frame as the service worker would. */
	emit(frame: WorkerToPanel): void;
	/** Fire `onDisconnect`, as Chrome does when the service worker is torn down. */
	drop(): void;
}

function makePort(): FakeWorkerPort {
	const messageListeners: ((frame: WorkerToPanel) => void)[] = [];
	const disconnectListeners: (() => void)[] = [];
	const sent: PanelToWorker[] = [];
	const port: FakeWorkerPort = {
		sent,
		disconnected: false,
		postMessage: frame => {
			sent.push(frame);
		},
		onMessage: { addListener: listener => messageListeners.push(listener) },
		onDisconnect: { addListener: listener => disconnectListeners.push(listener) },
		disconnect: () => {
			port.disconnected = true;
		},
		emit: frame => {
			for (const listener of messageListeners) listener(frame);
		},
		drop: () => {
			for (const listener of disconnectListeners) listener();
		},
	};
	return port;
}

let restoreChrome: () => void;
let restoreWindow: () => void;
let ports: FakeWorkerPort[] = [];
let connectCalls: { name: string }[] = [];

function installWorkerChrome(): void {
	Reflect.set(globalThis, "chrome", {
		runtime: {
			lastError: undefined,
			connect: (info: { name: string }) => {
				connectCalls.push(info);
				const port = makePort();
				ports.push(port);
				return port as unknown as chrome.runtime.Port;
			},
		},
	});
}

beforeEach(() => {
	restoreChrome = preserveChrome();
	const windowProperty = Object.getOwnPropertyDescriptor(globalThis, "window");
	restoreWindow = () => {
		if (windowProperty) Object.defineProperty(globalThis, "window", windowProperty);
		else Reflect.deleteProperty(globalThis, "window");
	};
	// The client schedules through `window.setTimeout`; fake timers patch the shared global, so point window at it.
	Reflect.set(globalThis, "window", globalThis);
	vi.useFakeTimers();
	ports = [];
	connectCalls = [];
	installWorkerChrome();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	restoreWindow();
	restoreChrome();
});

/** Bun's `vi` has sync timer advance only; one microtask drain settles the reactions a fired timer queued. */
async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

/** A request promise plus whether it has settled, so “still pending” can be asserted without racing the clock. */
function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: boolean } {
	const tracked = { promise, settled: false };
	void promise.then(
		() => {
			tracked.settled = true;
		},
		() => {
			tracked.settled = true;
		},
	);
	return tracked;
}

function requestFrame(port: FakeWorkerPort): Extract<PanelToWorker, { kind: "request" }> {
	const frame = port.sent.find(
		(candidate): candidate is Extract<PanelToWorker, { kind: "request" }> => candidate.kind === "request",
	);
	if (frame === undefined) throw new Error("the client posted no request frame");
	return frame;
}

/** The panel ↔ worker deadline contract: picks wait for the user, expensive work gets a long budget. */
const DEADLINES: [PanelRequestOp, number][] = [
	// `status` in the ticket is `relayStatus`: the default-deadline status request the panel sends.
	["relayStatus", 20_000],
	["cancelCapture", 20_000],
	["capture", 0],
	["clipPage", 0],
	["rpcOpen", 60_000],
	["runShortcut", 60_000],
	["teachStop", 60_000],
	["exportGif", 180_000],
];

for (const [op, ms] of DEADLINES) {
	it(`gives ${op} a ${ms} ms deadline`, () => {
		expect(requestTimeoutMs(op)).toBe(ms);
	});
}

it("never times out a clipPage pick, even after the default deadline", async () => {
	const client = new WorkerClient(1);
	const request = track(
		client.request("clipPage", { tabId: 1, selection: false, screenshot: false, pickId: "pick-clip" }),
	);
	vi.advanceTimersByTime(10 * 60_000);
	await flushMicrotasks();
	expect(request.settled).toBe(false);
	const port = ports[0]!;
	port.emit({ kind: "response", id: requestFrame(port).id, ok: true, result: null });
	await expect(request.promise).resolves.toBeNull();
});

it("never times out a capture pick, even after the default deadline", async () => {
	const client = new WorkerClient(1);
	const request = track(client.request("capture", { tabId: 1, mode: "viewport", pickId: "pick-capture" }));
	vi.advanceTimersByTime(10 * 60_000);
	await flushMicrotasks();
	expect(request.settled).toBe(false);
	const port = ports[0]!;
	port.emit({ kind: "response", id: requestFrame(port).id, ok: true, result: null });
	await expect(request.promise).resolves.toBeNull();
});

it("rejects tabContext after the 20 s default and drops a late response", async () => {
	const client = new WorkerClient(1);
	const request = track(client.request("tabContext", { tabId: 1 }));
	vi.advanceTimersByTime(20_000);
	await flushMicrotasks();
	expect(request.settled).toBe(true);
	const error = await request.promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	if (!(error instanceof WorkerRequestError)) throw new Error(`expected a WorkerRequestError, got ${String(error)}`);
	expect(error.op).toBe("tabContext");
	expect(error.message).toContain("tabContext timed out after 20s");
	// A response past the deadline has no pending entry to settle; it is ignored without another rejection.
	const port = ports[0]!;
	port.emit({ kind: "response", id: requestFrame(port).id, ok: true, result: null });
	await flushMicrotasks();
	expect(request.settled).toBe(true);
});

it("holds rpcOpen through 59 999 ms and rejects at 60 000 ms", async () => {
	const client = new WorkerClient(1);
	const request = track(client.request("rpcOpen", { cwd: "/tmp", title: "session", tabIds: [1] }));
	vi.advanceTimersByTime(59_999);
	await flushMicrotasks();
	expect(request.settled).toBe(false);
	vi.advanceTimersByTime(1);
	await flushMicrotasks();
	expect(request.settled).toBe(true);
	const error = await request.promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	if (!(error instanceof WorkerRequestError)) throw new Error(`expected a WorkerRequestError, got ${String(error)}`);
	expect(error.op).toBe("rpcOpen");
	expect(error.message).toContain("rpcOpen timed out after 60s");
});

it("rejects pending requests when the worker port disconnects", async () => {
	const client = new WorkerClient(1);
	const request = track(client.request("relayStatus", {}));
	const port = ports[0]!;
	expect(port.sent).toHaveLength(2); // hello, then the request
	port.drop();
	expect(client.connected).toBe(false);
	await expect(request.promise).rejects.toThrow("The omp extension worker restarted");
	await flushMicrotasks();
	expect(request.settled).toBe(true);
});

it("posts hello with the panel's windowId first", () => {
	const client = new WorkerClient(7);
	expect(client.connected).toBe(true);
	expect(connectCalls).toEqual([{ name: PANEL_PORT }]);
	expect(ports).toHaveLength(1);
	expect(ports[0]!.sent[0]).toEqual({ kind: "hello", windowId: 7 });
});
