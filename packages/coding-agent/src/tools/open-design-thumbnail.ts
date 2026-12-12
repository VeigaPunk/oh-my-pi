/**
 * Inline preview thumbnails for `open_design` tool details.
 *
 * The shared contract caps `thumbnailDataUrl` at 64 KiB and transcripts render it offline, so the
 * output is always a base64 data URL of a raster image — never HTML or SVG. Raster inputs that
 * already fit are passed through as their own base64; larger ones go through the native
 * `resizeImage` pipeline. HTML and SVG documents become a real JPEG screenshot taken by the
 * already-installed, isolated Puppeteer Chromium. Rendering never touches the network (request
 * interception aborts everything but inline `data:`/`about:` URLs), never runs page scripts, and
 * never reuses a user session: each capture launches its own headless browser with a throwaway
 * profile. When Chromium is absent or sandboxed launch is not possible the thumbnail is omitted
 * rather than downloaded or installed.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { parseHeifImageMimeType } from "@oh-my-pi/pi-utils/mime";
import type { Browser } from "puppeteer-core";
import { readImageHeaderDimensions, resizeImage } from "../utils/image-resize";
import { decodeStillImageJpeg } from "../utils/video";
import {
	chromiumNeedsDownload,
	closeLaunchedBrowser,
	ensureChromiumExecutable,
	loadPuppeteer,
	removeUserDataDir,
} from "./browser/launch";

/** Largest `thumbnailDataUrl` the shared contract permits, prefix and base64 included. */
const MAX_THUMBNAIL_DATA_URL_BYTES = 64 * 1024;
/** Largest HTML/SVG document handed to the renderer; bigger previews are not worth a thumbnail. */
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
/** Largest raster input decoded; bounds `Bun.Image` and renderer memory. */
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** Wall-clock budget for one thumbnail, including browser launch and shutdown. */
const THUMBNAIL_DEADLINE_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 8_000;
const RENDER_TIMEOUT_MS = 5_000;
/** Viewport crop of the rendered document; a fixed size keeps capture and output bounded. */
const SCREENSHOT_VIEWPORT = { width: 1200, height: 750 } as const;
/** Longest edge kept for scaled-down thumbnails. */
const MAX_THUMBNAIL_EDGE = 1200;
const JPEG_QUALITY = 76;

const RASTER_MIME_TYPES: Readonly<Record<string, true>> = {
	"image/png": true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif": true,
};
/**
 * HEIF-family stills. They are not raster inputs: `Bun.Image` cannot decode them here, and their own
 * bytes are never emitted, because the collab card renders only the four types in
 * {@link OUTPUT_MIME_TYPES}. They are transcoded to JPEG first.
 */
const HEIF_MIME_TYPES: Readonly<Record<string, true>> = {
	"image/avif": true,
	"image/heic": true,
	"image/heif": true,
};
/** The only formats a thumbnail may leave this module in; the collab card rejects every other one. */
const OUTPUT_MIME_TYPES: Readonly<Record<string, true>> = {
	"image/png": true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif": true,
};
const HTML_MIME_TYPES: Readonly<Record<string, true>> = {
	"text/html": true,
	"application/xhtml+xml": true,
};
const SVG_MIME_TYPE = "image/svg+xml";
/**
 * Restrictive policy injected ahead of the document's own resources. It blocks every network
 * escape (external CSS, fonts, media, frames, preloads, DNS-prefetch targets) while keeping inline
 * styles and `data:` images working; JavaScript is disabled separately.
 */
const THUMBNAIL_CSP =
	"default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; " +
	"script-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; " +
	"base-uri 'none'; form-action 'none'";

/** Raster format confirmed by magic bytes; caller-supplied metadata alone is never trusted. */
function sniffRasterMimeType(bytes: Uint8Array): string | undefined {
	const header = readImageHeaderDimensions(bytes);
	if (header) return header.mimeType;
	const heifMimeType = parseHeifImageMimeType(bytes);
	return heifMimeType && RASTER_MIME_TYPES[heifMimeType] === true ? heifMimeType : undefined;
}

/** Raw byte budget whose base64 encoding, plus `prefix`, stays within the contract cap. */
function maxPayloadBytes(prefix: string): number {
	return Math.floor((MAX_THUMBNAIL_DATA_URL_BYTES - prefix.length) / 4) * 3;
}

