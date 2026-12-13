/**
 * Typed calls to the stats server's Open Design proxy (`/api/open-design`).
 * The browser never talks to the OD daemon itself: the daemon refuses foreign
 * origins, and the proxy holds the daemon URL and token server-side.
 */

import { readOpenDesignEvents } from "@oh-my-pi/open-design/browser";
import type { OpenDesignAction } from "@oh-my-pi/open-design/contract";
import type {
	CritiqueResponse,
	DeployPreflightResponse,
	DocumentPreview,
	ExtractBrandResponse,
	ProjectExportManifestResponse,
} from "@oh-my-pi/open-design/contract";
import { exportByteLimit } from "@oh-my-pi/open-design/export-policy";
import { readBoundedBody, sinkBoundedBody } from "@oh-my-pi/open-design/stream";
import { odClient, type OdRequestOptions } from "./client";
import { localizePreviewScope } from "./model";
import type {
	GenerateMediaRequest,
	GenerateMediaResponse,
	OdAgent,
	OdBrandDetail,
	OdBrandSummary,
	OdCloudMediaModels,
	OdConformance,
	OdConversation,
	OdDeployProviderId,
	OdDeployment,
	OdDesignSystem,
	OdDesignSystemImport,
	OdExportFormat,
	OdLiveArtifact,
	OdMediaModels,
	OdMediaTask,
	OdPlugin,
	OdPluginApplyResult,
	OdProject,
	OdProjectFile,
	OdPromptTemplate,
	OdPromptTemplateDetail,
	OdPromptTemplateSurface,
	OdRoutine,
	OdRun,
	OdRunEvent,
	OdRunList,
	OdSkill,
	OdStartRunRequest,
	OdStartRunResponse,
	OdStatus,
	OdTemplate,
	OpenDesignPreviewScope,
	WaitMediaTaskRequest,
	WaitMediaTaskResponse,
} from "./types";

function call<T>(action: OpenDesignAction, options?: OdRequestOptions): Promise<T> {
	return odClient.request(action, options) as Promise<T>;
}

/** Daemon list envelopes (`{ projects: [...] }`); tolerates a bare array too. */
export function unwrapList<T>(body: unknown, key: string): T[] {
	if (Array.isArray(body)) return body as T[];
	if (body && typeof body === "object" && key in body) {
		const value = (body as Record<string, unknown>)[key];
		if (Array.isArray(value)) return value as T[];
		throw new Error(`Open Design returned an invalid ${key} list`);
	}
	throw new Error(`Open Design response did not contain ${key}`);
}

/** Daemon item envelopes (`{ project: {...} }`); tolerates the bare item too. */
export function unwrapItem<T>(body: unknown, key: string): T {
	if (body && typeof body === "object" && key in body) {
		const value = (body as Record<string, unknown>)[key];
		if (value && typeof value === "object" && !Array.isArray(value)) return value as T;
		throw new Error(`Open Design returned an invalid ${key} item`);
	}
	if (body && typeof body === "object" && !Array.isArray(body)) return body as T;
	throw new Error(`Open Design response did not contain ${key}`);
}

async function list<T>(action: OpenDesignAction, key: string, options?: OdRequestOptions): Promise<T[]> {
	return unwrapList<T>(await call<unknown>(action, options), key);
}

async function item<T>(action: OpenDesignAction, key: string, options?: OdRequestOptions): Promise<T> {
	return unwrapItem<T>(await call<unknown>(action, options), key);
}

/** Proxy URL for an action, for `<iframe src>` and links. */
export function odUrl(
	action: OpenDesignAction,
	options?: Pick<OdRequestOptions, "id" | "name" | "query" | "surface">,
): string {
	return odClient.url(action, options);
}

// ── status & agents ──────────────────────────────────────────────────────────
export const getOdStatus = (signal?: AbortSignal) => call<OdStatus>("status", { signal });
export const getOdAgents = (signal?: AbortSignal) => list<OdAgent>("agents", "agents", { signal });

// ── projects ────────────────────────────────────────────────────────────────
export const getOdProjects = (signal?: AbortSignal) => list<OdProject>("projects", "projects", { signal });
export const getOdProject = (id: string, signal?: AbortSignal) => item<OdProject>("project", "project", { id, signal });
export const createOdProject = (body: {
	name: string;
	skillId?: string;
	designSystemId?: string;
	/** Pin an installed plugin; the daemon persists an applied-plugin snapshot for the new project. */
	pluginId?: string;
	/** Initial prompt consumed by the project's first run. */
	pendingPrompt?: string;
	/** Daemon-owned project metadata; `kind: "template"` + `templateId` seeds a saved template's files. */
	metadata?: Record<string, unknown>;
}) => item<OdProject>("createProject", "project", { body });
export const deleteOdProject = (id: string) => call<unknown>("deleteProject", { id });
export const duplicateOdProject = (id: string, name?: string) =>
	item<OdProject>("duplicateProject", "project", { id, body: name ? { name } : {} });
