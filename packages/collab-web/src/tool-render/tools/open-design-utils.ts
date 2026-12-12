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
 * Accepts only an inline `data:image/(png|jpeg|webp|gif);base64,` payload —
 * exactly the raster types the host thumbnail producer emits — validates the
 * base64 alphabet/padding and the decoded size (≤ 64 KiB), and returns the
 * original string. SVG, AVIF and every other scheme or MIME are rejected;
 * nothing is fetched or decoded into image data.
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

/** Index just past the tag name of a start/end tag starting at `from`. */
function findTagNameEnd(html: string, from: number): number {
	let index = from;
	while (index < html.length && !isWhitespace(html[index]) && html[index] !== "/" && html[index] !== ">") index += 1;
	return index;
}

/**
 * Elements whose content the HTML parser reads as raw text (or as an inert
 * comment when scripting is on, which a sandboxed preview always is): a
 * `<head>` or `<meta>` written inside one is text, never an element.
 */
const RAW_TEXT_TAGS: Readonly<Record<string, true>> = {
	script: true,
	style: true,
	textarea: true,
	title: true,
	xmp: true,
	iframe: true,
	noembed: true,
	noframes: true,
	noscript: true,
	plaintext: true,
};

/** One markup token in document order; `name` is lowercased and empty for non-tags. */
interface MarkupToken {
	kind: "start" | "end" | "comment" | "declaration";
	name: string;
	start: number;
	end: number;
}

/** Index just past the closing tag of a raw-text element, or the document end. */
function rawTextEnd(html: string, name: string, from: number): number {
	if (name === "plaintext") return html.length;
	const closing = new RegExp(`</${name}(?=[\\s/>])`, "gi");
	closing.lastIndex = from;
	const match = closing.exec(html);
	if (match === null) return html.length;
	const end = findTagEnd(html, match.index + match[0].length);
	return end === -1 ? html.length : end;
}

/**
 * Tokenize markup without a DOM: comments and declarations are skipped,
 * quoted attribute values are consumed with their tag, and raw-text elements
 * swallow their content. Only real tags become `start`/`end` tokens, so text
 * that merely looks like a tag can never be mistaken for one.
 */
function scanMarkup(html: string): MarkupToken[] {
	const tokens: MarkupToken[] = [];
	let index = 0;
	while (index < html.length) {
		const open = html.indexOf("<", index);
		if (open === -1) break;
		if (html.startsWith("<!--", open)) {
			const close = html.indexOf("-->", open + 4);
			const end = close === -1 ? html.length : close + 3;
			tokens.push({ kind: "comment", name: "", start: open, end });
			index = end;
			continue;
		}
		const next = html[open + 1];
		if (next === "!" || next === "?") {
			const end = findTagEnd(html, open + 2);
			if (end === -1) break;
			tokens.push({ kind: "declaration", name: "", start: open, end });
			index = end;
			continue;
		}
		const closing = next === "/";
		const nameStart = open + (closing ? 2 : 1);
		const first = html[nameStart];
		if (first === undefined || !((first >= "a" && first <= "z") || (first >= "A" && first <= "Z"))) {
			index = open + 1;
			continue;
		}
		const nameEnd = findTagNameEnd(html, nameStart);
		const end = findTagEnd(html, nameEnd);
		if (end === -1) break;
		const name = html.slice(nameStart, nameEnd).toLowerCase();
		tokens.push({ kind: closing ? "end" : "start", name, start: open, end });
		index = closing || RAW_TEXT_TAGS[name] !== true ? end : rawTextEnd(html, name, end);
	}
	return tokens;
}

const NUMERIC_ENTITY_RE = /&#(x[0-9a-f]+|[0-9]+);/gi;

/**
 * The parser decodes numeric character references in attribute values, so a
 * pragma can be spelled `&#114;efresh`. Only terminated references decode:
 * an unterminated one in an attribute value stays literal text.
 */
function decodeNumericEntities(value: string): string {
	return value.replace(NUMERIC_ENTITY_RE, (match, body: string) => {
		const hex = body[1] === "x" || body[1] === "X";
		const code = Number.parseInt(hex ? body.slice(2) : body, hex ? 16 : 10);
		return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
	});
}

