/**
 * Pure view-model helpers for the Open Design page: sub-route parsing, status
 * tones, search, and safe rendering of daemon-provided values.
 */

import { PREVIEW_SCOPE_TTL_MS } from "@oh-my-pi/open-design/contract";
import type { Tone } from "../ui/Badge";
import type {
	AudioKind,
	GenerateMediaRequest,
	MediaFailureNextStep,
	MediaModel,
	MediaTaskStatus,
	OdCloudMediaModels,
	OdDeployProviderId,
	OdExportFormat,
	OdMediaModels,
	OdProjectFile,
	OdRunEvent,
	OdRunStatus,
	OpenDesignPreviewScope,
	ProjectMediaTask,
	ProjectMediaTaskFile,
} from "./types";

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

/** Badge tone for the daemon's project, deployment and media status words. */
export function statusTone(status: string): Tone {
	switch (status.toLowerCase()) {
		case "ready":
		case "live":
		case "succeeded":
		case "done":
		case "completed":
			return "ok";
		case "failed":
		case "error":
			return "bad";
		case "running":
		case "queued":
		case "building":
		case "pending":
		case "in_progress":
			return "accent";
		case "canceled":
		case "cancelled":
		case "paused":
		case "interrupted":
		case "awaiting_input":
		case "incomplete":
			return "warn";
		default:
			return "neutral";
	}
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
	return /\.(?:html?|svg|png|jpe?g|gif|webp|pdf|mp4|webm|docx|pptx|xlsx)$/i.test(file.name);
}

/** Documents for which the daemon returns a structured `DocumentPreview` JSON body. */
export function isDocumentPreviewFile(file: Pick<OdProjectFile, "mime" | "name">): boolean {
	return (
		/\.(?:docx|pptx|xlsx)$/i.test(file.name) ||
		/^(?:application\/vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|presentationml\.presentation|spreadsheetml\.sheet))$/.test(
			file.mime,
		)
	);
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

/** Minted preview scopes live 30 minutes; refresh this long before expiry. */
export const PREVIEW_SCOPE_REFRESH_WINDOW_MS = 5 * 60_000;

/** Whether a preview scope is missing, malformed, or close enough to expiry to mint a new one. */
export function shouldRefreshPreviewScope(
	scope: Pick<OpenDesignPreviewScope, "expiresAt"> | null | undefined,
	nowMs = Date.now(),
	windowMs = PREVIEW_SCOPE_REFRESH_WINDOW_MS,
): boolean {
	return !scope || !Number.isFinite(scope.expiresAt) || scope.expiresAt - nowMs <= windowMs;
}

/**
 * Re-anchor a freshly minted preview scope's expiry on this browser's clock. The server stamps
 * `expiresAt` with its own clock, which need not agree with ours; a mint always produces a fresh
 * scope, so a lifetime inside the refresh window can only mean the server clock lags, and a lifetime
 * beyond the known TTL can only mean it leads. Trust the known TTL in the first case, cap at the TTL
 * in the second, and otherwise keep the shorter (safe) observation.
 */
export function localizePreviewScope<T extends Pick<OpenDesignPreviewScope, "expiresAt">>(
	scope: T,
	nowMs = Date.now(),
): T {
	const observed = scope.expiresAt - nowMs;
	const lifetime =
		!Number.isFinite(observed) || observed <= PREVIEW_SCOPE_REFRESH_WINDOW_MS
			? PREVIEW_SCOPE_TTL_MS
			: Math.min(observed, PREVIEW_SCOPE_TTL_MS);
	return { ...scope, expiresAt: nowMs + lifetime };
}

