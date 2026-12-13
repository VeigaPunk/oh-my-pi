/**
 * Tab screenshots for the panel: the visible viewport, or a region or element the user picks with the overlay,
 * cropped from the viewport capture. The overlay is hidden around every capture so it never shows in the image.
 */
import type { ImageContent } from "@oh-my-pi/pi-wire";
import {
	type Capture,
	OVERLAY_HOST_TAG,
	type OverlayCommand,
	type PageClip,
	type PickResult,
	type Rect,
	type Size,
} from "../messages";
import { SECRET_AUTOCOMPLETE_TOKENS } from "../redact";
import { withDeadline } from "./deadline";
import { overlay } from "./overlay-host";
import { trackPick } from "./picks";
import { assertPanelTab } from "./tabs";

/** A PNG with its pixel size. */
export interface Png {
	image: ImageContent;
	width: number;
	height: number;
}

/** The compositor answers a window capture in milliseconds; a window that is closing answers never. */
const CAPTURE_VISIBLE_TIMEOUT_MS = 20_000;
/** The clip's injections serialize a whole page; a document that never answers must fail the clip, not the panel. */
const SCRIPT_TIMEOUT_MS = 30_000;
/** The overlay answers `hide` two frames after it is invisible; a frozen renderer would otherwise stall the capture. */
const OVERLAY_HIDE_TIMEOUT_MS = 300;
/** A picked element's HTML is capped like the page's: the daemon stores what the panel sends it. */
const CLIP_HTML_LIMIT = 16 * 1024 * 1024;

/** Base64 of `bytes`, in slices small enough for `String.fromCharCode`'s argument limit. */
function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let start = 0; start < bytes.length; start += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
	}
	return btoa(binary);
}

async function decode(dataUrl: string): Promise<ImageBitmap> {
	return await createImageBitmap(await (await fetch(dataUrl)).blob());
}

/** PNG of the visible area of `windowId`'s active tab. */
export async function captureVisible(windowId: number): Promise<Png> {
	const dataUrl = await withDeadline(
		chrome.tabs.captureVisibleTab(windowId, { format: "png" }),
		CAPTURE_VISIBLE_TIMEOUT_MS,
		`Capturing window ${windowId} took longer than ${CAPTURE_VISIBLE_TIMEOUT_MS / 1000}s`,
	);
	const bitmap = await decode(dataUrl);
	try {
		return {
			image: { type: "image", data: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType: "image/png" },
			width: bitmap.width,
			height: bitmap.height,
		};
	} finally {
		bitmap.close();
	}
}

/** Capture `windowId`'s active tab and crop it to `rect`, given in CSS pixels of a `viewport`-sized page. */
async function captureCropped(windowId: number, rect: Rect, viewport: Size): Promise<Png> {
	const dataUrl = await withDeadline(
		chrome.tabs.captureVisibleTab(windowId, { format: "png" }),
		CAPTURE_VISIBLE_TIMEOUT_MS,
		`Capturing window ${windowId} took longer than ${CAPTURE_VISIBLE_TIMEOUT_MS / 1000}s`,
	);
	const bitmap = await decode(dataUrl);
	try {
		// Image pixels per CSS pixel; the device pixel ratio and zoom are both in it.
		const scaleX = bitmap.width / viewport.width;
		const scaleY = bitmap.height / viewport.height;
		const left = Math.max(0, Math.min(bitmap.width - 1, Math.floor(rect.x * scaleX)));
		const top = Math.max(0, Math.min(bitmap.height - 1, Math.floor(rect.y * scaleY)));
		const right = Math.max(left + 1, Math.min(bitmap.width, Math.ceil((rect.x + rect.width) * scaleX)));
		const bottom = Math.max(top + 1, Math.min(bitmap.height, Math.ceil((rect.y + rect.height) * scaleY)));
		const width = right - left;
		const height = bottom - top;
		const canvas = new OffscreenCanvas(width, height);
		const context = canvas.getContext("2d");
		if (!context) throw new Error("no 2d canvas in the service worker");
		context.drawImage(bitmap, left, top, width, height, 0, 0, width, height);
		const blob = await canvas.convertToBlob({ type: "image/png" });
		return {
			image: { type: "image", data: toBase64(new Uint8Array(await blob.arrayBuffer())), mimeType: "image/png" },
			width,
			height,
		};
	} finally {
		bitmap.close();
	}
}

