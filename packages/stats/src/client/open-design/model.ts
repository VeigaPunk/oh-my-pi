/**
 * Pure view-model helpers for the Open Design page: sub-route parsing, status
 * tones, search, and safe rendering of daemon-provided values.
 */

import type { Tone } from "../ui/Badge";
import type { OdProjectFile, OdRunEvent, OdRunStatus } from "./types";

export type OdTab =
	| "overview"
	| "projects"
	| "runs"
	| "design-systems"
	| "skills"
	| "plugins"
	| "templates"
	| "brands"
	| "artifacts"
	| "media"
	| "agents"
	| "routines"
	| "import";

export interface OdTabInfo {
	id: OdTab;
	label: string;
}

/** Sub-pages in display order. */
export const OD_TABS: readonly OdTabInfo[] = [
	{ id: "overview", label: "Overview" },
	{ id: "projects", label: "Projects" },
	{ id: "runs", label: "Runs" },
	{ id: "design-systems", label: "Design systems" },
	{ id: "skills", label: "Skills" },
	{ id: "plugins", label: "Plugins" },
	{ id: "templates", label: "Templates" },
	{ id: "brands", label: "Brands" },
	{ id: "artifacts", label: "Live artifacts" },
	{ id: "media", label: "Media" },
	{ id: "agents", label: "Agents" },
	{ id: "routines", label: "Routines" },
	{ id: "import", label: "Import" },
];

export interface OdLocation {
	tab: OdTab;
	/** Selected item within the tab (project id, run id, design system id …). */
	id: string | null;
}

/** `projects/abc` → `{ tab: "projects", id: "abc" }`; unknown tabs fall back to the overview. */
export function parseOdPath(path: string | null): OdLocation {
	if (!path) return { tab: "overview", id: null };
	const slash = path.indexOf("/");
	const head = slash === -1 ? path : path.slice(0, slash);
	const rest = slash === -1 ? "" : path.slice(slash + 1);
	const tab = OD_TABS.find(t => t.id === head)?.id;
	if (!tab) return { tab: "overview", id: null };
	return { tab, id: rest || null };
}

export function buildOdPath({ tab, id }: OdLocation): string | null {
	if (tab === "overview" && !id) return null;
	return id ? `${tab}/${id}` : tab;
}

/** Badge tone for a run status; every status still renders its word. */
export function runStatusTone(status: OdRunStatus | string | undefined): Tone {
	switch (status) {
		case "succeeded":
			return "ok";
		case "failed":
			return "bad";
		case "running":
		case "queued":
			return "accent";
		case "canceled":
			return "warn";
		default:
			return "neutral";
	}
}

export function isTerminalRun(status: OdRunStatus | string | undefined): boolean {
	return status === "succeeded" || status === "failed" || status === "canceled";
}

/**
 * Accept only plain CSS color literals from the daemon before they reach a
 * `style` attribute (hex, rgb/hsl/oklch/oklab/lab/lch functions, named colors).
 */
export function safeCssColor(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const color = value.trim();
	if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) return color;
	if (
		/^(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[-0-9.%\s,/a-z]*\)$/i.test(color) &&
		!/url|var|expression/i.test(color)
	)
		return color;
	if (/^[a-z]{3,20}$/i.test(color)) return color;
	return null;
}

/** Case-insensitive match of `query` against any of the given fields. */
export function matchesQuery(query: string, ...fields: readonly (string | null | undefined)[]): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return fields.some(field => field?.toLowerCase().includes(q));
}

/** Distinct non-empty values in first-seen order, for category filters. */
export function distinctValues<T>(items: readonly T[], pick: (item: T) => string | null | undefined): string[] {
	const seen = new Set<string>();
	for (const item of items) {
		const value = pick(item);
		if (value) seen.add(value);
	}
	return [...seen].sort((a, b) => a.localeCompare(b));
}

/** Files the daemon can render in a preview iframe. */
export function isPreviewableFile(file: Pick<OdProjectFile, "mime" | "name" | "type" | "kind">): boolean {
	if (file.type === "dir") return false;
	if (/^(?:text\/html|image\/|video\/|audio\/|application\/pdf|image\/svg)/.test(file.mime)) return true;
	return /\.(?:html?|svg|png|jpe?g|gif|webp|pdf|mp4|webm)$/i.test(file.name);
}

