import { afterEach, describe, expect, it } from "bun:test";
import { PAYMENT_REQUIRED_HINT, PROVIDER_PAYMENT_REQUIRED } from "@oh-my-pi/open-design/contract";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MAX_RUN_LOG_LINES } from "../src/client/open-design/model";
import type { OdRunStatus } from "../src/client/open-design/types";
import { RunLive } from "../src/client/open-design/views/RunLive";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;
type FetchImpl = (input: FetchInput, init?: FetchInit) => Promise<Response>;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
const encoder = new TextEncoder();
let root: Root | null = null;
let runSeq = 0;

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
	restoreGlobals();
});

function sse(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textDelta(delta: string): string {
	return sse("agent", { type: "text_delta", delta });
}

interface RunStream {
	response: Response;
	send(frames: string | readonly string[]): void;
	fail(error: Error): void;
}

/** A server-sent event body the test feeds and fails at chosen moments. */
function createRunStream(): RunStream {
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let finished = false;
	const body = new ReadableStream<Uint8Array>({
		start(next) {
			controller = next;
		},
	});
	const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
	return {
		response,
		send(frames) {
			if (finished || !controller) throw new Error("Run stream is no longer writable");
			controller.enqueue(encoder.encode(typeof frames === "string" ? frames : frames.join("")));
		},
		fail(error) {
			if (finished || !controller) return;
			finished = true;
			controller.error(error);
		},
	};
}

interface RunFetchOptions {
	runId: string;
	status: () => OdRunStatus;
	streams: RunStream[];
	/** Extra run DTO fields (`error`, `errorCode`, …). */
	extra?: Record<string, unknown>;
}

function runFetch({ runId, status, streams, extra }: RunFetchOptions): FetchImpl {
	const runUrl = `/api/open-design/runs/${runId}`;
	const eventsUrl = `${runUrl}/events`;
	return async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
		if (url === eventsUrl) {
			const stream = createRunStream();
			streams.push(stream);
			init?.signal?.addEventListener?.("abort", () => stream.fail(new Error("stream aborted")), {
				once: true,
			});
			return stream.response;
		}
		if (url === runUrl) {
			return Response.json({
				run: {
					id: runId,
					projectId: "p1",
					conversationId: null,
					agentId: null,
					status: status(),
					createdAt: 1,
					updatedAt: 1,
					...extra,
				},
			});
		}
		throw new Error(`Unexpected Open Design request: ${url}`);
	};
}

function tick(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 0);
	return promise;
}

async function settle(rounds = 6): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await act(async () => {
			await tick();
		});
	}
}

async function until(what: string, predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (predicate()) return;
		await act(async () => {
			await tick();
		});
	}
	throw new Error(`Timed out waiting for ${what}`);
}

function logText(): string {
	return document.querySelector(".od-run-log")?.textContent ?? "";
}

function logParagraphs(): Element[] {
	const log = document.querySelector(".od-run-log");
	return log ? Array.from(log.querySelectorAll("p")) : [];
}

function errorBanner(): Element | null {
	return document.querySelector(".od-run-stream-error");
}

function errorMessage(): string | null {
	return document.querySelector(".error-state-message")?.textContent ?? null;
}

function findButton(label: string): HTMLButtonElement {
	const button = Array.from(document.querySelectorAll("button")).find(candidate =>
		candidate.textContent?.includes(label),
	);
	if (!button) throw new Error(`Expected a “${label}” button`);
	return button as unknown as HTMLButtonElement;
}

interface RunView {
	streams: RunStream[];
	pollRun: () => Promise<void>;
}

async function mountRunLive(
	runId: string,
	status: () => OdRunStatus,
	extra?: Record<string, unknown>,
): Promise<RunView> {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	// The lightweight DOM has no timers of its own; JsonBlock's copy-reset cleanup uses window.clearTimeout.
	Object.defineProperty(domWindow, "setTimeout", { configurable: true, value: setTimeout, writable: true });
	Object.defineProperty(domWindow, "clearTimeout", { configurable: true, value: clearTimeout, writable: true });
	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("navigator", domWindow.navigator);
	installGlobal("Node", domWindow.Node);
	installGlobal("Element", domWindow.Element);
	installGlobal("HTMLElement", domWindow.HTMLElement);
	installGlobal("SVGElement", domWindow.SVGElement);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	const streams: RunStream[] = [];
	installGlobal("fetch", runFetch({ runId, status, streams, extra }));

	// Capture the component's 3 s status poll so the test decides when it fires.
	let poll: (() => void) | null = null;
	const captureInterval = ((handler: unknown, timeout?: number) => {
		if (timeout === 3_000 && typeof handler === "function") poll = handler as () => void;
		return 1;
	}) as unknown as typeof setInterval;
	installGlobal("setInterval", captureInterval);
	installGlobal("clearInterval", (() => {}) as typeof clearInterval);

	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<RunLive runId={runId} active onBack={() => {}} onOpenProject={() => {}} />);
	});
	await settle(4);

	return {
		streams,
		async pollRun() {
			if (!poll) throw new Error("Expected the run status poll interval");
			// Keep the poll's state update and the wait in separate acts: awaiting a
			// timer inside the same act coalesces the query's transition commit with
			// its `setRefreshing(false)` follow-up and skips passive effects.
			await act(async () => {
				poll?.();
			});
			await act(async () => {
				await tick();
			});
			await settle(4);
		},
	};
}