/** Capture `windowId`'s active tab: the viewport, or the pick's region or element cropped out of it. */
async function capturePicked(windowId: number, pick: PickResult | null): Promise<Png> {
	return pick && pick.kind !== "viewport"
		? captureCropped(windowId, pick.rect, pick.viewport)
		: captureVisible(windowId);
}

/** The screenshot shows another tab: one came to the front between the activation and Chrome taking the image. */
class TabSwitchedError extends Error {
	constructor() {
		super("Another tab was selected while the screenshot was taken; please retry.");
		this.name = "TabSwitchedError";
	}
}

/**
 * Capture `tabId` as the active tab of `windowId` (activating it first), with the tab as it was activated.
 * `captureVisibleTab` names a window, not a tab, so the image is of whichever tab Chrome found in front: the tab is
 * checked again afterwards, and an image taken after another tab came forward is discarded rather than delivered.
 */
async function captureActiveTab(
	windowId: number,
	tabId: number,
	pick: PickResult | null,
): Promise<{ png: Png; tab: chrome.tabs.Tab }> {
	const tab = await activeTab(windowId, tabId);
	const png = await capturePicked(tab.windowId, pick);
	const after = await chrome.tabs.get(tabId);
	if (!after.active || after.windowId !== tab.windowId) throw new TabSwitchedError();
	return { png, tab };
}

/**
 * What the panel says when a clip's optional screenshot fails, checked in order against Chrome's error text (English
 * constants, though not a contract, so matched by substring). The raw text goes to the worker log only.
 */
const SCREENSHOT_FAILURES: readonly (readonly [fragments: readonly string[], message: string])[] = [
	[["MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND"], "Chrome allows two screenshots a second; clip again in a moment."],
	[
		["Taking screenshots has been disabled", "policy disables screen capture"],
		"Screenshots are turned off by browser policy.",
	],
	[
		[
			"'activeTab' permission",
			"Cannot access a chrome",
			"Cannot access contents of",
			"cannot be scripted",
			"ExtensionsSettings policy",
		],
		"Chrome does not allow screenshots of this page.",
	],
	[["view is invisible"], "The tab was not visible, so Chrome had nothing to capture."],
	[["No tab with id"], "The tab closed before the screenshot was taken."],
	[
		["No window with id", "No current window", "not in this panel's window"],
		"The tab's window changed before the screenshot was taken.",
	],
	[["Tabs cannot be edited right now"], "Chrome was busy moving a tab; clip again."],
	[["took longer than"], "The page did not draw in time; reload it and clip again."],
];

/** Panel copy for a failed clip screenshot; unknown failures get a generic line. */
function describeScreenshotError(error: unknown): string {
	if (error instanceof TabSwitchedError) return error.message;
	const raw = error instanceof Error ? error.message : String(error);
	console.warn("omp clip: screenshot failed:", raw);
	for (const [fragments, message] of SCREENSHOT_FAILURES) {
		if (fragments.some(fragment => raw.includes(fragment))) return message;
	}
	return "Chrome could not capture this tab.";
}

/**
 * The tab as it is now, activated when it is not: Chrome captures only the active tab of a window. A tab outside the
 * requesting panel's window is refused before anything reads it.
 */
async function activeTab(windowId: number, tabId: number): Promise<chrome.tabs.Tab> {
	const tab = await assertPanelTab(windowId, tabId);
	if (!tab.active) return (await chrome.tabs.update(tabId, { active: true })) ?? (await chrome.tabs.get(tabId));
	return tab;
}