export const getOdProjectFiles = (id: string, signal?: AbortSignal) =>
	list<OdProjectFile>("files", "files", { id, signal });
export const getOdConversations = (id: string, signal?: AbortSignal) =>
	list<OdConversation>("conversations", "conversations", { id, signal });
/** Sandboxed-iframe source for one non-document project file (image, audio or video). */
export const odFilePreviewUrl = (id: string, name: string) => odUrl("filePreview", { id, name });

export type OdFilePreview = { kind: "document"; preview: DocumentPreview } | { kind: "raw"; url: string };

/** Structured document previews are page-size text; anything larger is a broken daemon answer. */
const PREVIEW_JSON_LIMIT = 32 * 1024 * 1024;

/** Read a structured document preview; newer proxies may stream PDF bytes instead. */
export async function getOdFilePreview(id: string, name: string, signal?: AbortSignal): Promise<OdFilePreview> {
	const response = await odClient.request("filePreview", { id, name, signal });
	if (!response.headers.get("content-type")?.includes("json")) {
		// The iframe loads the URL itself; this response body has no reader.
		await response.body?.cancel().catch(() => {});
		return { kind: "raw", url: odFilePreviewUrl(id, name) };
	}
	if (!response.body) throw new Error("Invalid document preview");
	const bytes = await readBoundedBody(response.body, PREVIEW_JSON_LIMIT, signal);
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new Error("Invalid document preview");
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid document preview");
	const candidate = body as Partial<DocumentPreview>;
	if (
		(candidate.kind !== "pdf" &&
			candidate.kind !== "document" &&
			candidate.kind !== "presentation" &&
			candidate.kind !== "spreadsheet") ||
		typeof candidate.title !== "string" ||
		!Array.isArray(candidate.sections)
	)
		throw new Error("Invalid document preview");
	return { kind: "document", preview: candidate as DocumentPreview };
}
/**
 * Mint a project-bound preview scope (30 min). Unlike `filePreview`, the scope
 * also serves the entry page's sibling assets (stylesheets, scripts, images),
 * so multi-file HTML renders faithfully; the returned `url` feeds an iframe.
 */
export async function createOdPreviewScope(
	projectId: string,
	entry: string,
	signal?: AbortSignal,
): Promise<OpenDesignPreviewScope> {
	// The server stamps `expiresAt` with its own clock; every caller compares it with this browser's.
	return localizePreviewScope(await odClient.createPreviewScope(projectId, entry, signal));
}
export const getOdMediaTasks = (id: string, signal?: AbortSignal) =>
	list<OdMediaTask>("mediaTasks", "tasks", { id, query: { includeDone: "1" }, signal });
export const critiqueOdProject = (id: string, body: { fileName?: string } = {}) =>
	call<CritiqueResponse>("critique", { id, body });
export const getOdConformance = (signal?: AbortSignal) => call<OdConformance>("conformance", { signal });

// ── export & deploy ─────────────────────────────────────────────────────────
export const getOdExportManifest = (id: string, signal?: AbortSignal) =>
	call<ProjectExportManifestResponse>("exportManifest", { id, signal });

/** The on-disk writable of the File System Access API, reduced to what an export needs. */
interface OdWritableFile {
	write(chunk: Uint8Array): Promise<void>;
	close(): Promise<void>;
	abort(): Promise<void>;
}

interface OdFileHandle {
	createWritable(): Promise<OdWritableFile>;
}

/** Chromium's save picker; absent from the DOM types and from browsers without the API. */
interface OdSavePickerHost {
	showSaveFilePicker?: (options: { suggestedName: string }) => Promise<OdFileHandle>;
}

/** A destination the export streams into; the picker's writable writes straight to disk. */
export interface OdSaveTarget extends OdWritableFile {}

/**
 * Ask for a save location before the download starts. This must be called
 * synchronously from the click that starts the export: a browser only grants
 * the picker to a live user activation, and awaiting the daemon first spends
 * it. Returns `null` when the browser has no File System Access API, so the
 * caller can fall back to a capped in-memory blob; a picker the reader cancels
 * rejects with an `AbortError`.
 */
