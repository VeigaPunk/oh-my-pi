/**
 * Pure helpers for the `open_design` tool renderer.
 *
 * Everything here is host-agnostic and deterministic: no DOM access, no
 * network, no Node builtins. The URL parsers and `atob` are web-standard
 * globals available in both browsers and Bun.
 */
import type { MediaFailureNextStep } from "@oh-my-pi/open-design/contract";
import { isRecord } from "../util";

/** Maximum total length of an inline image data URL: 64 KiB. */
export const MAX_IMAGE_DATA_URL_BYTES = 64 * 1024;

/** Maximum authored HTML accepted by the inline artifact preview. */
export const MAX_PREVIEW_HTML_CHARS = 64 * 1024;

/** Default cap for {@link stringList}. */
export const DEFAULT_STRING_LIST_LIMIT = 12;

/**
 * CSP for a sandboxed preview document. Everything is denied by default:
 * only inline styles/scripts and data:/blob: images and media may load, so
 * every subresource request to the network (remote fonts and scripts
 * included) is blocked and `<base>` cannot retarget the embedding page.
 * Scripts can still navigate the preview frame itself; the embedding host
 * page must add `frame-src 'none'` to block that (omp's collab page and
 * exported template do).
 */
export const PREVIEW_CSP = [
	"default-src 'none'",
	"connect-src 'none'",
	"img-src data: blob:",
	"media-src data: blob:",
	"font-src data:",
	"style-src 'unsafe-inline'",
	"script-src 'unsafe-inline'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

/** Only absolute http(s) URLs survive; returned normalized via `URL#href`. */
export function safeExternalUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text.length === 0) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	return url.username.length === 0 && url.password.length === 0 ? url.href : null;
}

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/i;
function hasImageSignature(mime: string, bytes: string): boolean {
	const code = (index: number) => bytes.charCodeAt(index);
	switch (mime.toLowerCase()) {
		case "image/png":
			return (
				bytes.length >= 8 &&
				code(0) === 0x89 &&
				bytes.slice(1, 4) === "PNG" &&
				code(4) === 0x0d &&
				code(5) === 0x0a &&
				code(6) === 0x1a &&
				code(7) === 0x0a
			);
		case "image/jpeg":
			return bytes.length >= 3 && code(0) === 0xff && code(1) === 0xd8 && code(2) === 0xff;
		case "image/gif":
			return bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a");
		case "image/webp":
			return bytes.length >= 12 && bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP";
		default:
			return false;
	}
}

/**
 * Accepts only a signature-checked `data:image/(png|jpeg|webp|gif);base64,`
 * payload whose complete data URL is at most 64 KiB. Only the first sixteen
 * base64 characters are decoded; length arithmetic handles the payload cap.
 */
export function safeImageDataUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > MAX_IMAGE_DATA_URL_BYTES) return null;
	const match = IMAGE_DATA_URL_RE.exec(value);
	if (match === null) return null;
	const payload = match[2];
	if (payload.length === 0 || payload.length % 4 === 1) return null;
	const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
	if (Math.floor((payload.length * 3) / 4) - padding <= 0) return null;
	try {
		return hasImageSignature(match[1], atob(payload.slice(0, 16))) ? value : null;
	} catch {
		return null;
	}
}

const BYTE_UNITS = ["KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * Human byte count in 1024-based units: `0 B`, `512 B`, `1.5 KiB`, `2.3 MiB`.
 * Non-finite, negative and non-number inputs → null.
 */
export function formatByteSize(value: unknown): string | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	let scaled = value;
	let unit = -1;
	while (unit < BYTE_UNITS.length - 1) {
		const rounded = scaled >= 10 || unit === -1 ? Math.round(scaled) : Number(scaled.toFixed(1));
		if (rounded < 1024) return `${rounded} ${unit === -1 ? "B" : BYTE_UNITS[unit]}`;
		scaled /= 1024;
		unit += 1;
	}
	return `${Math.round(scaled)} ${BYTE_UNITS[BYTE_UNITS.length - 1]}`;
}

const PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;

function isWhitespace(character: string | undefined): boolean {
	return character === " " || character === "\t" || character === "\n" || character === "\r" || character === "\f";
}