/** A pick the panel can end early, reserved before the first await so a cancel cannot slip past activation. */
interface PickReservation {
	/** Resolves once `cancelCapture` names this pick. */
	readonly cancelled: Promise<null>;
	/** Whether a cancel already arrived. */
	ended(): boolean;
	/** Stop listening for a cancel; call in `finally`. */
	release(): void;
}

function reservePick(pickId: string): PickReservation {
	const ended = Promise.withResolvers<null>();
	let cancelled = false;
	const untrack = trackPick(pickId, () => {
		cancelled = true;
		ended.resolve(null);
	});
	return { cancelled: ended.promise, ended: () => cancelled, release: untrack };
}

/**
 * Await the overlay's pick, or `null` once `cancelCapture` ends it. The pick itself stays as long as the user takes;
 * the cancel is what bounds it, and it ends locally so a frozen renderer cannot hold the panel's request.
 */
async function pickWithCancel<T>(
	tabId: number,
	command: OverlayCommand,
	reservation: PickReservation,
): Promise<T | null> {
	// The check and the send happen in one synchronous stretch, so a cancel cannot land between them: if none has
	// arrived yet, the pick is on its way before the cancel's own message can be.
	if (reservation.ended()) return null;
	return await Promise.race([overlay<T | null>(tabId, command), reservation.cancelled]);
}

/** Run `capture` with the tab's overlay hidden, restoring it afterwards. */
async function withOverlayHidden<T>(tabId: number, capture: () => Promise<T>): Promise<T> {
	// Only a running overlay can show in the image; hiding injects nothing where none runs. A renderer that does not
	// answer the hide is captured as it is rather than blocking the shot.
	await withDeadline(
		chrome.tabs.sendMessage(tabId, { omp: "overlay", op: "hide" }, { frameId: 0 }),
		OVERLAY_HIDE_TIMEOUT_MS,
		"the overlay did not hide in time",
	).catch(() => false);
	try {
		return await capture();
	} finally {
		// Sent even when no overlay answered the hide: a hide that lands late (frozen renderer, then resumed) must not
		// leave the page covered. Where no overlay runs this message is refused, and that refusal is the no-op.
		await chrome.tabs.sendMessage(tabId, { omp: "overlay", op: "show" }, { frameId: 0 }).catch(() => {});
	}
}

/**
 * Capture `tabId`'s viewport, or the region or element the user picks in it; null when the pick is cancelled. The tab
 * must be in `windowId`, the window of the panel that asked.
 */
export async function captureTab(
	windowId: number,
	tabId: number,
	mode: "viewport" | "region" | "element",
	pickId: string = crypto.randomUUID(),
): Promise<Capture | null> {
	// Reserved before the first await: a cancel that lands while the tab is being activated must still end the pick.
	const picker = mode === "viewport" ? null : { mode, reservation: reservePick(pickId) };
	try {
		await activeTab(windowId, tabId);
		const pick =
			picker === null
				? null
				: await pickWithCancel<PickResult>(
						tabId,
						{ omp: "overlay", op: "pick", mode: picker.mode, pickId },
						picker.reservation,
					);
		if (picker !== null && !pick) return null;
		// The pick takes as long as the user takes; the tab must be the active one at the moment of the capture.
		const { png, tab } = await withOverlayHidden(tabId, () => captureActiveTab(windowId, tabId, pick));
		return {
			...png,
			tabId,
			url: tab.url ?? tab.pendingUrl ?? "",
			...(pick?.kind === "element" ? { caption: pick.descriptor } : {}),
		};
	} finally {
		picker?.reservation.release();
	}
}

/**
 * The page source for an Open Design clip, plus the element the user picks and a screenshot when asked; null when
 * the pick is cancelled. The picker runs once, and only a wanted screenshot captures the tab. `tabId` must be in
 * `windowId`: the clip is the one path that sends a whole page to the daemon, so another window's tab never enters it.
 */