export function openOdSaveTarget(suggestedName: string): Promise<OdSaveTarget> | null {
	const picker = (globalThis as OdSavePickerHost).showSaveFilePicker;
	if (typeof picker !== "function") return null;
	let pending: Promise<OdFileHandle>;
	try {
		pending = picker({ suggestedName });
	} catch {
		return null;
	}
	return pending.then(async handle => {
		const writable = await handle.createWritable();
		return {
			write: chunk => writable.write(chunk),
			close: () => writable.close(),
			abort: () => writable.abort(),
		};
	});
}

/** Suggested save name for one export; the daemon's disposition decides the final one. */
export function odExportSuggestedName(id: string, format: OdExportFormat, fileName?: string): string {
	const stem = format === "zip" || !fileName ? id : fileName.replace(/\.[^./\\]*$/, "");
	return `${stem}.${exportExtension(format)}`;
}

export interface OdExportOptions {
	/** Cancel the download; aborting also cancels the proxy's stream. */
	signal?: AbortSignal;
	/** From {@link openOdSaveTarget}; streams straight to disk instead of buffering the file. */
	target?: Promise<OdSaveTarget> | null;
}

/**
 * Run an export and hand the file to the browser as a download. The proxy
 * streams the daemon's body through with its content type and disposition, so
 * the bytes are counted as they pass: over the format's limit the read stops
 * and is refused instead of filling memory. With a save target the file goes
 * straight to disk; without one the chunks are buffered up to the same limit
 * and handed to the browser as a blob URL.
 * `fileName` is optional: every format but MP4 renders the named file, and MP4
 * delivers an already-rendered video the daemon finds in the export manifest —
 * naming a non-`.mp4` file there only makes the daemon refuse.
 */
export async function downloadOdExport(
	id: string,
	format: OdExportFormat,
	fileName?: string,
	options: OdExportOptions = {},
): Promise<string> {
	const { signal, target } = options;
	const named = format === "mp4" && !/\.mp4$/i.test(fileName ?? "") ? undefined : fileName;
	const body = named === undefined ? { format } : { format, fileName: named };
	const res = await odClient.request("exportProject", { id, body, signal });
	if (!res.body) throw new Error("Open Design returned an empty export");
	const name = filenameFromDisposition(res.headers.get("Content-Disposition")) ?? `${id}.${exportExtension(format)}`;
	const limit = exportByteLimit(format);
	const writable = target ? await target : null;
	let saved = false;
	try {
		if (writable) {
			const written = await sinkBoundedBody(res.body, limit, chunk => writable.write(chunk), signal);
			if (written === 0) throw new Error("Open Design returned an empty export");
			await writable.close();
			saved = true;
			return name;
		}
		const bytes = await readBoundedBody(res.body, limit, signal);
		if (bytes.byteLength === 0) throw new Error("Open Design returned an empty export");
		// The reader only yields ArrayBuffer-backed chunks; lib.dom's BlobPart is narrower.
		const blob = new Blob([bytes as BlobPart], {
			type: res.headers.get("Content-Type") ?? "application/octet-stream",
		});
		const href = URL.createObjectURL(blob);
		let clicked = false;
		try {
			const a = document.createElement("a");
			a.href = href;
			a.download = name;
			a.rel = "noopener";
			document.body.append(a);
			a.click();
			a.remove();
			clicked = true;
		} finally {
			if (clicked) setTimeout(() => URL.revokeObjectURL(href), 30_000);
			else URL.revokeObjectURL(href);
		}
		return name;
	} catch (error) {
		if (writable && !saved) await writable.abort().catch(() => {});
		// A rejected save target (a cancelled picker) leaves the body unread.
		if (!saved) await res.body?.cancel().catch(() => {});
		throw error;
	}
}

export function exportExtension(format: OdExportFormat): string {
	return format === "image" ? "png" : format;
}

/**
 * `attachment; filename="x.pdf"` / `filename*=UTF-8'en'x.pdf` → `x.pdf`.
 *
 * The name comes from the daemon and becomes a file on this machine, so it is
 * reduced to one plain file name: path separators stripped, control characters
 * (Cc/Cf, including a right-to-left override) and line/paragraph separators
 * removed, at most 120 characters. A name that reduces to nothing, `.` or `..`
 * is unusable and answered with `null`; callers fall back to a generated name.
 */
