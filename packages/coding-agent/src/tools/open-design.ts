import * as fs from "node:fs/promises";
import type { Stats } from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import {
	OPEN_DESIGN_ROUTES,
	OUTCOME_UNKNOWN_HINT,
	OpenDesignClient,
	PAYMENT_REQUIRED_HINT,
	OpenDesignError,
	type OpenDesignAction,
	type OpenDesignErrorCode,
	type OpenDesignExportDetails,
	type OpenDesignRequest,
	type OpenDesignToolDetails,
	type Run,
	exportByteLimit,
	readPluginInstall,
	requiresProjectId,
} from "@oh-my-pi/open-design";
import { redactPaths } from "@oh-my-pi/open-design/validation";
import {
	errorMessage,
	formatBytes,
	isEexist,
	isEnoent,
	isRecord,
	prompt,
	sanitizeText,
	truncate,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import openDesignDescription from "../prompts/tools/open-design.md" with { type: "text" };
import { shortenPath } from "../utils/render-utils";
import type { ToolSession } from ".";
import { truncateForPrompt } from "./approval";
import { approvalTargetKey } from "./approval-targets";
import { openDesignDetails, promptTemplateText, redactSecretValues } from "./open-design-details";
import { resolveToCwd } from "./path-utils";
import { resolveOpenDesignConnection } from "./open-design-config";
import { cfgOpenDesignEnabled } from "./settings";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const MIN_WAIT_TIMEOUT_MS = 1_000;
const MAX_WAIT_TIMEOUT_MS = 600_000;
const WAIT_POLL_MS = 250;
const MAX_WAIT_POLL_MS = 2_000;
const MAX_RESULT_TEXT_CHARS = 4_000;
const MAX_ERROR_MESSAGE_CHARS = 600;
/** Matches the proxy router's Claude Design ZIP limit. */
const MAX_ZIP_BYTES = 100 * 1024 * 1024;

const EXPORT_FORMATS = ["html", "pdf", "pptx", "mp4", "zip", "image"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const EXPORT_FORMAT_NAMES: Record<string, true> = {};
for (const format of EXPORT_FORMATS) EXPORT_FORMAT_NAMES[format] = true;

/**
 * Actions that publish, start or execute work, install executable content, fetch arbitrary URLs, or read a
 * host directory into the daemon. They are `exec` rather than `write`: each can cause work outside the
 * project's own files that a write approval does not describe.
 */
const EXEC_ACTION_REASONS: Partial<Record<OpenDesignAction, string>> = {
	startRun: "starts an Open Design agent run",
	generateMedia: "submits media to the configured provider and may incur charges",
	installPlugin: "installs executable plugin content",
	applyPlugin: "applies executable plugin content to a project",
	runRoutine: "runs a saved automation routine",
	deploy: "publishes the project to an external provider",
	critique: "starts an Open Design critique run",
	refreshLiveArtifact: "re-runs a live artifact's data sources",
	extractBrand: "makes the daemon fetch an arbitrary URL",
	importFolder: "reads a host directory into the daemon",
	importDesignSystem: "imports external content or reads a host directory into the daemon",
	importClaudeDesign: "reads a host ZIP file into the daemon",
};

const TERMINAL_RUN_STATUSES: Record<string, true> = {
	succeeded: true,
	failed: true,
	canceled: true,
};

const TOOL_ROUTE_ACTIONS = (Object.keys(OPEN_DESIGN_ROUTES) as OpenDesignAction[]).filter(
	action => action !== "runEvents" && action !== "generateMedia" && action !== "waitMediaTask",
);

const actionSchema = type
	.enumerated(...TOOL_ROUTE_ACTIONS, "waitRun", "generate_media", "wait_media_task")
	.describe("operation to perform; waitRun polls a run instead of opening its event stream");

export const openDesignSchema = type({
	action: actionSchema,
	"id?": type("string").describe(
		"project, media task, run, design-system, skill, plugin, brand, live artifact, or routine id",
	),
	"name?": type("string").describe("project file name, used by filePreview"),
	"query?": type("Record<string, string>").describe("query-string parameters; live artifacts require { projectId }"),
	"surface?": type
		.enumerated("image", "video")
		.describe("prompt-template surface; required by promptTemplate (image or video)"),
	"body?": type("Record<string, unknown>").describe(
		"JSON body; generate_media requires surface, model and confirm: true after explicit approval of possible charges; wait_media_task takes since and timeoutMs",
	),
	"input?": type("string").describe("local path to the Claude Design ZIP for importClaudeDesign"),
	"output?": type("string").describe(
		"local destination file for exportProject (100 MiB limit, 1 GiB for mp4/zip); an existing file is never overwritten",
	),
	"timeoutMs?": type("number").describe(
		"waitRun deadline in milliseconds (default 120000, clamped to 1..600000); other actions use the client timeout",
	),
});

export type OpenDesignParams = typeof openDesignSchema.infer;
function routeAction(action: Exclude<OpenDesignParams["action"], "waitRun">): OpenDesignAction {
	if (action === "generate_media") return "generateMedia";
	if (action === "wait_media_task") return "waitMediaTask";
	return action;
}

function paramsOf(args: unknown): Partial<OpenDesignParams> {
	return typeof args === "object" && args !== null ? (args as Partial<OpenDesignParams>) : {};
}

function requireId(params: OpenDesignParams): string {
	const id = params.id?.trim();
	if (!id) throw new ToolError(`action ${params.action} requires id`);
	return id;
}

function requireString(value: string | undefined, field: string, action: string): string {
	const trimmed = value?.trim();
	if (!trimmed) throw new ToolError(`action ${action} requires ${field}`);
	return trimmed;
}

function exportFormatOf(body: Record<string, unknown> | undefined): ExportFormat {
	const format = body?.format;
	if (typeof format !== "string" || EXPORT_FORMAT_NAMES[format] !== true) {
		throw new ToolError(`exportProject requires body.format to be one of: ${EXPORT_FORMATS.join(", ")}`);
	}
	return format as ExportFormat;
}

function clampWaitTimeout(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_WAIT_TIMEOUT_MS;
	return Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(MIN_WAIT_TIMEOUT_MS, Math.round(value)));
}

function formatTimeout(timeoutMs: number): string {
	return timeoutMs < 1_000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1_000)}s`;
}

/** The `waitRun` deadline answer: the last status seen plus how to continue. */
function stillRunning(id: string, status: string, timeoutMs: number): OpenDesignError {
	return new OpenDesignError(
		"TIMEOUT",
		`run ${id} is still ${status} after ${formatTimeout(timeoutMs)}; call waitRun again with a larger timeoutMs`,
		0,
	);
}

function validateParams(params: OpenDesignParams): void {
	if (params.action === "waitRun") {
		requireId(params);
		return;
	}
	const action = routeAction(params.action);
	const route = OPEN_DESIGN_ROUTES[action];
	if (!route) throw new ToolError(`unknown open_design action: ${String(action)}`);
	if (route.path.includes(":id")) requireId(params);
	if (route.path.includes(":name")) {
		requireString(params.name, "name", action);
	}
	if (route.path.includes(":surface")) {
		requireString(params.surface, "surface", action);
	}
	if (requiresProjectId(action) && !params.query?.projectId) {
		throw new ToolError(`action ${action} requires query.projectId`);
	}
	if (action === "exportProject") {
		requireString(params.output, "output", action);
		exportFormatOf(params.body);
	}
	if (action === "importClaudeDesign") {
		requireString(params.input, "input", action);
		if (params.body !== undefined) {
			throw new ToolError("importClaudeDesign takes the ZIP via input; do not pass body");
		}
	}
	if (action === "createProject") requireBodyString(params.body, "name", action);
	if (action === "startRun") requireBodyString(params.body, "projectId", action);
	if (action === "deploy" || action === "deployPreflight") requireBodyString(params.body, "fileName", action);
	if (action === "extractBrand") requireBodyString(params.body, "name", action);
	if (action === "installPlugin") requireBodyString(params.body, "source", action);
}

function requireBodyString(body: Record<string, unknown> | undefined, field: string, action: string): void {
	if (typeof body?.[field] !== "string" || !body[field].trim()) {
		throw new ToolError(`${action} requires body.${field}`);
	}
}

function requestOptions(params: OpenDesignParams, signal: AbortSignal | undefined): OpenDesignRequest {
	const options: OpenDesignRequest = {};
	if (params.id !== undefined) options.id = params.id.trim();
	if (params.name !== undefined) options.name = params.name;
	if (params.surface !== undefined) options.surface = params.surface;
	if (params.query !== undefined) options.query = params.query;
	if (params.body !== undefined) options.body = params.body;
	if (signal) options.signal = signal;
	return options;
}

function isAbortError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("name" in error)) return false;
	const name = error.name;
	return name === "AbortError" || name === "TimeoutError" || name === "ToolAbortError";
}

/** Keep daemon/local error text single-object and free of credentials and host paths. */
function redactSecrets(text: string): string {
	return truncate(sanitizeText(redactPaths(redactSecretValues(text))), MAX_ERROR_MESSAGE_CHARS);
}

function classifyError(error: unknown): { code: OpenDesignErrorCode; message: string; outcomeUnknown?: boolean } {
	if (error instanceof OpenDesignError) {
		return {
			code: error.code,
			message: redactSecrets(error.message),
			...(error.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
		};
	}
	if (error instanceof ToolError) return { code: "BAD_REQUEST", message: redactSecrets(error.message) };
	return { code: "DAEMON_ERROR", message: redactSecrets(errorMessage(error)) };
}

function nameList(items: ReadonlyArray<{ name?: string; id?: string; title?: string }>, limit = 8): string {
	const names = items
		.slice(0, limit)
		.map(item => item.name ?? item.title ?? item.id)
		.filter((name): name is string => typeof name === "string" && name.length > 0);
	const suffix = items.length > names.length ? `, +${items.length - names.length} more` : "";
	return names.length > 0 ? `${names.join(", ")}${suffix}` : `${items.length} item(s)`;
}

function fallbackDetailsText(details: OpenDesignToolDetails): string {
	switch (details.kind) {
		case "status":
			return `Open Design daemon at ${details.status.daemonUrl}: reachable=${details.status.reachable}, version=${details.status.version ?? "unknown"}, auth=${details.status.auth}`;
		case "project":
			return `Project ${details.project.id} "${details.project.name}"${details.files ? `, ${details.files.length} file(s)` : ""}`;
		case "projectList":
			return `${details.projects.length} project(s): ${nameList(details.projects)}`;
		case "run": {
			const error = details.run.error ? `: ${truncate(details.run.error, 200)}` : "";
			return `Run ${details.run.id}: ${details.run.status}${error}`;
		}
		case "mediaTask":
			return `Media task ${details.task.taskId}: ${details.task.status}`;
		case "artifact":
			return `Preview "${details.name}" (${details.id})`;
		case "export":
			return `Export ${details.format}: ${details.fileName}${details.bytes === undefined ? "" : ` (${formatBytes(details.bytes)})`}`;
		case "designSystem":
			return `Design system ${details.designSystem.id} "${details.designSystem.title}"`;
		case "designSystemList":
			return `${details.designSystems.length} design system(s): ${nameList(details.designSystems)}`;
		case "skillList":
			return `${details.skills.length} skill(s): ${nameList(details.skills)}`;
		case "pluginList":
			return `${details.plugins.length} plugin(s): ${nameList(details.plugins)}`;
		case "deploy":
			return `Deployment for ${details.projectId}: ${details.status ?? "unknown"}${details.url ? ` at ${details.url}` : ""}`;
		case "error":
			return `${details.code}: ${details.message}`;
	}
}

function describeDetails(details: OpenDesignToolDetails): string {
	const lines: string[] = [];
	const summary = details.summary?.trim();
	lines.push(summary && summary.length > 0 ? summary : fallbackDetailsText(details));
	if (details.previewUrl) lines.push(`Preview: ${details.previewUrl}`);
	return truncate(sanitizeText(redactSecretValues(lines.join("\n"))), MAX_RESULT_TEXT_CHARS);
}

/** Refuse a destination that already exists before doing any export work. */
async function assertDestinationFree(destination: string, label: string): Promise<void> {
	try {
		await fs.stat(destination);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	throw new ToolError(`Refusing to overwrite existing file: ${label}`);
}

/** The download name the daemon advertises, if it is safe to display. */
function responseFileName(header: string | null): string | undefined {
	if (!header) return undefined;
	let encodedName: string | undefined;
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
	if (encoded) {
		try {
			encodedName = path.basename(decodeURIComponent(encoded));
		} catch {
			// Fall back to the plain filename parameter.
		}
	}
	const plain = /filename="?([^";]+)"?/i.exec(header)?.[1]?.trim();
	const fileName = encodedName || (plain ? path.basename(plain) : undefined);
	return fileName ? truncate(sanitizeText(fileName), 120) : undefined;
}

/** Create the destination exclusively, refusing to replace an existing file. */
async function openExclusive(destination: string, label: string): Promise<fs.FileHandle> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	try {
		return await fs.open(destination, "wx");
	} catch (error) {
		if (isEexist(error)) throw new ToolError(`Refusing to overwrite existing file: ${label}`);
		if (isEnoent(error)) throw new ToolError(`Cannot write ${label}: parent directory is missing`);
		throw error;
	}
}

/** Stream an export response into a new file; a failed or aborted write leaves no partial file. */
async function writeExportResponse(
	response: Response,
	destination: string,
	label: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
): Promise<number> {
	if (!response.body) {
		throw new OpenDesignError("INVALID_RESPONSE", "export response has no body", response.status || 502);
	}
	const declaredBytes = Number(response.headers.get("content-length"));
	if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
		throw new OpenDesignError("INVALID_RESPONSE", `export response exceeds the ${formatBytes(maxBytes)} limit`, 502);
	}
	const handle = await openExclusive(destination, label);
	const reader = response.body.getReader();
	let bytes = 0;
	let completed = false;
	try {
		while (true) {
			throwIfAborted(signal);
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				bytes += value.byteLength;
				if (bytes > maxBytes) {
					throw new OpenDesignError(
						"INVALID_RESPONSE",
						`export response exceeds the ${formatBytes(maxBytes)} limit`,
						502,
					);
				}
				await handle.write(value);
			}
		}
		completed = true;
		return bytes;
	} finally {
		if (!completed) await reader.cancel().catch(() => {});
		await handle.close().catch(() => {});
		if (!completed) await fs.rm(destination, { force: true }).catch(() => {});
	}
}

export class OpenDesignTool implements AgentTool<typeof openDesignSchema, OpenDesignToolDetails> {
	readonly name = "open_design";
	readonly label = "Open Design";
	readonly description = prompt.render(openDesignDescription);
	readonly parameters = openDesignSchema;
	readonly loadMode = "discoverable";
	readonly summary = "Create, run, generate media for, export, and deploy Open Design projects";

	/**
	 * GET routes read; POST/DELETE routes mutate project state and are writes.
	 * Starting agents/routines, installing plugins, deploying, and critiquing
	 * cross into exec because they cause external or executable work.
	 */
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const params = paramsOf(args);
		const requested = params.action;
		if (typeof requested !== "string") return "exec";
		if (requested === "waitRun" || requested === "wait_media_task") return "read";
		const action = routeAction(requested);
		const reason = EXEC_ACTION_REASONS[action];
		if (reason) return { tier: "exec", reason };
		// A brand clip posts to `/api/brands`, which makes the daemon fetch the clipped URL itself: the
		// same effect that makes `extractBrand` an exec action, whatever the proxy route's method is.
		const target = isRecord(params.body?.target) ? params.body.target : undefined;
		if (action === "clip" && target?.asBrand === true) {
			return { tier: "exec", reason: "makes the daemon fetch the clipped URL to extract a brand" };
		}
		// Any ensureDir value may be truthy to the daemon; fail closed instead of parsing spellings.
		const ensureDir = params.query?.ensureDir;
		if (action === "project" && ensureDir !== undefined) {
			return { tier: "write", reason: "creates the project directory on the daemon" };
		}
		const route = OPEN_DESIGN_ROUTES[action];
		if (!route) return "exec";
		return route.method === "GET" ? "read" : "write";
	};

	/** Show the target and local paths, never a body that may carry page captures or HTML. */
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = paramsOf(args);
		const lines: string[] = [];
		if (typeof params.action === "string") lines.push(`Action: ${params.action}`);
		if (params.id) lines.push(`Id: ${truncateForPrompt(params.id)}`);
		if (params.name) lines.push(`Name: ${truncateForPrompt(params.name)}`);
		if (params.query) lines.push(`Query: ${truncateForPrompt(JSON.stringify(params.query))}`);
		if (params.input) lines.push(`Input ZIP: ${truncateForPrompt(params.input)}`);
		if (params.output) lines.push(`Output file: ${truncateForPrompt(params.output)}`);
		const inputPath = typeof params.input === "string" ? params.input.trim() : undefined;
		const outputPath = typeof params.output === "string" ? params.output.trim() : undefined;
		for (const target of this.#localPaths(args)) {
			if (target !== inputPath && target !== outputPath) lines.push(`Local path: ${truncateForPrompt(target)}`);
		}
		if (params.action === "generate_media") {
			lines.push("Provider usage may incur charges.");
			for (const key of ["surface", "model", "output", "image", "images"] as const) {
				const value = params.body?.[key];
				if (
					typeof value === "string" ||
					(key === "images" && Array.isArray(value) && value.every(item => typeof item === "string"))
				) {
					lines.push(`${key}: ${truncateForPrompt(JSON.stringify(value))}`);
				}
			}
		}
		if (params.body) lines.push(`Body keys: ${truncateForPrompt(Object.keys(params.body).join(", ") || "(none)")}`);
		return lines;
	};

	/** Local ZIP inputs and export outputs are the only filesystem targets this tool touches. */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const targets = this.#localPaths(args)
			.map(target => approvalTargetKey(this.session.cwd, target))
			.filter((target): target is string => target !== undefined);
		return targets.length > 0 ? targets : undefined;
	};

	readonly approvalRestrictionPaths = (args: unknown): readonly string[] | undefined => {
		const targets: string[] = [];
		for (const target of this.#localPaths(args)) {
			try {
				targets.push(resolveToCwd(target, this.session.cwd));
			} catch {
				// An invalid non-filesystem target must not hide the other real host paths.
			}
		}
		return targets.length > 0 ? targets : undefined;
	};

	#client: OpenDesignClient;
	#connectionKey?: string;

	constructor(private readonly session: ToolSession) {
		this.#client = this.#refreshClient();
	}

	#refreshClient(): OpenDesignClient {
		// Resolve on every call so token rotation and daemon URL changes apply to a live session. Avoid
		// reconstructing an unchanged client, and never let a project `.env` or session cwd choose it.
		const connection = resolveOpenDesignConnection(this.session.settings);
		const key = `${connection.daemonUrl ?? ""}\0${connection.token ?? ""}`;
		if (key === this.#connectionKey) return this.#client;
		this.#connectionKey = key;
		this.#client = new OpenDesignClient(connection);
		return this.#client;
	}

	static createIf(session: ToolSession): OpenDesignTool | null {
		if (!cfgOpenDesignEnabled.get(session.settings.grantAuthority())) return null;
		return new OpenDesignTool(session);
	}

	async execute(
		_toolCallId: string,
		params: OpenDesignParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		try {
			throwIfAborted(signal);
			validateParams(params);
			// One call keeps one resolved client, even if settings rotate in a concurrent sibling call.
			const client = this.#refreshClient();
			if (params.action === "waitRun") return await this.#waitForRun(client, params, signal);
			if (params.action === "exportProject") return await this.#exportProject(client, params, signal);
			if (params.action === "importClaudeDesign") return await this.#importClaudeDesign(client, params, signal);
			if (params.action === "installPlugin") return await this.#installPlugin(client, params, signal);
			return await this.#dispatch(client, routeAction(params.action), params, signal);
		} catch (error) {
			if (signal?.aborted || error instanceof ToolAbortError) {
				throw new ToolAbortError(undefined, { cause: signal?.reason ?? error });
			}
			if (isAbortError(error)) throw new ToolAbortError(undefined, { cause: error });
			return this.#errorResult(paramsOf(params).action, error);
		}
	}

	/**
	 * Every host path this call names: the ZIP it uploads, the file it writes, and any directory the
	 * daemon is asked to import. Import directories are host reads, so they must reach
	 * `tools.restrictedFolders` and the approval prompt like any other path the tool opens.
	 */
	#localPaths(args: unknown): string[] {
		const params = paramsOf(args);
		const targets: string[] = [];
		if (params.action === "importClaudeDesign" && typeof params.input === "string" && params.input.trim()) {
			targets.push(params.input.trim());
		}
		if (params.action === "exportProject" && typeof params.output === "string" && params.output.trim()) {
			targets.push(params.output.trim());
		}
		if (params.action === "importFolder" || params.action === "importDesignSystem") {
			const body = isRecord(params.body) ? params.body : undefined;
			for (const key of ["baseDir", "path", "localPath"]) {
				const value = body?.[key];
				if (typeof value === "string" && value.trim()) targets.push(value.trim());
			}
		}
		if (params.action === "installPlugin") {
			const source = params.body?.source;
			if (typeof source === "string" && /^(?:[./~\\]|[A-Za-z]:[\\/])/.test(source.trim())) {
				targets.push(source.trim());
			} else if (typeof source === "string" && source.includes("/") && !source.includes("://")) {
				targets.push(source.trim());
			}
		}
		return targets;
	}

	#result(details: OpenDesignToolDetails, text?: string): AgentToolResult<OpenDesignToolDetails> {
		const failed =
			details.kind === "error" ||
			(details.kind === "mediaTask" && (details.task.status === "failed" || details.task.status === "interrupted"));
		return {
			content: [{ type: "text", text: text ?? describeDetails(details) }],
			...(failed ? { isError: true as const } : {}),
			details,
		};
	}

	#errorResult(action: unknown, error: unknown): AgentToolResult<OpenDesignToolDetails> {
		const { code, message, outcomeUnknown } = classifyError(error);
		const details: OpenDesignToolDetails = {
			kind: "error",
			code,
			message,
			...(outcomeUnknown ? { outcomeUnknown } : {}),
			summary:
				`open_design ${typeof action === "string" ? action : "call"} failed (${code}): ${message}` +
				(code === "PAYMENT_REQUIRED" ? ` ${PAYMENT_REQUIRED_HINT}` : "") +
				(outcomeUnknown ? ` ${OUTCOME_UNKNOWN_HINT}` : ""),
		};
		return this.#result(details);
	}

	async #dispatch(
		client: OpenDesignClient,
		action: OpenDesignAction,
		params: OpenDesignParams,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		const options = requestOptions(params, signal);
		const result = await client.request(action, options);
		try {
			const details = await openDesignDetails(client, action, options, result);
			// A prompt template's value is its body, which is too long for `details.summary`.
			const promptText = action === "promptTemplate" ? promptTemplateText(result) : undefined;
			if (promptText !== undefined) {
				return this.#result(details, truncate(sanitizeText(redactSecretValues(promptText)), MAX_RESULT_TEXT_CHARS));
			}
			return this.#result(details);
		} finally {
			// A raw preview, export or stream response is read through a clone only; its own body is never
			// consumed here, so cancel it instead of leaving the connection busy until the socket times out.
			// The cancel is issued, not awaited: the clone's cancel settles only together with this one, and
			// waiting on either alone would keep the call open.
			if (result instanceof Response) result.body?.cancel().catch(() => {});
		}
	}

	async #waitForRun(
		client: OpenDesignClient,
		params: OpenDesignParams,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		const id = requireId(params);
		const timeoutMs = clampWaitTimeout(params.timeoutMs);
		const deadline = Date.now() + timeoutMs;
		let status = "running";
		let pollDelay = WAIT_POLL_MS;

		while (true) {
			throwIfAborted(signal);
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw stillRunning(id, status, timeoutMs);
			// Each poll is bounded by what is left of the caller's deadline. Without this the client's own
			// 30 s budget applies per poll, so a `timeoutMs` of one second could block for thirty and report
			// a transport timeout instead of the guidance below.
			const poll = AbortSignal.timeout(remaining);
			const pollOptions: OpenDesignRequest = { id, signal: signal ? AbortSignal.any([signal, poll]) : poll };
			let run: Run;
			try {
				run = await client.request("run", pollOptions);
			} catch (error) {
				// Only the poll's own deadline ends the wait here; a caller abort stays an abort.
				if (poll.aborted && !signal?.aborted) throw stillRunning(id, status, timeoutMs);
				throw error;
			}
			status = run.status;
			if (TERMINAL_RUN_STATUSES[run.status] === true) {
				const options: OpenDesignRequest = { id };
				if (signal) options.signal = signal;
				const details = await openDesignDetails(client, "run", options, run);
				return this.#result(details);
			}
			const left = deadline - Date.now();
			if (left <= 0) throw stillRunning(id, run.status, timeoutMs);
			await untilAborted(signal, () => Bun.sleep(Math.min(pollDelay, left)));
			pollDelay = Math.min(MAX_WAIT_POLL_MS, pollDelay * 2);
		}
	}

	async #exportProject(
		client: OpenDesignClient,
		params: OpenDesignParams,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		const id = requireId(params);
		const output = requireString(params.output, "output", "exportProject");
		const format = exportFormatOf(params.body);
		const destination = resolveToCwd(output, this.session.cwd);
		await assertDestinationFree(destination, output);
		const options = requestOptions(params, signal);
		const response = await client.request("exportProject", options);
		try {
			const fileName = responseFileName(response.headers.get("content-disposition")) ?? path.basename(destination);
			const maxBytes = exportByteLimit(format);
			const bytes = await writeExportResponse(response, destination, output, maxBytes, signal);
			const details: OpenDesignExportDetails = {
				kind: "export",
				format,
				fileName,
				bytes,
				summary: `Exported project ${id} as ${format} to ${shortenPath(destination)} (${formatBytes(bytes)})`,
			};
			return this.#result(details);
		} finally {
			response.body?.cancel().catch(() => {});
		}
	}

	async #importClaudeDesign(
		client: OpenDesignClient,
		params: OpenDesignParams,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		const input = requireString(params.input, "input", "importClaudeDesign");
		const resolved = resolveToCwd(input, this.session.cwd);
		const file = Bun.file(resolved);
		let stat: Stats;
		try {
			stat = await file.stat();
		} catch (error) {
			if (isEnoent(error)) throw new ToolError(`Claude Design ZIP not found: ${input}`);
			throw error;
		}
		if (!stat.isFile()) throw new ToolError(`Claude Design ZIP is not a regular file: ${input}`);
		if (stat.size === 0) throw new ToolError(`Claude Design ZIP is empty: ${input}`);
		if (stat.size > MAX_ZIP_BYTES) {
			throw new ToolError(
				`Claude Design ZIP is ${formatBytes(stat.size)}; the limit is ${formatBytes(MAX_ZIP_BYTES)}`,
			);
		}
		if (!/\.zip$/i.test(path.basename(resolved))) {
			throw new ToolError("Claude Design import requires a .zip file");
		}

		const options = requestOptions(params, signal);
		options.body = new File([file], path.basename(resolved), { type: "application/zip" });
		const result = await client.request("importClaudeDesign", options);
		const details = await openDesignDetails(client, "importClaudeDesign", options, result);
		return this.#result(details);
	}

	async #installPlugin(
		client: OpenDesignClient,
		params: OpenDesignParams,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<OpenDesignToolDetails>> {
		const options = requestOptions(params, signal);
		const response = await client.request("installPlugin", options);
		const plugin = await readPluginInstall(response);
		const details = await openDesignDetails(client, "installPlugin", options, plugin);
		return this.#result(details);
	}
}