/** Base64 data URL for `bytes`, or undefined when it would exceed the contract cap. */
function dataUrlWithinBudget(bytes: Uint8Array, mimeType: string): string | undefined {
	const prefix = `data:${mimeType};base64,`;
	if (bytes.length > maxPayloadBytes(prefix)) return undefined;
	const url = `${prefix}${Buffer.from(bytes).toString("base64")}`;
	return url.length <= MAX_THUMBNAIL_DATA_URL_BYTES ? url : undefined;
}

/** Insert the policy as the first child of `<head>` so it precedes every resource the document loads. */
function withCsp(html: string): string {
	const meta = `<meta http-equiv="Content-Security-Policy" content="${THUMBNAIL_CSP}">`;
	const head = /<head(?:\s[^>]*)?>/i.exec(html);
	if (head) {
		const at = head.index + head[0].length;
		return html.slice(0, at) + meta + html.slice(at);
	}
	const htmlTag = /<html(?:\s[^>]*)?>/i.exec(html);
	if (htmlTag) {
		const at = htmlTag.index + htmlTag[0].length;
		return `${html.slice(0, at)}<head>${meta}</head>${html.slice(at)}`;
	}
	const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
	const at = doctype ? doctype.index + doctype[0].length : 0;
	return html.slice(0, at) + meta + html.slice(at);
}

/** Static SVG document for the screenshot. SVG in `<img>` runs no scripts and fetches nothing. */
function svgDocument(svgMarkup: string): string {
	const base64 = Buffer.from(svgMarkup, "utf8").toString("base64");
	return (
		'<!doctype html><html><head><meta charset="utf-8">' +
		`<meta http-equiv="Content-Security-Policy" content="${THUMBNAIL_CSP}">` +
		"<style>html,body{height:100%;margin:0;background:#fff}" +
		"body{display:flex;align-items:center;justify-content:center;overflow:hidden}" +
		"img{max-width:100%;max-height:100%}</style></head><body>" +
		`<img alt="" src="data:image/svg+xml;base64,${base64}"></body></html>`
	);
}

/**
 * Render `html` in an isolated, sandboxed headless Chromium and return a JPEG screenshot.
 * Returns undefined when Chromium is not already installed or the sandboxed launch is unavailable.
 */
async function renderDocument(html: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
	if (await chromiumNeedsDownload()) {
		logger.debug("Open Design thumbnail skipped: Chromium is not installed");
		return undefined;
	}
	const executablePath = await ensureChromiumExecutable();
	if (!executablePath) return undefined;
	const puppeteer = await untilAborted(signal, () => loadPuppeteer());
	const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-od-thumbnail-"));
	let browser: Browser | undefined;
	try {
		// No `--no-sandbox`: the renderer keeps Chromium's sandbox. Puppeteer only adds that flag
		// behind PUPPETEER_DANGEROUS_NO_SANDBOX, and the ignore list strips it even then.
		browser = await puppeteer.launch({
			executablePath,
			headless: true,
			pipe: true,
			args: [
				`--user-data-dir=${userDataDir}`,
				"--no-proxy-server",
				// Nothing resolves or connects; data: URLs and the document itself never need DNS.
				"--host-resolver-rules=MAP * ~NOTFOUND",
				"--disable-background-networking",
				"--disable-component-update",
				"--disable-domain-reliability",
				"--disable-sync",
				"--no-pings",
				"--disable-dev-shm-usage",
				"--hide-scrollbars",
				"--force-color-profile=srgb",
				`--window-size=${SCREENSHOT_VIEWPORT.width},${SCREENSHOT_VIEWPORT.height}`,
			],
			ignoreDefaultArgs: ["--no-sandbox"],
			defaultViewport: { ...SCREENSHOT_VIEWPORT, deviceScaleFactor: 1 },
			protocolTimeout: THUMBNAIL_DEADLINE_MS,
			timeout: LAUNCH_TIMEOUT_MS,
			signal,
		});
		const launched = browser;
		const context = await untilAborted(signal, () => launched.createBrowserContext());
		return await untilAborted(signal, async () => {
			const page = await context.newPage();
			await page.setJavaScriptEnabled(false);
			await page.setCacheEnabled(false);
			await page.setRequestInterception(true);
			page.on("request", request => {
				const url = request.url();
				if (url.startsWith("data:") || url.startsWith("about:")) {
					void request.continue().catch(() => undefined);
					return;
				}
				void request.abort("blockedbyclient").catch(() => undefined);
			});
			await page.setContent(html, { waitUntil: "load", timeout: RENDER_TIMEOUT_MS });
			return page.screenshot({ type: "jpeg", quality: JPEG_QUALITY, fullPage: false, fromSurface: true });
		});
	} finally {
		try {
			if (browser) await closeLaunchedBrowser({ browser, userDataDir });
		} finally {
			await removeUserDataDir(userDataDir);
		}
	}
}

