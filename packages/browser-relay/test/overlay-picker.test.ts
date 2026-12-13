import { afterEach, beforeEach, expect, it } from "bun:test";
import { type DOMWindow, type Element as PiElement, Event as PiEvent, parseHTML } from "@oh-my-pi/pi-utils/dom";
import type { PickResult } from "../extension/messages";
import { Picker } from "../extension/overlay/picker";

/** Globals the picker reads, saved so each test leaves the process as it found it. */
const GLOBALS = ["document", "window", "requestAnimationFrame", "DOMParser"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

let page: DOMWindow;
/** What `document.elementsFromPoint` reports under the pointer, topmost first. */
let underPointer: PiElement[];

beforeEach(() => {
	page = parseHTML(
		'<html><head></head><body><main id="content"><p id="para">Hello</p></main><omp-host></omp-host></body></html>',
	);
	const { document } = page;
	underPointer = [];
	Object.assign(document, { elementsFromPoint: () => underPointer, visibilityState: "visible" });
	Object.assign(page, { innerWidth: 800, innerHeight: 600 });
	const values: Record<(typeof GLOBALS)[number], unknown> = {
		document,
		window: page,
		// Frames run at once: the pick's "removed from screen" wait then settles in microtasks, with no clock.
		requestAnimationFrame: (callback: (time: number) => void) => {
			callback(0);
			return 0;
		},
		DOMParser: class {
			parseFromString(html: string) {
				return parseHTML(html).document;
			}
		},
	};
	for (const name of GLOBALS) {
		saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
	}
});

afterEach(() => {
	for (const [name, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	saved.clear();
});

/** A pointer event in the middle of the viewport, as the scrim receives it. */
function pointerEvent(type: "click" | "pointermove"): PiEvent {
	return Object.assign(new PiEvent(type), { clientX: 400, clientY: 300 });
}

it("selects nothing over the bare document or body, then picks the element the user clicks", async () => {
	const { document } = page;
	const host = document.querySelector("omp-host")!;
	const root = document.createElement("div");
	const picker = new Picker(root as unknown as HTMLElement, host as unknown as Element, () => ({ top: 0, bottom: 0 }));
	let settled = false;
	const picked = picker.pick("pick-1", "element", true).finally(() => {
		settled = true;
	});
	const scrim = root.firstChild as PiElement;

	for (const shell of [document.body!, document.documentElement!]) {
		// The overlay host is skipped; what lies under it is the page's shell.
		underPointer = [host, shell];
		scrim.dispatchEvent(pointerEvent("pointermove"));
		expect(scrim.querySelector(".pick-chip")?.textContent ?? "").toBe("");
		scrim.dispatchEvent(pointerEvent("click"));
	}
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	expect(settled).toBe(false);

	const paragraph = document.querySelector("#para")!;
	underPointer = [host, paragraph, document.querySelector("#content")!, document.body!, document.documentElement!];
	scrim.dispatchEvent(pointerEvent("click"));
	const result: PickResult | null = await picked;
	expect(result).toMatchObject({ kind: "element", descriptor: "<p#para>", html: '<p id="para">Hello</p>' });
});