/** Why one export format can or cannot run for the selected project file. */
export function exportFormatAvailability(
	format: OdExportFormat,
	file: Pick<OdProjectFile, "name" | "mime"> | null,
): { enabled: boolean; reason: string } {
	if (format === "zip") return { enabled: true, reason: "Export the whole project as ZIP" };
	if (format === "mp4" && file === null) return { enabled: true, reason: "Export the project's rendered .mp4" };
	if (!file) return { enabled: false, reason: "Pick a file to export" };
	if (format === "mp4") {
		// MP4 delivers an already-rendered video: with a non-`.mp4` selection the
		// daemon finds it in the export manifest, so the format stays available.
		return /\.mp4$/i.test(file.name) || file.mime === "video/mp4"
			? { enabled: true, reason: `Export ${file.name} as MP4` }
			: { enabled: true, reason: "Export the project's rendered .mp4" };
	}
	const label = format.toUpperCase();
	if (/\.(?:mp4|webm|mov)$/i.test(file.name) || file.mime.startsWith("video/"))
		return { enabled: false, reason: `Cannot export a video file as ${label}` };
	if (/\.(?:mp3|wav|ogg|m4a|flac)$/i.test(file.name) || file.mime.startsWith("audio/"))
		return { enabled: false, reason: `Cannot export an audio file as ${label}` };
	if (/\.pdf$/i.test(file.name) || file.mime === "application/pdf") {
		return format === "pdf"
			? { enabled: true, reason: "Export as PDF" }
			: { enabled: false, reason: `Cannot export a PDF file as ${label}` };
	}
	if (/\.(?:png|jpe?g|gif|webp|svg)$/i.test(file.name) || file.mime.startsWith("image/")) {
		return format === "image"
			? { enabled: true, reason: "Export as Image" }
			: { enabled: false, reason: `Cannot export an image file as ${label}` };
	}
	return { enabled: true, reason: format === "image" ? "Export as Image" : `Export as ${label}` };
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The proxy's project-relative path rule, which every `image` / `images` /
 * `output` value has to satisfy before the daemon ever sees it: relative, no
 * backslashes or control characters, no empty, `.` or `..` segments, no URI
 * scheme or drive letter — and nothing a percent-encoded segment hides, so an
 * encoded separator or traversal cannot slip past the literal checks.
 */
function isProjectRelativePath(value: string): boolean {
	if (value.length === 0 || value.length > 1024) return false;
	if (value.startsWith("/") || value.includes("\\") || CONTROL_CHARS.test(value)) return false;
	if (/^(?:~|[a-z][\w+.-]*(?::|%3a))/i.test(value)) return false;
	for (const segment of value.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") return false;
		if (!segment.includes("%")) continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			// Not decodable percent-encoding — there is nothing hidden to inspect.
			continue;
		}
		if (decoded.includes("\\") || CONTROL_CHARS.test(decoded)) return false;
		if (decoded.split("/").some(part => part.length === 0 || part === "." || part === "..")) return false;
	}
	return true;
}

/**
 * Reference images are project-relative file names, never URLs or host paths:
 * split a newline/comma list, cap it at 16, and reject anything the daemon
 * would refuse. `image` is the primary reference, `images` the extras.
 */
export function parseMediaReferencePaths(raw: string): { image?: string; images?: string[]; error?: string } {
	const entries = raw
		.split(/[\n,]/)
		.map(entry => entry.trim())
		.filter(entry => entry.length > 0);
	if (entries.length === 0) return {};
	if (entries.length > 16) return { error: "Reference images: at most 16 files" };
	for (const entry of entries) {
		if (!isProjectRelativePath(entry)) return { error: `Reference image must be a project-relative path: ${entry}` };
		if (!/\.(?:png|jpe?g|gif|webp)$/i.test(entry))
			return { error: `Reference images must be PNG, JPEG, WebP or GIF files: ${entry}` };
	}
	return entries.length === 1 ? { image: entries[0] } : { image: entries[0], images: entries.slice(1) };
}

/** One catalogue row the generation form can pick, tagged with the catalogue it came from. */
export interface MediaModelChoice {
	id: string;
	label: string;
	provider: string;
	/** `cloud` is this workspace's Vela catalogue; `static` is the daemon's fixed catalogue. */
	source: "cloud" | "static";
	default?: boolean;
}

/**
 * Models the form may pick for one surface. Workspace Cloud entries come only
 * from the cloud response; static entries are listed apart and never imply
 * workspace availability. An id present in both keeps its cloud row.
 */
export function mediaModelChoices(
	catalog: OdMediaModels | null | undefined,
	cloud: OdCloudMediaModels | null | undefined,
	surface: GenerateMediaRequest["surface"],
	audioKind: AudioKind = "music",
): MediaModelChoice[] {
	const choices: MediaModelChoice[] = [];
	const seen = new Set<string>();
	const add = (models: readonly MediaModel[] | undefined, source: MediaModelChoice["source"]) => {
		for (const model of models ?? []) {
			if (seen.has(model.id)) continue;
			seen.add(model.id);
			choices.push({
				id: model.id,
				label: model.label || model.id,
				provider: model.provider,
				source,
				default: model.default,
			});
		}
	};
	if (surface === "image") {
		add(cloud?.image, "cloud");
		add(catalog?.image, "static");
	} else if (surface === "video") {
		add(cloud?.video, "cloud");
		add(catalog?.video, "static");
	} else {
		add(catalog?.audio?.[audioKind], "static");
	}
	return choices;
}

/** Inputs of one generation form submission; numbers stay strings until validated. */
export interface MediaGenerationDraft {
	surface: GenerateMediaRequest["surface"];
	model: string;
	prompt?: string;
	output?: string;
	aspect?: string;
	quality?: string;
	resolution?: string;
	duration?: string;
	voice?: string;
	language?: string;
	audioKind?: AudioKind;
	loop?: boolean;
	promptInfluence?: string;
	references?: string;
}