export async function clipTab(
	windowId: number,
	tabId: number,
	options: { selection: boolean; screenshot: boolean },
	pickId: string = crypto.randomUUID(),
): Promise<PageClip | null> {
	// Reserved before the first await: a cancel that lands during the preflight must still end the pick, and a pick
	// that never started must not be sent afterwards.
	const picker = options.selection ? reservePick(pickId) : null;
	try {
		return await clipInWindow(windowId, tabId, options, pickId, picker);
	} finally {
		picker?.release();
	}
}

/** {@link clipTab} after its pick reservation exists; `picker` is null when no element is picked. */
async function clipInWindow(
	windowId: number,
	tabId: number,
	options: { selection: boolean; screenshot: boolean },
	pickId: string,
	picker: PickReservation | null,
): Promise<PageClip | null> {
	// The window check precedes the preflight injection: a refused tab is never scripted at all.
	let tab = await assertPanelTab(windowId, tabId);
	// Preflight before the user spends time picking, and retain Chrome's document identity across the pick.
	const preflight = withDeadline(
		chrome.scripting.executeScript({
			target: { tabId, frameIds: [0] },
			func: () => ({ url: location.href }),
		}),
		SCRIPT_TIMEOUT_MS,
		`Reading the page URL from tab ${tabId} timed out`,
	);
	// A renderer frozen in the preflight answers only at the deadline; a cancel ends the clip now instead, and the
	// injection's late answer is dropped with it.
	const injected = picker === null ? await preflight : await Promise.race([preflight, picker.cancelled]);
	if (injected === null) return null;
	const [before] = injected;
	tab = await assertPanelTab(windowId, tabId);
	if ((options.selection || options.screenshot) && !tab.active) await chrome.tabs.update(tabId, { active: true });
	const pick =
		picker === null
			? null
			: await pickWithCancel<PickResult>(
					tabId,
					{ omp: "overlay", op: "pick", mode: "element", includeHtml: true, pickId },
					picker,
				);
	if (picker !== null && !pick) return null;
	if (pick?.kind === "element" && pick.html !== undefined && pick.html.length > CLIP_HTML_LIMIT)
		throw new Error("Selected element HTML exceeds 16 MiB");
	// One hide spans the serialization and the screenshot: the overlay's tab icon is markup in the page's `<head>`,
	// and only a hidden overlay hands the page its own icon back for the copy (and keeps it out of the image).
	const started = { documentId: before?.documentId, url: before?.result?.url };
	return await withOverlayHidden(tabId, () => readClip(windowId, tabId, options, pick, started));
}

/**
 * The clip's page copy and optional screenshot, read while the tab's overlay is hidden. `started` is the document
 * the clip started on; a different one now fails the clip.
 */