/** Index just past the tag's `>`, ignoring `>` inside quoted attribute values. */
function findTagEnd(html: string, from: number): number {
	let quote: '"' | "'" | null = null;
	for (let index = from; index < html.length; index += 1) {
		const character = html[index];
		if (quote !== null) {
			if (character === quote) quote = null;
		} else if (character === '"' || character === "'") {
			quote = character;
		} else if (character === ">") {
			return index + 1;
		}
	}
	return -1;
}

interface MetaToken {
	start: number;
	end: number;
}

/**
 * Locate lexical meta start tags using the HTML comment and bogus-comment
 * closing rules. Raw text is deliberately scanned too: removing an inert
 * pragma-looking string is safer than trying to reproduce foreign-content
 * and integration-point state with a second, subtly different HTML parser.
 */
function scanMetaTags(html: string): MetaToken[] {
	const tokens: MetaToken[] = [];
	let index = 0;
	while (index < html.length) {
		const open = html.indexOf("<", index);
		if (open === -1) break;
		if (html.startsWith("<!--", open)) {
			if (html.startsWith("<!-->", open) || html.startsWith("<!--->", open)) {
				index = html.indexOf(">", open + 4) + 1;
				continue;
			}
			const close = /--!?>/g;
			close.lastIndex = open + 4;
			const match = close.exec(html);
			index = match === null ? html.length : match.index + match[0].length;
			continue;
		}
		const next = html[open + 1];
		if (next === "!" || next === "?") {
			const close = html.indexOf(">", open + 2);
			index = close === -1 ? html.length : close + 1;
			continue;
		}
		const nameStart = open + 1;
		const first = html[nameStart];
		if (first === undefined || !((first >= "a" && first <= "z") || (first >= "A" && first <= "Z"))) {
			index = open + 1;
			continue;
		}
		let nameEnd = nameStart;
		while (nameEnd < html.length && !isWhitespace(html[nameEnd]) && html[nameEnd] !== "/" && html[nameEnd] !== ">") {
			nameEnd += 1;
		}
		const end = findTagEnd(html, nameEnd);
		if (end === -1) break;
		if (html.slice(nameStart, nameEnd).toLowerCase() === "meta") tokens.push({ start: open, end });
		index = end;
	}
	return tokens;
}

/** True when the meta start tag has an `http-equiv` attribute, including a bare one. */
function hasHttpEquiv(html: string, token: MetaToken): boolean {
	const limit = token.end - 1;
	let index = token.start + 5;
	while (index < limit) {
		if (isWhitespace(html[index]) || html[index] === "/") {
			index += 1;
			continue;
		}
		const nameStart = index;
		while (index < limit && !isWhitespace(html[index]) && html[index] !== "=" && html[index] !== "/") index += 1;
		if (html.slice(nameStart, index).toLowerCase() === "http-equiv") return true;
		while (index < limit && isWhitespace(html[index])) index += 1;
		if (html[index] !== "=") continue;
		index += 1;
		while (index < limit && isWhitespace(html[index])) index += 1;
		const quote = html[index];
		if (quote === '"' || quote === "'") {
			const close = html.indexOf(quote, index + 1);
			index = close === -1 || close > limit ? limit : close + 1;
		} else {
			while (index < limit && !isWhitespace(html[index])) index += 1;
		}
	}
	return false;
}

/**
 * Remove every meta with `http-equiv`, regardless of spelling or character
 * references. srcDoc already has a Unicode string and an injected CSP, so no
 * authored pragma (refresh, content-type, or a second CSP) is needed.
 */
function stripHttpEquivMetas(html: string): string {
	const spans = scanMetaTags(html).filter(token => hasHttpEquiv(html, token));
	if (spans.length === 0) return html;
	const parts: string[] = [];
	let cursor = 0;
	for (const { start, end } of spans) {
		parts.push(html.slice(cursor, start));
		cursor = end;
	}
	parts.push(html.slice(cursor));
	return parts.join("");
}

/**
 * Build a standards-mode document with the CSP in a parser-created head. The
 * explicit head is closed before any authored markup, so malformed comments,
 * foreign content, templates, body tags, and fake heads cannot move the policy.
 * All authored `http-equiv` metas are removed, eliminating refresh navigation.
 */
export function sandboxedPreviewDocument(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0 || value.length > MAX_PREVIEW_HTML_CHARS) {
		return null;
	}
	return `<!doctype html><head>${PREVIEW_CSP_META}</head>${stripHttpEquivMetas(value)}`;
}