/** Raw value of the first `name` attribute of one start tag, or null when absent. */
function attributeValue(html: string, token: MarkupToken, name: string): string | null {
	const limit = token.end - 1;
	let index = token.start + 1 + token.name.length;
	while (index < limit) {
		if (isWhitespace(html[index]) || html[index] === "/") {
			index += 1;
			continue;
		}
		const nameStart = index;
		while (index < limit && !isWhitespace(html[index]) && html[index] !== "=" && html[index] !== "/") index += 1;
		const attribute = html.slice(nameStart, index).toLowerCase();
		while (index < limit && isWhitespace(html[index])) index += 1;
		let value: string | null = null;
		if (html[index] === "=") {
			index += 1;
			while (index < limit && isWhitespace(html[index])) index += 1;
			const quote = html[index];
			if (quote === '"' || quote === "'") {
				const close = html.indexOf(quote, index + 1);
				const stop = close === -1 || close > limit ? limit : close;
				value = html.slice(index + 1, stop);
				index = stop < limit ? stop + 1 : limit;
			} else {
				const valueStart = index;
				while (index < limit && !isWhitespace(html[index])) index += 1;
				value = html.slice(valueStart, index);
			}
		}
		if (attribute === name) return value;
	}
	return null;
}

/**
 * Remove every real `<meta http-equiv="refresh">` element. A refresh pragma
 * navigates the frame regardless of CSP, so the preview document must not
 * carry one; metas inside comments or raw text are inert text and are kept.
 */
function stripRefreshPragmas(html: string): string {
	const spans: [number, number][] = [];
	for (const token of scanMarkup(html)) {
		if (token.kind !== "start" || token.name !== "meta") continue;
		const pragma = attributeValue(html, token, "http-equiv");
		if (pragma !== null && decodeNumericEntities(pragma).trim().toLowerCase() === "refresh") {
			spans.push([token.start, token.end]);
		}
	}
	if (spans.length === 0) return html;
	let stripped = "";
	let cursor = 0;
	for (const [start, end] of spans) {
		stripped += html.slice(cursor, start);
		cursor = end;
	}
	return stripped + html.slice(cursor);
}

/** Where the CSP meta goes, and whether it needs its own `<head>` wrapper. */
interface CspInsertion {
	offset: number;
	wrapper: boolean;
}

/**
 * Pick an insertion point the HTML parser will put in the document's head: a
 * browser ignores a `<meta>` CSP delivered anywhere else, and everything after
 * the first body-opening token already belongs to the body. Only comments,
 * declarations, whitespace, `<html …>` and `<head …>` may precede it.
 */
function cspInsertion(html: string): CspInsertion {
	let doctypeEnd: number | null = null;
	let htmlEnd: number | null = null;
	let cursor = 0;
	for (const token of scanMarkup(html)) {
		// Character data between tokens opens the body: nothing later can be in the head.
		if (html.slice(cursor, token.start).trim().length > 0) break;
		cursor = token.end;
		if (token.kind === "comment") continue;
		if (token.kind === "declaration") {
			if (doctypeEnd === null && /^<!doctype/i.test(html.slice(token.start, token.end))) doctypeEnd = token.end;
			continue;
		}
		if (token.kind !== "start") break;
		if (token.name === "head") return { offset: token.end, wrapper: false };
		if (token.name === "html") {
			htmlEnd ??= token.end;
			continue;
		}
		break;
	}
	if (htmlEnd !== null) return { offset: htmlEnd, wrapper: true };
	return { offset: doctypeEnd ?? 0, wrapper: false };
}

/**
 * Prefixes model-authored HTML with a restrictive CSP meta tag. The tag goes
 * right after a real `<head …>`, else into a new `<head>` inserted after a
 * real `<html …>`, else after the doctype, else before the fragment — never
 * into a script/style/textarea body, a quoted attribute value, a comment or an
 * already-open body, where a browser would ignore it. `<meta http-equiv="refresh">`
 * elements are dropped because a refresh pragma navigates regardless of CSP.
 * Nothing else in the authored markup is moved, rewritten or executed.
 */
export function sandboxedPreviewDocument(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const document = stripRefreshPragmas(value);
	const { offset, wrapper } = cspInsertion(document);
	const meta = wrapper ? `<head>${PREVIEW_CSP_META}</head>` : PREVIEW_CSP_META;
	return `${document.slice(0, offset)}${meta}${document.slice(offset)}`;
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