describe("RunLive streamed log", () => {
	it("keeps the opening of an answer longer than the cap", async () => {
		const runId = `run-cap-${++runSeq}`;
		const view = await mountRunLive(runId, () => "running");
		await until("the first events request", () => view.streams.length === 1);

		// One start frame plus one answer told in more deltas than the render cap.
		const frames = [sse("start", { agentId: "agent-1" }), textDelta("Opening sentence. ")];
		for (let index = 0; index < MAX_RUN_LOG_LINES + 100; index++) frames.push(textDelta("word "));
		frames.push(textDelta("The end."));
		await act(async () => {
			view.streams[0]?.send(frames);
			await tick();
		});
		await until("the end of the answer", () => logText().includes("The end."));

		const lines = logParagraphs();
		// The cap may only drop whole rendered lines: the start line and the opening stay.
		expect(lines).toHaveLength(2);
		expect(lines[0]?.textContent).toBe("started · agent-1");
		const answer = lines[1]?.textContent ?? "";
		expect(answer.startsWith("Opening sentence. ")).toBe(true);
		expect(answer.endsWith("The end.")).toBe(true);
	});

	it("leaves the captured log on screen when a reconnect fails again", async () => {
		const runId = `run-reconnect-${++runSeq}`;
		const view = await mountRunLive(runId, () => "running");
		await until("the first events request", () => view.streams.length === 1);

		await act(async () => {
			view.streams[0]?.send([sse("start", {}), textDelta("Captured answer. ")]);
			await tick();
		});
		await act(async () => {
			view.streams[0]?.fail(new Error("event stream dropped"));
			await tick();
		});
		await until("the stream error banner", () => errorMessage() === "event stream dropped");
		expect(logText()).toContain("Captured answer. ");

		await act(async () => {
			findButton("Reconnect").click();
		});
		await until("the reconnect events request", () => view.streams.length === 2);
		// The new stream has not produced an event yet: the captured log must stay.
		expect(logText()).toContain("Captured answer. ");
		expect(logText()).not.toContain("Waiting for events…");

		await act(async () => {
			view.streams[1]?.fail(new Error("reconnect failed again"));
			await tick();
		});
		await until("the second stream error banner", () => errorMessage() === "reconnect failed again");
		expect(logText()).toContain("Captured answer. ");
		expect(errorBanner()).not.toBeNull();
	});

	it("drops the stream error once the run is terminal", async () => {
		const runId = `run-terminal-${++runSeq}`;
		let status: OdRunStatus = "running";
		const view = await mountRunLive(runId, () => status);
		await until("the first events request", () => view.streams.length === 1);

		await act(async () => {
			view.streams[0]?.send([sse("start", {}), textDelta("Partial answer. ")]);
			await tick();
		});
		await act(async () => {
			view.streams[0]?.fail(new Error("stream cut"));
			await tick();
		});
		await until("the stream error banner", () => errorMessage() === "stream cut");
		expect(logText()).toContain("Partial answer. ");

		status = "succeeded";
		await view.pollRun();
		await until("the terminal replay events request", () => view.streams.length === 2);
		expect(errorBanner()).toBeNull();

		const replay = view.streams[1];
		await act(async () => {
			replay?.send([sse("start", { agentId: "agent-1" }), textDelta("Replayed output. ")]);
			await tick();
		});
		await until("the replayed output", () => logText().includes("Replayed output. "));
		expect(logText()).not.toContain("Partial answer. ");

		// The replay itself failing must not bring the banner back for a terminal run.
		await act(async () => {
			replay?.fail(new Error("replay failed"));
			await tick();
		});
		await settle(6);
		expect(errorBanner()).toBeNull();
		expect(errorMessage()).toBeNull();
		expect(logText()).toContain("Replayed output. ");
	});
});

describe("RunLive failure code", () => {
	function errorCodeValue(): Element | null {
		const item = Array.from(document.querySelectorAll(".kv-item")).find(
			candidate => candidate.querySelector(".kv-key")?.textContent === "Error code",
		);
		return item?.querySelector(".kv-value") ?? null;
	}

	it("reads a provider payment-required run as a billing problem", async () => {
		const runId = `run-payment-${++runSeq}`;
		await mountRunLive(runId, () => "failed", {
			error: "The model provider requires payment.",
			errorCode: PROVIDER_PAYMENT_REQUIRED,
		});
		await until("the run detail", () => errorCodeValue() !== null);
		expect(errorCodeValue()?.textContent).toBe(PROVIDER_PAYMENT_REQUIRED);
		const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map(node => node.textContent);
		expect(alerts).toContain(PAYMENT_REQUIRED_HINT);
	});

	it("keeps other failure codes as a bare code", async () => {
		const runId = `run-exit-${++runSeq}`;
		await mountRunLive(runId, () => "failed", { error: "agent exited", errorCode: "AGENT_EXIT_1" });
		await until("the run detail", () => errorCodeValue() !== null);
		expect(errorCodeValue()?.textContent).toBe("AGENT_EXIT_1");
		expect(document.body.textContent).not.toContain(PAYMENT_REQUIRED_HINT);
	});
});