/**
 * Strings from an array, trimmed and de-duplicated in first-seen order, capped
 * at `limit` (default 12). Non-arrays and non-string entries contribute none;
 * a negative limit yields an empty list and a non-finite one falls back to the
 * default.
 */
export function stringList(value: unknown, limit: number = DEFAULT_STRING_LIST_LIMIT): string[] {
	if (!Array.isArray(value)) return [];
	const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_STRING_LIST_LIMIT;
	if (max === 0) return [];
	const seen = new Set<string>();
	const items: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const text = entry.trim();
		if (text.length === 0 || seen.has(text)) continue;
		seen.add(text);
		items.push(text);
		if (items.length === max) break;
	}
	return items;
}

/** Lifecycle state of a `mediaTask` details payload, independent of the raw status variants. */
export type MediaTaskState = "pending" | "done" | "failed" | "interrupted";

/**
 * Classify a media task by its daemon status. Queued, running and unknown statuses
 * are pending; an `isError` result that is not an interruption is a failure.
 */
export function mediaTaskState(status: unknown, isError = false): MediaTaskState {
	const value = typeof status === "string" ? status.trim().toLowerCase() : "";
	if (value === "interrupted") return "interrupted";
	if (value === "failed" || isError) return "failed";
	return value === "done" ? "done" : "pending";
}

/**
 * True when `task` is a wait snapshot instead of a generateMedia submission receipt.
 * Receipts only carry `taskId`, `status` and `startedAt`; snapshots add progress
 * and `nextSince`.
 */
export function isMediaTaskSnapshot(task: unknown): boolean {
	return isRecord(task) && (Array.isArray(task.progress) || typeof task.nextSince === "number");
}

/** Trimmed, non-empty progress lines from a media task receipt or snapshot, in order. */
export function mediaProgressLines(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const lines: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const line = entry.trim();
		if (line.length > 0) lines.push(line);
	}
	return lines;
}

/**
 * Labels for the daemon's placeholder flags. A stub is a stand-in output and must
 * never be described as a generated deliverable.
 */
export function mediaStubLabels(file: unknown): string[] {
	if (!isRecord(file)) return [];
	const labels: string[] = [];
	if (file.intentionalStub === true) labels.push("intentional placeholder");
	if (file.usedStubFallback === true) labels.push("stub fallback");
	return labels;
}

export interface MediaNextStepView {
	id: MediaFailureNextStep;
	label: string;
	guidance: string;
}

/**
 * Display classification for every contract `nextStep`. Keyed by the full union so
 * a new contract step fails the type check until it has guidance here.
 */
const MEDIA_NEXT_STEP_VIEWS: Record<MediaFailureNextStep, { label: string; guidance: string }> = {
	"revise-request": {
		label: "Revise request",
		guidance: "Revise the prompt or references, then submit a new generation.",
	},
	"switch-model": { label: "Switch model", guidance: "Choose another model, then submit a new generation." },
	"open-settings": {
		label: "Open settings",
		guidance: "Open the media provider settings, then submit a new generation.",
	},
	"sign-in": { label: "Sign in", guidance: "Sign in to the media provider, then submit a new generation." },
	"add-credit": { label: "Add credit", guidance: "Add credit to the provider account, then submit a new generation." },
	"confirm-paid-resubmission": {
		label: "Confirm paid resubmission",
		guidance: "Confirm the paid resubmission in Open Design; this dashboard never retries.",
	},
	"retry-later": { label: "Retry later", guidance: "The provider is busy; submit a new generation later." },
	"update-app": {
		label: "Update app",
		guidance: "Update Open Design until it supports this request, then try again.",
	},
	unsupported: { label: "Unsupported", guidance: "The provider does not support this model or request." },
	"contact-support": { label: "Contact support", guidance: "Contact the media provider's support." },
};

/** Classify a failure's `error.nextStep` code into display text; unknown codes → null. */
export function mediaNextStep(value: unknown): MediaNextStepView | null {
	if (typeof value !== "string" || !Object.hasOwn(MEDIA_NEXT_STEP_VIEWS, value)) return null;
	const id = value as MediaFailureNextStep;
	const view = MEDIA_NEXT_STEP_VIEWS[id];
	return { id, label: view.label, guidance: view.guidance };
}