/** The MIME type a `data:` URL declares, or an empty string when it is not one. */
function dataUrlMimeType(url: string): string {
	const match = /^data:([^;,]+);base64,/i.exec(url);
	return (match?.[1] ?? "").toLowerCase();
}

/**
 * AVIF/HEIC/HEIF still bytes as JPEG bytes, decoded by the system ffmpeg the agent already uses for
 * stills. An absent or too-old ffmpeg throws, which the caller turns into "no thumbnail".
 */
async function transcodeHeif(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-od-heif-"));
	try {
		const input = path.join(dir, "input.heif");
		await Bun.write(input, bytes);
		return await decodeStillImageJpeg(input, MAX_IMAGE_BYTES, signal);
	} finally {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Fit raster bytes into a contract-sized data URL, scaling through the native image pipeline. */
async function encodeThumbnail(bytes: Uint8Array, signal: AbortSignal): Promise<string | undefined> {
	signal.throwIfAborted();
	const sourceMimeType = sniffRasterMimeType(bytes);
	if (!sourceMimeType) return undefined;
	const direct = dataUrlWithinBudget(bytes, sourceMimeType);
	if (direct) return direct;
	const resized = await resizeImage(
		{ bytes, mimeType: sourceMimeType },
		{
			maxWidth: MAX_THUMBNAIL_EDGE,
			maxHeight: MAX_THUMBNAIL_EDGE,
			minDimension: 1,
			// All thumbnail prefixes are at most as long as the JPEG one, so this budget fits any.
			maxBytes: maxPayloadBytes("data:image/jpeg;base64,"),
			jpegQuality: JPEG_QUALITY,
		},
	);
	signal.throwIfAborted();
	if (resized.decodeFailed) return undefined;
	const resizedMimeType = sniffRasterMimeType(resized.buffer);
	return resizedMimeType ? dataUrlWithinBudget(resized.buffer, resizedMimeType) : undefined;
}

/** One thumbnail attempt for a decoded media type, without the caller's signal handling. */
async function produceThumbnail(
	content: string | Uint8Array,
	mediaType: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (HTML_MIME_TYPES[mediaType] === true || mediaType === SVG_MIME_TYPE) {
		if (typeof content !== "string") return undefined;
		const pageHtml = mediaType === SVG_MIME_TYPE ? svgDocument(content) : withCsp(content);
		if (Buffer.byteLength(pageHtml, "utf8") > MAX_DOCUMENT_BYTES) return undefined;
		const shot = await renderDocument(pageHtml, signal);
		return shot ? await encodeThumbnail(shot, signal) : undefined;
	}
	if (!(content instanceof Uint8Array) || content.length === 0 || content.length > MAX_IMAGE_BYTES) return undefined;
	if (RASTER_MIME_TYPES[mediaType] === true) return await encodeThumbnail(content, signal);
	if (HEIF_MIME_TYPES[mediaType] === true) {
		// The decoded bytes win over the declared type: a PNG served as `image/avif` still thumbnails as
		// the PNG it is, while real HEIF bytes are transcoded.
		if (sniffRasterMimeType(content) !== undefined) return await encodeThumbnail(content, signal);
		return await encodeThumbnail(await transcodeHeif(content, signal), signal);
	}
	return undefined;
}

/**
 * Build a bounded inline thumbnail for an Open Design preview.
 *
 * `content` is the preview body: HTML/SVG markup as a string, or image bytes. `mimeType` selects the
 * pipeline; unknown types, bytes for markup, and strings for raster yield no thumbnail. The result is
 * a `data:` URL of at most 64 KiB in one of {@link OUTPUT_MIME_TYPES} — AVIF/HEIF inputs are transcoded
 * to JPEG first and never emitted as their own format — or undefined when none can be produced.
 * Aborting `signal` cancels the work and rejects with the abort reason.
 */
export async function openDesignThumbnail(
	content: string | Uint8Array,
	mimeType: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	signal?.throwIfAborted();
	const mediaType = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
	const deadline = AbortSignal.timeout(THUMBNAIL_DEADLINE_MS);
	const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
	try {
		const url = await produceThumbnail(content, mediaType, lifetime);
		// Last line of defence: a thumbnail the collab card cannot render is worse than none.
		return url !== undefined && OUTPUT_MIME_TYPES[dataUrlMimeType(url)] === true ? url : undefined;
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		logger.debug("Open Design thumbnail unavailable", { mimeType: mediaType });
		return undefined;
	}
}