export function filenameFromDisposition(header: string | null): string | null {
	if (!header) return null;
	let name: string | null = null;
	const star = /filename\*\s*=\s*([^;]+)/i.exec(header);
	if (star) {
		// RFC 5987 `charset'language'value`; a bare value is tolerated too.
		const raw = star[1].trim().replace(/^"|"$/g, "");
		const parts = raw.split("'");
		try {
			name = decodeURIComponent(parts.length >= 3 ? parts.slice(2).join("'") : raw);
		} catch {
			// Malformed percent-encoding: fall back to the plain parameter.
		}
	}
	if (name === null) {
		const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
		if (!plain) return null;
		name = (plain[2] ?? plain[1]).trim();
	}
	const lastSeparator = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
	const basename = (lastSeparator === -1 ? name : name.slice(lastSeparator + 1))
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
		.trim()
		.slice(0, 120);
	if (basename === "" || basename === "." || basename === "..") return null;
	return basename;
}

/**
 * The provider decides which deploy targets exist: the daemon rejects an
 * explicit `target=production` for Vercel (it only deploys previews) and
 * accepts it for Cloudflare Pages, so both calls carry the same provider the
 * UI chose.
 */
export const odDeployPreflight = (id: string, fileName: string, providerId?: OdDeployProviderId) =>
	call<DeployPreflightResponse>("deployPreflight", {
		id,
		body: providerId === undefined ? { fileName } : { fileName, providerId },
	});
export const odDeploy = (
	id: string,
	body: { fileName: string; target?: "preview" | "production"; providerId?: OdDeployProviderId },
) => call<OdDeployment>("deploy", { id, body });
export const getOdDeployments = (id: string, signal?: AbortSignal) =>
	list<OdDeployment>("deployments", "deployments", { id, signal });

// ── runs ────────────────────────────────────────────────────────────────────
export async function getOdRuns(signal?: AbortSignal): Promise<OdRunList> {
	const body = await call<unknown>("runs", { signal });
	const runs = unwrapList<OdRun>(body, "runs");
	const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	const strings = (key: "awaitingInputProjectIds" | "awaitingInputConversationIds") =>
		Array.isArray(record[key]) ? record[key].filter((v): v is string => typeof v === "string") : undefined;
	return {
		runs,
		awaitingInputProjectIds: strings("awaitingInputProjectIds"),
		awaitingInputConversationIds: strings("awaitingInputConversationIds"),
	};
}
export const getOdRun = (id: string, signal?: AbortSignal) => item<OdRun>("run", "run", { id, signal });
export const startOdRun = (body: OdStartRunRequest) => call<OdStartRunResponse>("startRun", { body });
export const cancelOdRun = (id: string) => call<unknown>("cancelRun", { id });
export const streamOdRunEvents = (id: string, signal?: AbortSignal): AsyncIterable<OdRunEvent> =>
	odClient.events(id, signal);

// ── design systems ──────────────────────────────────────────────────────────
export const getOdDesignSystems = (signal?: AbortSignal) =>
	list<OdDesignSystem>("designSystems", "designSystems", { signal });
export const getOdDesignSystem = (id: string, signal?: AbortSignal) =>
	item<OdDesignSystem>("designSystem", "designSystem", { id, signal });
export const odDesignSystemPreviewUrl = (id: string) => odUrl("designSystemPreview", { id });
export const odDesignSystemShowcaseUrl = (id: string) => odUrl("designSystemShowcase", { id });
export const importOdDesignSystem = (body: OdDesignSystemImport) => call<unknown>("importDesignSystem", { body });

// ── skills, plugins, templates ──────────────────────────────────────────────
export const getOdSkills = (signal?: AbortSignal) => list<OdSkill>("skills", "skills", { signal });
export const getOdSkill = (id: string, signal?: AbortSignal) =>
	item<OdSkill & { body?: string }>("skill", "skill", { id, signal });
export const odSkillExampleUrl = (id: string) => odUrl("skillExample", { id });

export const getOdPlugins = (signal?: AbortSignal) => list<OdPlugin>("plugins", "plugins", { signal });
export const getOdPlugin = (id: string, signal?: AbortSignal) => item<OdPlugin>("plugin", "plugin", { id, signal });
/**
 * Install a plugin. The daemon answers with an event stream (`progress` …,
 * then `success` or `error`); `onProgress` receives each progress message.
 */