function optionalText(value: string | undefined): string | undefined {
	const text = value?.trim();
	return text ? text : undefined;
}

function optionalNumber(value: string | undefined, label: string, integer = false): { value?: number; error?: string } {
	const text = value?.trim();
	if (!text) return {};
	const parsed = Number(text);
	if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed))) {
		return { error: `${label} must be ${integer ? "a non-negative integer" : "a finite non-negative number"}.` };
	}
	return { value: parsed };
}

/**
 * The body for one confirmed submission, or why it cannot be sent. The
 * confirmation is never defaulted: a caller must pass `true` explicitly.
 */
export function buildMediaGenerationBody(
	draft: MediaGenerationDraft,
	confirmed: boolean,
): { body?: GenerateMediaRequest; error?: string } {
	if (!confirmed) return { error: "Confirm that this submission uses a media provider and may incur charges." };
	const model = draft.model.trim();
	if (!model) return { error: "Choose a model." };
	const references = parseMediaReferencePaths(draft.references ?? "");
	if (references.error) return { error: references.error };
	const body: GenerateMediaRequest = { confirm: true, surface: draft.surface, model };
	const prompt = optionalText(draft.prompt);
	if (prompt !== undefined) body.prompt = prompt;
	const output = optionalText(draft.output);
	if (output !== undefined) {
		if (!isProjectRelativePath(output)) return { error: `Output path must be a project-relative path: ${output}` };
		body.output = output;
	}
	if (draft.surface !== "audio") {
		const aspect = optionalText(draft.aspect);
		if (aspect !== undefined) body.aspect = aspect;
		const quality = optionalText(draft.quality);
		if (quality !== undefined) body.quality = quality;
		const resolution = optionalText(draft.resolution);
		if (resolution !== undefined) body.resolution = resolution;
		// The daemon reads a video's length from `length` and ignores `duration`
		// outside audio, so a video duration sent as `duration` would be dropped
		// silently and the provider default billed instead.
		const duration = optionalNumber(draft.duration, "Duration", true);
		if (duration.error) return { error: duration.error };
		if (duration.value !== undefined) {
			if (draft.surface === "video") body.length = duration.value;
			else body.duration = duration.value;
		}
	} else {
		body.audioKind = draft.audioKind ?? "music";
		const duration = optionalNumber(draft.duration, "Duration", true);
		if (duration.error) return { error: duration.error };
		if (duration.value !== undefined) body.duration = duration.value;
		const voice = optionalText(draft.voice);
		if (voice !== undefined) body.voice = voice;
		const language = optionalText(draft.language);
		if (language !== undefined) body.language = language;
		if (draft.loop === true) body.loop = true;
		const influence = optionalNumber(draft.promptInfluence, "Prompt influence");
		if (influence.error) return { error: influence.error };
		if (influence.value !== undefined) body.promptInfluence = influence.value;
	}
	if (references.image !== undefined) body.image = references.image;
	if (references.images !== undefined) body.images = references.images;
	return { body };
}

/** Whether a finished output is a placeholder, never a deliverable. */
export function isPlaceholderMediaFile(
	file: Pick<ProjectMediaTaskFile, "intentionalStub" | "usedStubFallback"> | null | undefined,
): boolean {
	return file?.intentionalStub === true || file?.usedStubFallback === true;
}

/** Human guidance for the daemon's failure `nextStep`; never an automatic retry. */
export const MEDIA_NEXT_STEP_LABELS: Record<MediaFailureNextStep, string> = {
	"revise-request": "Revise request",
	"switch-model": "Switch model",
	"open-settings": "Open settings",
	"sign-in": "Sign in",
	"add-credit": "Add credit",
	"confirm-paid-resubmission": "Confirm resubmission",
	"retry-later": "Retry later",
	"update-app": "Update Open Design",
	unsupported: "Unsupported",
	"contact-support": "Contact support",
};

export const MEDIA_NEXT_STEP_HINTS: Record<MediaFailureNextStep, string> = {
	"revise-request": "Revise the prompt or references, then submit a new generation.",
	"switch-model": "Choose another model, then submit a new generation.",
	"open-settings": "Open the media provider settings, then submit a new generation.",
	"sign-in": "Sign in to the media provider, then submit a new generation.",
	"add-credit": "Add credit to the provider account, then submit a new generation.",
	"confirm-paid-resubmission": "Confirm the paid resubmission in Open Design; this dashboard never retries.",
	"retry-later": "The provider is busy; submit a new generation later.",
	"update-app": "Update Open Design until it supports this request, then try again.",
	unsupported: "The provider does not support this model or request.",
	"contact-support": "Contact the media provider's support.",
};

