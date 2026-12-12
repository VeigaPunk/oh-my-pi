/**
 * Pure helpers for the `open_design` tool renderer.
 *
 * Everything here is host-agnostic and deterministic: no DOM access, no
 * network, no Node builtins. The URL parsers and `atob` are web-standard
 * globals available in both browsers and Bun.
 */
import type { MediaFailureNextStep } from "@oh-my-pi/open-design/contract";
import { isRecord } from "../util";

/** Maximum decoded payload of an inline image preview: 64 KiB. */
export const MAX_IMAGE_DATA_URL_BYTES = 64 * 1024;

/** Default cap for {@link stringList}. */
export const DEFAULT_STRING_LIST_LIMIT = 12;

/**
 * CSP for a sandboxed preview document. Everything is denied by default:
 * only inline styles/scripts and data:/blob: images and media may load, so a
 * preview cannot reach the network, load remote fonts/scripts, or navigate
 * the embedding page through `<base>`.
 */
export const PREVIEW_CSP = [
	"default-src 'none'",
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
/** Longest base64 payload that can decode to {@link MAX_IMAGE_DATA_URL_BYTES} bytes. */
const MAX_IMAGE_BASE64_CHARS = 4 * Math.ceil(MAX_IMAGE_DATA_URL_BYTES / 3);

/**
 * Accepts only an inline `data:image/(png|jpeg|webp|gif);base64,` payload,
 * validates the base64 alphabet/padding and the decoded size (≤ 64 KiB), and
 * returns the original string. SVG and every other scheme or MIME are
 * rejected; nothing is fetched or decoded into image data.
 */
export function safeImageDataUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const match = IMAGE_DATA_URL_RE.exec(value);
	if (match === null) return null;
	const payload = match[2];
	if (payload.length === 0 || payload.length > MAX_IMAGE_BASE64_CHARS) return null;
	let decoded: string;
	try {
		decoded = atob(payload);
	} catch {
		return null;
	}
	return decoded.length > 0 && decoded.length <= MAX_IMAGE_DATA_URL_BYTES ? value : null;
}

const BYTE_UNITS = ["KB", "MB", "GB", "TB", "PB"] as const;

/**
 * Human byte count in 1024-based units: `0 B`, `512 B`, `1.5 KB`, `2.3 MB`.
 * Non-finite, negative and non-number inputs → null.
 */
export function formatByteSize(value: unknown): string | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	if (value < 1024) return `${Math.round(value)} B`;
	let scaled = value / 1024;
	let unit = 0;
	while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
		scaled /= 1024;
		unit += 1;
	}
	const text = scaled >= 10 ? `${Math.round(scaled)}` : scaled.toFixed(1).replace(/\.0$/, "");
	return `${text} ${BYTE_UNITS[unit]}`;
}

const HEAD_TAG_RE = /<head(?=[\s>])/gi;
const HTML_TAG_RE = /<html(?=[\s>])/gi;

const PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(PREVIEW_CSP)}">`;

function escapeAttribute(value: string): string {
	return value.replace(/[&"<>]/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case '"':
				return "&quot;";
			case "<":
				return "&lt;";
			default:
				return "&gt;";
		}
	});
}

function isInsideComment(html: string, index: number): boolean {
	const commentStart = html.lastIndexOf("<!--", index);
	return commentStart !== -1 && html.lastIndexOf("-->", index) < commentStart;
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

function findOpenTag(html: string, pattern: RegExp): number | null {
	for (const match of html.matchAll(pattern)) {
		const start = match.index;
		if (isInsideComment(html, start)) continue;
		const end = findTagEnd(html, start + match[0].length);
		if (end !== -1) return end;
	}
	return null;
}

/**
 * Prefixes model-authored HTML with a restrictive CSP meta tag. The tag goes
 * right after an existing `<head …>`, else into a new `<head>` inserted after
 * `<html …>`, else before the fragment. Authored markup is never moved,
 * rewritten or executed; only the meta insertion point changes.
 */
export function sandboxedPreviewDocument(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const headEnd = findOpenTag(value, HEAD_TAG_RE);
	if (headEnd !== null) return `${value.slice(0, headEnd)}${PREVIEW_CSP_META}${value.slice(headEnd)}`;
	const htmlEnd = findOpenTag(value, HTML_TAG_RE);
	if (htmlEnd !== null) {
		return `${value.slice(0, htmlEnd)}<head>${PREVIEW_CSP_META}</head>${value.slice(htmlEnd)}`;
	}
	return `${PREVIEW_CSP_META}${value}`;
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
		guidance: "Adjust the prompt or references, then submit a new generation.",
	},
	"switch-model": { label: "Switch model", guidance: "Choose a different model for this request." },
	"open-settings": {
		label: "Open settings",
		guidance: "Review the media provider settings in Open Design.",
	},
	"sign-in": { label: "Sign in", guidance: "Sign in to the media provider, then try again." },
	"add-credit": { label: "Add credit", guidance: "Add provider credit before trying again." },
	"confirm-paid-resubmission": {
		label: "Confirm paid resubmission",
		guidance: "Resubmitting may incur provider charges; confirm before retrying.",
	},
	"retry-later": { label: "Retry later", guidance: "The provider is temporarily unavailable; retry later." },
	"update-app": { label: "Update app", guidance: "Update Open Design to a version that supports this request." },
	unsupported: { label: "Unsupported", guidance: "This request is not supported by the selected model." },
	"contact-support": { label: "Contact support", guidance: "Contact Open Design support with the task details." },
};

/** Classify a failure's `error.nextStep` code into display text; unknown codes → null. */
export function mediaNextStep(value: unknown): MediaNextStepView | null {
	if (typeof value !== "string" || !Object.hasOwn(MEDIA_NEXT_STEP_VIEWS, value)) return null;
	const id = value as MediaFailureNextStep;
	const view = MEDIA_NEXT_STEP_VIEWS[id];
	return { id, label: view.label, guidance: view.guidance };
}