async function readClip(
	windowId: number,
	tabId: number,
	options: { selection: boolean; screenshot: boolean },
	pick: PickResult | null,
	started: { documentId: string | undefined; url: string | undefined },
): Promise<PageClip> {
	const [main] = await withDeadline(
		chrome.scripting.executeScript({
			target: { tabId, frameIds: [0] },
			// Rebuild the page node by node in an inert document: `cloneNode` would upgrade custom elements and parsing
			// the live `outerHTML` would run the page's own markup through a parser. Open shadow roots become
			// declarative shadow DOM, so content a page renders in one survives the clip.
			func: (hostTag: string, secretTokens: readonly string[]) => {
				const doctypeName = document.doctype?.name;
				const doctype = typeof doctypeName === "string" && doctypeName !== "" ? `<!DOCTYPE ${doctypeName}>` : "";
				const inert = new DOMParser().parseFromString(
					"<!doctype html><html><head></head><body></body></html>",
					"text/html",
				);
				const copyChildren = (source: ParentNode, target: ParentNode): void => {
					for (const child of Array.from(source.childNodes)) {
						// 1 = element, 3 = text, 8 = comment: everything a serialized document holds.
						if (child.nodeType === 3) target.appendChild(inert.createTextNode((child as Text).data));
						else if (child.nodeType === 8) target.appendChild(inert.createComment((child as Comment).data));
						else if (child.nodeType === 1) target.appendChild(copyElement(child as Element));
					}
				};
				const copyElement = (source: Element): Element => {
					const copy = inert.createElementNS(source.namespaceURI, source.localName);
					for (const attribute of Array.from(source.attributes)) copy.setAttribute(attribute.name, attribute.value);
					const shadow = source.shadowRoot;
					if (shadow !== null && shadow !== undefined) {
						// Declarative shadow DOM spells a shadow tree in markup; the template must be the host's first child.
						const template = inert.createElement("template");
						template.setAttribute("shadowrootmode", "open");
						copy.appendChild(template);
						copyChildren(shadow, (template as HTMLTemplateElement).content ?? template);
					}
					// A `<template>` keeps its children in `content`; everything else in `childNodes`.
					const children =
						source.localName === "template" ? ((source as HTMLTemplateElement).content ?? source) : source;
					const target =
						copy.localName === "template" ? ((copy as HTMLTemplateElement).content ?? copy) : copy;
					copyChildren(children, target);
					return copy;
				};
				inert.documentElement.replaceChildren();
				for (const attribute of Array.from(document.documentElement.attributes))
					inert.documentElement.setAttribute(attribute.name, attribute.value);
				copyChildren(document.documentElement, inert.documentElement);
				for (const host of Array.from(inert.querySelectorAll(hostTag))) host.remove();
				const isSecret = (input: Element): boolean => {
					const type = (input.getAttribute("type") ?? "").trim().toLowerCase();
					if (type === "password" || type === "hidden") return true;
					const autocomplete = (input.getAttribute("autocomplete") ?? "").trim().toLowerCase();
					return autocomplete !== "" && autocomplete.split(/\s+/).some(token => secretTokens.includes(token));
				};
				const redact = (root: ParentNode): void => {
					for (const input of Array.from(root.querySelectorAll("input"))) {
						if (isSecret(input)) input.removeAttribute("value");
					}
					// A declarative shadow root holds its fields in `content`, which `querySelectorAll` does not enter.
					for (const template of Array.from(root.querySelectorAll("template"))) {
						const content = (template as HTMLTemplateElement).content;
						if (content !== null && content !== undefined) redact(content);
					}
				};
				redact(inert);
				const html = `${doctype}${inert.documentElement.outerHTML}`;
				if (html.length > 16 * 1024 * 1024) throw new Error("Page HTML exceeds 16 MiB");
				return {
					html,
					url: location.href,
					title: document.title,
					viewport: { width: window.innerWidth, height: window.innerHeight },
				};
			},
			args: [OVERLAY_HOST_TAG, SECRET_AUTOCOMPLETE_TOKENS],
		}),
		SCRIPT_TIMEOUT_MS,
		`Serializing the page in tab ${tabId} timed out`,
	);
	const page = main?.result;
	if (typeof page?.html !== "string") throw new Error(`Could not read the page HTML from tab ${tabId}`);
	if (
		(started.documentId !== undefined && main?.documentId !== started.documentId) ||
		(started.url !== undefined && started.url !== page.url)
	) {
		throw new Error("The page changed while it was being clipped; please retry");
	}
	const viewportChanged =
		pick !== null &&
		pick.kind !== "viewport" &&
		(pick.viewport.width !== page.viewport.width || pick.viewport.height !== page.viewport.height);
	let screenshotError: string | undefined;
	let png: Png | null = null;
	if (options.screenshot) {
		try {
			// Resizing or zooming invalidates the picked CSS rectangle; a full viewport is truthful and useful.
			png = (await captureActiveTab(windowId, tabId, viewportChanged ? null : pick)).png;
		} catch (error) {
			screenshotError = describeScreenshotError(error);
		}
	}
	return {
		url: page.url,
		title: page.title,
		html: page.html,
		...(pick?.kind === "element" && pick.html !== undefined ? { selectionHtml: pick.html } : {}),
		...(png ? { screenshotPng: png.image.data } : {}),
		...(screenshotError === undefined ? {} : { screenshotError }),
	};
}