export async function installOdPlugin(
	source: string,
	onProgress?: (message: string) => void,
	signal?: AbortSignal,
): Promise<OdPlugin> {
	const res = await odClient.request("installPlugin", { body: { source }, signal });
	for await (const ev of readOpenDesignEvents(res)) {
		let data: unknown = ev.data;
		try {
			data = JSON.parse(ev.data);
		} catch {
			// Plain-text frame.
		}
		const record = data && typeof data === "object" && !Array.isArray(data) ? data : null;
		const kind = record && "kind" in record && typeof record.kind === "string" ? record.kind : ev.event;
		const message = record && "message" in record && typeof record.message === "string" ? record.message : null;
		if (kind === "error") throw new Error(message ?? "Plugin install failed");
		if (kind === "success") {
			const plugin = record && "plugin" in record ? record.plugin : null;
			if (plugin && typeof plugin === "object" && "id" in plugin && typeof plugin.id === "string") {
				return plugin as OdPlugin;
			}
			throw new Error("Plugin install success event carried no plugin");
		}
		if (message) onProgress?.(message);
	}
	throw new Error("Plugin install stream ended before completion");
}
/**
 * Render a plugin's brief and project patch. Applying persists nothing: the
 * daemon writes the applied-plugin snapshot when a project pins `pluginId` or a
 * run resolves it (see {@link createOdProject} and {@link startOdRun}).
 */
export const applyOdPlugin = (id: string) => call<OdPluginApplyResult>("applyPlugin", { id, body: {} });
export const uninstallOdPlugin = (id: string) => call<unknown>("uninstallPlugin", { id });

export const getOdTemplates = (signal?: AbortSignal) => list<OdTemplate>("templates", "templates", { signal });
export const getOdDesignTemplates = (signal?: AbortSignal) =>
	list<OdSkill>("designTemplates", "designTemplates", { signal });
export const getOdPromptTemplates = (signal?: AbortSignal) =>
	list<OdPromptTemplate>("promptTemplates", "promptTemplates", { signal });
/** One prompt template's body; list responses strip `prompt`, so the drawer must fetch it. */
export const getOdPromptTemplate = (
	surface: OdPromptTemplateSurface,
	id: string,
	signal?: AbortSignal,
): Promise<OdPromptTemplateDetail> =>
	item<OdPromptTemplateDetail>("promptTemplate", "promptTemplate", { id, surface, signal });

// ── brands, live artifacts, media, routines ─────────────────────────────────
export const getOdBrands = (signal?: AbortSignal) => list<OdBrandSummary>("brands", "brands", { signal });
/** The daemon answers `{ meta, brand, guide }`; status and the guide live outside `brand`. */
export const getOdBrand = (id: string, signal?: AbortSignal) => call<OdBrandDetail>("brand", { id, signal });
export const extractOdBrand = (body: { url: string; name: string }) =>
	call<ExtractBrandResponse>("extractBrand", { body });

/** Live artifacts are scoped to a project on the daemon. */
export const getOdLiveArtifacts = (projectId: string, signal?: AbortSignal) =>
	list<OdLiveArtifact>("liveArtifacts", "artifacts", { query: { projectId }, signal });
export const odLiveArtifactPreviewUrl = (id: string, projectId: string) =>
	odUrl("liveArtifactPreview", { id, query: { projectId } });
export const refreshOdLiveArtifact = (id: string, projectId: string) =>
	call<unknown>("refreshLiveArtifact", { id, query: { projectId } });

export const getOdMediaModels = (signal?: AbortSignal) => call<OdMediaModels>("mediaModels", { signal });
/** Per-workspace Vela catalogue (`?cloud=true`), bound to one project's workspace. */
export const getOdCloudMediaModels = (projectId: string, signal?: AbortSignal) =>
	call<OdCloudMediaModels>("mediaModels", { query: { cloud: "true", projectId }, signal });
/** Submit a confirmed media generation; the receipt's `taskId` feeds {@link waitOdMediaTask}. */
export const generateOdMedia = (projectId: string, body: GenerateMediaRequest) =>
	call<GenerateMediaResponse>("generateMedia", { id: projectId, body });
/** Long-poll one media task for delta progress since `body.since`. */
export const waitOdMediaTask = (taskId: string, body: WaitMediaTaskRequest = {}, signal?: AbortSignal) =>
	call<WaitMediaTaskResponse>("waitMediaTask", { id: taskId, body, signal });

export const getOdRoutines = (signal?: AbortSignal) => list<OdRoutine>("routines", "routines", { signal });
export const runOdRoutine = (id: string) => call<unknown>("runRoutine", { id });

// ── import ──────────────────────────────────────────────────────────────────
/** Upload a Claude Design export (`.zip`) as a new project. */
export const importOdClaudeDesign = (file: File) =>
	odClient.request("importClaudeDesign", {
		body: file.type === "application/zip" ? file : new Blob([file], { type: "application/zip" }),
	});
/** Open an existing folder on the daemon's machine as a project (daemon field `baseDir`). */
export const importOdFolder = (baseDir: string, name?: string) =>
	call<unknown>("importFolder", { body: name ? { baseDir, name } : { baseDir } });