/** Prefer the project's HTML entry file, else the first previewable file. */
export function pickEntryFile(files: readonly OdProjectFile[]): OdProjectFile | null {
	const previewable = files.filter(isPreviewableFile);
	return (
		previewable.find(f => /^index\.html?$/i.test(f.name)) ??
		previewable.find(f => /\.html?$/i.test(f.name)) ??
		previewable[0] ??
		null
	);
}

/** Epoch milliseconds or seconds → milliseconds (the daemon mixes both in older rows). */
export function toMillis(value: number | null | undefined): number | null {
	if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
	return value < 1e12 ? value * 1000 : value;
}

export type RunEventKind = "text" | "thinking" | "tool" | "status" | "error" | "end" | "other";

export interface RunEventLine {
	kind: RunEventKind;
	/** Short human line for the live log. */
	text: string;
}

/**
 * Condense one SSE frame of a run stream (OD `ChatSseEvent`: `start`, `agent`,
 * `stdout`, `stderr`, `diagnostic`, `error`, `end`) into a log line, or `null`
 * for high-frequency frames that carry nothing a reader needs (tool input
 * deltas, token counters).
 */
export function describeRunEvent(ev: OdRunEvent): RunEventLine | null {
	let payload: unknown = ev.data;
	try {
		payload = JSON.parse(ev.data);
	} catch {
		// Plain-text data line.
	}
	const record: Record<string, unknown> = payload && typeof payload === "object" ? { ...payload } : {};
	const str = (key: string): string | undefined => {
		const value = record[key];
		return typeof value === "string" ? value : undefined;
	};
	switch (ev.event) {
		case "start":
			return { kind: "status", text: `started${str("agentId") ? ` · ${str("agentId")}` : ""}` };
		case "end":
			return { kind: "end", text: `run ${str("status") ?? "finished"}` };
		case "error":
			return { kind: "error", text: str("message") ?? str("error") ?? ev.data };
		case "stdout":
		case "stderr":
			return { kind: ev.event === "stderr" ? "error" : "other", text: str("chunk") ?? ev.data };
		case "agent":
			break;
		default:
			// Pipeline stages, diagnostics, ACP `tool_call` updates: bookkeeping
			// frames the status card already summarizes.
			return null;
	}
	switch (str("type")) {
		case "text_delta":
			return { kind: "text", text: str("delta") ?? "" };
		case "thinking_delta":
			return { kind: "thinking", text: str("delta") ?? "" };
		case "status": {
			const label = str("label") ?? "status";
			// ACP tool-call bookkeeping repeats what the `tool_use` lines already say.
			if (label.startsWith("tool_call")) return null;
			const model = str("model");
			return { kind: "status", text: label === "model" && model ? `model ${model}` : label.replaceAll("_", " ") };
		}
		case "tool_use":
			return { kind: "tool", text: str("name") ?? "tool" };
		case "tool_result":
			return record.isError === true
				? { kind: "error", text: str("content")?.slice(0, 400) ?? "tool failed" }
				: null;
		case "artifact":
		case "live_artifact":
			return { kind: "status", text: `artifact ${str("identifier") ?? str("title") ?? str("path") ?? ""}`.trim() };
		case "conversation_title":
			return { kind: "status", text: `title: ${str("title") ?? ""}` };
		case "raw":
			return { kind: "other", text: str("line") ?? "" };
		default:
			return null;
	}
}

/** Consecutive text (or thinking) deltas merged into paragraphs; other events stay one per line. */
export function mergeRunLines(lines: readonly RunEventLine[]): RunEventLine[] {
	const out: RunEventLine[] = [];
	for (const line of lines) {
		const last = out.at(-1);
		if ((line.kind === "text" || line.kind === "thinking") && last?.kind === line.kind)
			out[out.length - 1] = { kind: line.kind, text: last.text + line.text };
		else out.push(line);
	}
	return out;
}