/** One daemon media task mapped for a table row. */
export interface MediaTaskRow {
	/** React row key: always the daemon's `taskId`. */
	key: string;
	taskId: string;
	surface: string | null;
	model: string | null;
	status: MediaTaskStatus;
	progressCount: number;
	fileName: string | null;
	fileSize: number | null;
	fileMime: string | null;
	/** `intentionalStub`/`usedStubFallback`: the file is a placeholder, not a deliverable. */
	placeholder: boolean;
	errorMessage: string | null;
	nextStep: MediaFailureNextStep | null;
	/** Daemon billing reason (`insufficient_balance`, …) when the provider refused the task for billing. */
	billingReason: string | null;
	/** Proxy-carried recharge link; render it through `MediaBilling`, which re-checks it before linking. */
	rechargeUrl: string | null;
}

export function mediaTaskRows(tasks: readonly ProjectMediaTask[]): MediaTaskRow[] {
	return tasks.map(task => ({
		key: task.taskId,
		taskId: task.taskId,
		surface: task.surface ?? null,
		model: task.model ?? null,
		status: task.status,
		progressCount: task.progressCount,
		fileName: task.file?.name ?? null,
		fileSize: task.file?.size ?? null,
		fileMime: task.file?.mime ?? null,
		placeholder: isPlaceholderMediaFile(task.file),
		errorMessage: task.error?.message ?? null,
		nextStep: task.error?.nextStep ?? null,
		billingReason: task.error?.billingReason || null,
		rechargeUrl: task.error?.rechargeUrl || null,
	}));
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

/** Rendered log lines kept; the cap counts what a reader sees, not raw deltas. */
export const MAX_RUN_LOG_LINES = 2_000;
const MAX_RUN_LOG_SEGMENT_CHARS = 16_384;

/** One rendered log entry: a merged paragraph or a single event line. */
export interface RunLogEntry {
	/** Sequence number of the event that opened the line; stable as the log grows. */
	key: number;
	line: RunEventLine;
}

/**
 * Append one event line to the rendered log. Consecutive text (or thinking)
 * deltas extend the paragraph above them, so a long answer stays one line and
 * the cap drops whole lines from the front — it never starts mid-sentence.
 */
export function appendRunLog(log: readonly RunLogEntry[], line: RunEventLine, key: number): RunLogEntry[] {
	const last = log.at(-1);
	if (
		last &&
		(line.kind === "text" || line.kind === "thinking") &&
		last.line.kind === line.kind &&
		last.line.text.length + line.text.length <= MAX_RUN_LOG_SEGMENT_CHARS
	) {
		const merged = { kind: line.kind, text: last.line.text + line.text };
		return [...log.slice(0, -1), { key: last.key, line: merged }];
	}
	const next = [...log, { key, line }];
	return next.length <= MAX_RUN_LOG_LINES ? next : next.slice(next.length - MAX_RUN_LOG_LINES);
}

/** Deploy providers the pinned daemon accepts, and whether each deploys a production target. */
export const DEPLOY_PROVIDERS: readonly { id: OdDeployProviderId; label: string; production: boolean }[] = [
	{ id: "vercel-self", label: "Vercel", production: false },
	{ id: "cloudflare-pages", label: "Cloudflare Pages", production: true },
];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Human schedule text for the daemon's `RoutineSchedule`. Unknown kinds keep
 * their JSON so a newer daemon's schedule stays readable.
 */
export function formatRoutineSchedule(schedule: unknown): string {
	if (schedule === null || schedule === undefined) return "—";
	if (typeof schedule === "string") return schedule;
	if (typeof schedule !== "object") return String(schedule);
	const record = schedule as Record<string, unknown>;
	const time = typeof record.time === "string" ? record.time : null;
	const zone = typeof record.timezone === "string" && record.timezone.length > 0 ? ` ${record.timezone}` : "";
	switch (record.kind) {
		case "hourly": {
			if (typeof record.minute !== "number") return "hourly";
			return `hourly at :${String(record.minute).padStart(2, "0")}`;
		}
		case "daily":
			return time === null ? "daily" : `daily at ${time}${zone}`;
		case "weekdays":
			return time === null ? "weekdays" : `weekdays at ${time}${zone}`;
		case "weekly": {
			const weekday = typeof record.weekday === "number" ? WEEKDAYS[record.weekday] : undefined;
			if (time === null) return "weekly";
			return weekday === undefined ? `weekly at ${time}${zone}` : `weekly on ${weekday} at ${time}${zone}`;
		}
		default:
			return JSON.stringify(schedule);
	}
}
