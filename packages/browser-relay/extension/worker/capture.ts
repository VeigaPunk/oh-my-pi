/**
 * Tab screenshots for the panel: the visible viewport, or a region or element the user picks with the overlay,
 * cropped from the viewport capture. The overlay is hidden around every capture so it never shows in the image.
 */
import type { ImageContent } from "@oh-my-pi/pi-wire";
import { type Capture, OVERLAY_HOST_TAG, type PageClip, type PickResult, type Rect, type Size } from "../messages";
import { overlay } from "./overlay-host";

/** A PNG with its pixel size. */
export interface Png {
	image: ImageContent;
	width: number;
	height: number;
}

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
	const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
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
	const bitmap = await decode(await chrome.tabs.captureVisibleTab(windowId, { format: "png" }));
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

/** The tab as it is now, activated when it is not: Chrome captures only the active tab of a window. */
async function activeTab(tabId: number): Promise<chrome.tabs.Tab> {
	const tab = await chrome.tabs.get(tabId);
	if (!tab.active) return (await chrome.tabs.update(tabId, { active: true })) ?? (await chrome.tabs.get(tabId));
	return tab;
}

/** Run `capture` with the tab's overlay hidden, restoring it afterwards. */
async function withOverlayHidden<T>(tabId: number, capture: () => Promise<T>): Promise<T> {
	// Only a running overlay can show in the image; hiding injects nothing where none runs.
	const hidden = await chrome.tabs
		.sendMessage(tabId, { omp: "overlay", op: "hide" }, { frameId: 0 })
		.then(() => true)
		.catch(() => false);
	try {
		return await capture();
	} finally {
		if (hidden) await chrome.tabs.sendMessage(tabId, { omp: "overlay", op: "show" }, { frameId: 0 }).catch(() => {});
	}
}

/** Capture `tabId`'s viewport, or the region or element the user picks in it; null when the pick is cancelled. */
export async function captureTab(
	tabId: number,
	mode: "viewport" | "region" | "element",
	pickId: string = crypto.randomUUID(),
): Promise<Capture | null> {
	await activeTab(tabId);
	const pick =
		mode === "viewport"
			? null
			: await overlay<PickResult | null>(tabId, { omp: "overlay", op: "pick", mode, pickId });
	if (mode !== "viewport" && !pick) return null;
	// The pick takes as long as the user takes; the tab must be the active one at the moment of the capture.
	const current = await activeTab(tabId);
	const png = await withOverlayHidden(tabId, () => capturePicked(current.windowId, pick));
	return {
		...png,
		tabId,
		url: current.url ?? current.pendingUrl ?? "",
		...(pick?.kind === "element" ? { caption: pick.descriptor } : {}),
	};
}

/**
 * The page source for an Open Design clip, plus the element the user picks and a screenshot when asked; null when
 * the pick is cancelled. The picker runs once, and only a wanted screenshot captures the tab.
 */
export async function clipTab(
	tabId: number,
	options: { selection: boolean; screenshot: boolean },
	pickId: string = crypto.randomUUID(),
): Promise<PageClip | null> {
	// Preflight before the user spends time picking, and retain Chrome's document identity across the pick.
	const [before] = await chrome.scripting.executeScript({
		target: { tabId, frameIds: [0] },
		func: () => ({ url: location.href }),
	});
	const tab = await chrome.tabs.get(tabId);
	if ((options.selection || options.screenshot) && !tab.active) await chrome.tabs.update(tabId, { active: true });
	const pick = options.selection
		? await overlay<PickResult | null>(tabId, {
				omp: "overlay",
				op: "pick",
				mode: "element",
				includeHtml: true,
				pickId,
			})
		: null;
	if (options.selection && !pick) return null;
	if (pick?.kind === "element" && pick.html !== undefined && pick.html.length > 16 * 1024 * 1024)
		throw new Error("Selected element HTML exceeds 16 MiB");
	const [main] = await chrome.scripting.executeScript({
		target: { tabId, frameIds: [0] },
		// Serialize the live DOM, then clean an inert document. No cloned custom element is upgraded or executed.
		func: (hostTag: string) => {
			const source = document.documentElement.outerHTML;
			if (source.length > 16 * 1024 * 1024) throw new Error("Page HTML exceeds 16 MiB");
			const inert = new DOMParser().parseFromString(source, "text/html");
			for (const host of inert.querySelectorAll(hostTag)) host.remove();
			const doctypeName = document.doctype?.name;
			const doctype = typeof doctypeName === "string" && doctypeName !== "" ? `<!DOCTYPE ${doctypeName}>` : "";
			return {
				html: `${doctype}${inert.documentElement.outerHTML}`,
				url: location.href,
				title: document.title,
				viewport: { width: window.innerWidth, height: window.innerHeight },
			};
		},
		args: [OVERLAY_HOST_TAG],
	});
	const page = main?.result;
	if (typeof page?.html !== "string") throw new Error(`Could not read the page HTML from tab ${tabId}`);
	const beforeUrl = before?.result?.url;
	if (
		(before?.documentId !== undefined && main?.documentId !== before.documentId) ||
		(beforeUrl !== undefined && beforeUrl !== page.url)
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
			png = await withOverlayHidden(tabId, async () => {
				const active = await activeTab(tabId);
				// Resizing or zooming invalidates the picked CSS rectangle; a full viewport is truthful and useful.
				return capturePicked(active.windowId, viewportChanged ? null : pick);
			});
		} catch (error) {
			screenshotError = error instanceof Error ? error.message : String(error);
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
