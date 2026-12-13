import { afterEach, describe, expect, it } from "bun:test";
import { OpenDesignBrowserError } from "@oh-my-pi/open-design/browser";
import { OUTCOME_UNKNOWN_HINT, PAYMENT_REQUIRED_HINT } from "@oh-my-pi/open-design/contract";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ActionStatus } from "../src/client/open-design/shared";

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
	root = null;
	if (activeRoot) await act(async () => activeRoot.unmount());
	restoreGlobals();
});

/** Render one status line per error and return each line's text. */
async function renderStatuses(errors: readonly Error[]): Promise<string[]> {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	installGlobal("window", domWindow);
	installGlobal("document", domWindow.document);
	installGlobal("navigator", domWindow.navigator);
	installGlobal("Node", domWindow.Node);
	installGlobal("Element", domWindow.Element);
	installGlobal("HTMLElement", domWindow.HTMLElement);
	installGlobal("SVGElement", domWindow.SVGElement);
	installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<>
				{errors.map((error, index) => (
					<ActionStatus key={index} action={{ pending: false, error, notice: null }} />
				))}
			</>,
		);
	});
	return Array.from(domWindow.document.querySelectorAll(".od-action-status")).map(status => status.textContent ?? "");
}

const timedOut = (message: string, outcomeUnknown = true): OpenDesignBrowserError =>
	new OpenDesignBrowserError(message, { code: "TIMEOUT", status: 408, action: "duplicateProject", outcomeUnknown });

describe("Open Design action status", () => {
	it("appends the unknown-outcome hint only to a write that advertises it", async () => {
		const [hinted, plain] = await renderStatuses([
			timedOut("Duplicate failed: timed out"),
			timedOut("Duplicate failed: timed out", false),
		]);
		expect(hinted).toBe(`Duplicate failed: timed out ${OUTCOME_UNKNOWN_HINT}`);
		expect(plain).toBe("Duplicate failed: timed out");
	});

	it("does not repeat a hint the message already ends with", async () => {
		const message = `Duplicate failed: timed out ${OUTCOME_UNKNOWN_HINT}`;
		const [status] = await renderStatuses([timedOut(message)]);
		expect(status).toBe(message);
	});

	it("reads a payment-required refusal as a billing problem", async () => {
		const [payment, refused] = await renderStatuses([
			new OpenDesignBrowserError("Start run failed: provider refused", {
				code: "PAYMENT_REQUIRED",
				status: 402,
				action: "startRun",
			}),
			new OpenDesignBrowserError("Start run failed: bad request", {
				code: "BAD_REQUEST",
				status: 400,
				action: "startRun",
			}),
		]);
		expect(payment).toBe(`Start run failed: provider refused ${PAYMENT_REQUIRED_HINT}`);
		expect(refused).toBe("Start run failed: bad request");
	});
});
