/**
 * Server-side client for the local Open Design daemon.
 *
 * The client owns no discovery: hosts resolve a trusted daemon URL and bearer
 * token (operator settings, then a launch-environment variable) and pass them
 * in explicitly — this client reads no environment variable itself. It
 * never logs or embeds the token: requests carry it in `Authorization` only,
 * and error messages are built from daemon payloads, never from headers.
 *
 * `request(action)` answers the proxy's {@link OpenDesignResponses} for one
 * route. `execute(action)` is the same call without decoding, for callers that
 * stream the body (exports, previews, SSE). `send(path, init)` is the escape
 * hatch the adapters use for daemon paths that back a composed proxy action.
 * Only paths under the daemon's documented `/api/` surface are accepted, so
 * neither a caller nor a daemon response can point this client at another host
 * or protocol.
 *
 * Adapters: `filePreview` streams project bytes from the daemon's `/raw/` route
 * for HTML, PDF, text, code, images and media and asks `/files/:name/preview`
 * only for DOCX/PPTX/XLSX structured documents,
 * `previewUrl` rewrites the daemon's scoped bearer URL to its proxy equivalent
 * so the scope never reaches a browser, `exportProject` and `clip`/`extractBrand`
 * delegate to their modules, `critique` starts an ordinary run (the pinned
 * daemon has no separate critique route), and `importDesignSystem` /
 * `importClaudeDesign` / `importFolder` follow the daemon's own route shapes.
 */

import { isRawResponse } from "./browser";
import { handleClip } from "./clip";
import { BODY_TEXT_LIMIT, DAEMON_ERROR_BODY_LIMIT, readResponseText } from "./body";
import {
	isPromptTemplateSurface,
	OPEN_DESIGN_PREFIX,
	OPEN_DESIGN_ROUTES,
	PROVIDER_PAYMENT_REQUIRED,
	requiresProjectId,
	type OpenDesignAction,
	type OpenDesignCallArgs,
	type OpenDesignErrorCode,
	type OpenDesignResponses,
	type PromptTemplateSurface,
} from "./contract";
import { OpenDesignError } from "./errors";
import { handleExport } from "./exports";
import { generationBody, mediaResponse, waitBody } from "./media";
import { isProjectRelativePath, isRecord, isSafeProjectId, JSON_BODY_LIMIT, redactPaths } from "./validation";
import type { OpenDesignStatus, ProjectPreviewUrl } from "./workspace";

/** Loopback daemon the pinned Open Design build serves on. */
export const DEFAULT_OPEN_DESIGN_DAEMON_URL = "http://127.0.0.1:7456";

/** Per-request budget for non-streaming daemon calls. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Budget for the daemon's slow non-idempotent writes, where 30 s can cut off a committed operation. */
const SLOW_WRITE_TIMEOUT_MS = 600_000;

/** The daemon long-polls media waits for up to 25 s; a shorter client budget would always lose. */
const WAIT_MEDIA_BUDGET_MS = 26_000;

/** Upload ceiling the router also enforces; the daemon rejects larger ZIPs. */
const CLAUDE_ZIP_LIMIT = 100 * 1024 * 1024;

/** Pause before the single transient-read retry; referenced so it holds a one-shot process open. */
const RETRY_DELAY_MS = 250;

/** Slow writes that flow through the normal JSON action transport. */
const SLOW_WRITE_ACTIONS: Partial<Record<OpenDesignAction, true>> = {
	deploy: true,
	duplicateProject: true,
	importDesignSystem: true,
	importFolder: true,
};

/**
 * Raw actions answer with a stream and otherwise carry no budget. Plugin install is the exception:
 * a stalled daemon or half-open connection must not hold the CLI or agent tool forever.
 */
const RAW_ACTION_BUDGETS: Partial<Record<OpenDesignAction, number>> = {
	installPlugin: 15 * 60_000,
};

/** Characters that never belong in a URL path or a header value. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Daemon route behind every proxy action that is a single straightforward call. */
const DAEMON_PATHS: Partial<Record<OpenDesignAction, string>> = {
	agents: "/api/agents",
	projects: "/api/projects",
	createProject: "/api/projects",
	project: "/api/projects/:id",
	deleteProject: "/api/projects/:id",
	files: "/api/projects/:id/files",
	conversations: "/api/projects/:id/conversations",
	duplicateProject: "/api/projects/:id/duplicate",
	previewUrl: "/api/projects/:id/preview-url",
	runs: "/api/runs",
	startRun: "/api/runs",
	run: "/api/runs/:id",
	cancelRun: "/api/runs/:id/cancel",
	runEvents: "/api/runs/:id/events",
	exportManifest: "/api/projects/:id/export/manifest",
	deployPreflight: "/api/projects/:id/deploy/preflight",
	deploy: "/api/projects/:id/deploy",
	deployments: "/api/projects/:id/deployments",
	designSystems: "/api/design-systems",
	designSystem: "/api/design-systems/:id",
	designSystemPreview: "/api/design-systems/:id/preview",
	designSystemShowcase: "/api/design-systems/:id/showcase",
	skills: "/api/skills",
	skill: "/api/skills/:id",
	skillExample: "/api/skills/:id/example",
	plugins: "/api/plugins",
	plugin: "/api/plugins/:id",
	installPlugin: "/api/plugins/install",
	applyPlugin: "/api/plugins/:id/apply",
	uninstallPlugin: "/api/plugins/:id/uninstall",
	templates: "/api/templates",
	designTemplates: "/api/design-templates",
	promptTemplates: "/api/prompt-templates",
	promptTemplate: "/api/prompt-templates/:surface/:id",
	brands: "/api/brands",
	brand: "/api/brands/:id",
	liveArtifacts: "/api/live-artifacts",
	liveArtifactPreview: "/api/live-artifacts/:id/preview",
	refreshLiveArtifact: "/api/live-artifacts/:id/refresh",
	mediaModels: "/api/media/models",
	mediaTasks: "/api/projects/:id/media/tasks",
	generateMedia: "/api/projects/:id/media/generate",
	waitMediaTask: "/api/media/tasks/:id/wait",
	conformance: "/api/critique/conformance",
	routines: "/api/routines",
	runRoutine: "/api/routines/:id/run",
};

/** Design-system import sources the daemon exposes as separate routes. */
const DESIGN_SYSTEM_IMPORT_SOURCES: Partial<Record<string, string>> = {
	github: "/api/design-systems/import/github",
	local: "/api/design-systems/import/local",
	shadcn: "/api/design-systems/import/shadcn",
};

/**
 * Extensions the pinned daemon's document-preview route accepts as structured
 * document/presentation/spreadsheet JSON (`apps/daemon/src/projects.ts#kindFor`).
 * PDF is deliberately raw: its preview route returns extracted-text JSON, while
 * the iframe consumer needs PDF bytes. Markdown, text and code are raw too; the
 * document route rejects them with 415.
 */
const DOCUMENT_PREVIEW_EXTENSIONS: Record<string, true> = {
	docx: true,
	pptx: true,
	xlsx: true,
};

/**
 * Query keys each action may forward, derived from what the pinned daemon actually reads per route.
 * Workspace identity (`workspaceId`, `workspaceMemberId`) and preview-bridge switches are deliberately
 * absent: the proxy does not forward workspace headers, and `odPreviewBridge` would hand the daemon's own
 * preview scope to a browser. An action absent from this table forwards no query at all, so a caller that
 * passes one gets an explicit `BAD_REQUEST` instead of a silently unfiltered daemon answer.
 */
const QUERY_KEYS: Partial<Record<OpenDesignAction, readonly string[]>> = {
	// `GET /api/projects` is `async (_req, res)` in the pinned daemon: it reads no filter, so `view`,
	// `owner` and `visibility` are refused here rather than forwarded and ignored.
	project: ["ensureDir"],
	files: ["since"],
	previewUrl: ["file"],
	// `GET /api/runs` reads exactly these three (`apps/daemon/src/routes/runs.ts`); `after` belongs to
	// the event stream alone.
	runs: ["projectId", "conversationId", "status"],
	runEvents: ["after"],
	liveArtifacts: ["projectId"],
	liveArtifactPreview: ["projectId", "variant"],
	refreshLiveArtifact: ["projectId"],
	mediaModels: ["cloud", "projectId"],
	mediaTasks: ["includeDone"],
	conformance: ["windowDays", "shippedThreshold", "cleanParseThreshold"],
};

/** Reject query keys the action does not document, so nothing rides through to the daemon unseen. */
function filteredQuery(
	action: OpenDesignAction,
	query: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (requiresProjectId(action)) {
		const projectId = query?.projectId;
		if (typeof projectId !== "string" || projectId.length === 0) {
			throw new OpenDesignError(
				"BAD_REQUEST",
				`Open Design action ${action} requires a projectId query parameter`,
				400,
			);
		}
	}
	if (query === undefined) return undefined;
	const allowed = QUERY_KEYS[action];
	const keys = Object.keys(query);
	if (keys.length === 0) return undefined;
	if (allowed === undefined) {
		throw new OpenDesignError("BAD_REQUEST", `Open Design action ${action} accepts no query parameters`, 400);
	}
	const unknown = keys.filter(key => !allowed.includes(key));
	if (unknown.length > 0) {
		throw new OpenDesignError(
			"BAD_REQUEST",
			`Open Design action ${action} does not accept query parameter${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}`,
			400,
		);
	}
	return query;
}

/** One daemon call in proxy-action terms. */
export interface OpenDesignRequest {
	/** `:id` route parameter. */
	id?: string;
	/** `:name` route parameter (project-relative file path for previews). */
	name?: string;
	/** `:surface` route parameter (prompt templates); only `image` and `video` are accepted. */
	surface?: PromptTemplateSurface;
	/** Query parameters forwarded to the daemon. */
	query?: Record<string, string>;
	/** JSON body, or a ZIP `Blob`/`File` for `importClaudeDesign`. */
	body?: unknown;
	/** Caller cancellation; combined with the client's timeout where one applies. */
	signal?: AbortSignal;
	/** `Last-Event-ID` for a resumed run event stream. */
	lastEventId?: string;
}

export interface OpenDesignClientOptions {
	/**
	 * Daemon base URL. There is deliberately no environment fallback: a project `.env` is writable by the
	 * repository, and a daemon URL smuggled in there would receive the bearer token. Hosts resolve a trusted
	 * value (operator settings, then a launch-environment variable) and pass it here.
	 */
	daemonUrl?: string;
	/** Bearer token, from an operator-trusted source only. Never read from the environment here. */
	token?: string;
	/** Budget for one non-streaming call; `0` disables it. Slow writes and media waits keep safe minimums. */
	timeoutMs?: number;
	/** Cap for a decoded response body; defaults to {@link BODY_TEXT_LIMIT} (64 MiB). */
	bodyTextLimit?: number;
	/** Transport, injected for tests. */
	fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export { OpenDesignError } from "./errors";

export class OpenDesignClient {
	readonly #configuredUrl: string;
	readonly #token: string | undefined;
	readonly #timeoutMs: number;
	readonly #bodyTextLimit: number;
	readonly #fetch: (input: string, init?: RequestInit) => Promise<Response>;
	readonly #configError: OpenDesignError | undefined;

	constructor(options: OpenDesignClientOptions = {}) {
		const rawUrl = options.daemonUrl?.trim() || DEFAULT_OPEN_DESIGN_DAEMON_URL;
		const resolvedUrl = resolveDaemonUrl(rawUrl);
		this.#configuredUrl = resolvedUrl.url;
		let configError = resolvedUrl.error;

		const token = typeof options.token === "string" ? options.token.trim() : "";
		// Header values are Latin-1 (`obs-text`); CJK, emoji and controls would make every request's
		// `headers.set` throw a raw TypeError, so reject them as configuration errors up front.
		if (token.length > 0 && (CONTROL_CHARACTERS.test(token) || /[^\x20-\x7e\u0080-\u00ff]/.test(token))) {
			this.#token = undefined;
			configError ??= new OpenDesignError("BAD_REQUEST", "Open Design token is invalid", 400);
		} else {
			this.#token = token.length > 0 ? token : undefined;
		}
		this.#configError = configError;

		const timeoutMs = options.timeoutMs;
		this.#timeoutMs =
			timeoutMs === 0
				? 0
				: typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
					? timeoutMs
					: DEFAULT_TIMEOUT_MS;
		const bodyTextLimit = options.bodyTextLimit;
		this.#bodyTextLimit =
			typeof bodyTextLimit === "number" && Number.isFinite(bodyTextLimit) && bodyTextLimit > 0
				? bodyTextLimit
				: BODY_TEXT_LIMIT;
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
	}

	/** Daemon base URL without a trailing slash; sanitized even when the configured value is invalid. */
	get daemonUrl(): string {
		return this.#configuredUrl;
	}

	/** Whether a daemon token is configured. The token itself is never exposed. */
	get hasToken(): boolean {
		return this.#token !== undefined;
	}

	/** Reachability, version and auth summary from `/api/health` and `/api/version`; never throws for a down daemon. */
	async status(signal?: AbortSignal): Promise<OpenDesignStatus> {
		const summary: OpenDesignStatus = {
			reachable: false,
			daemonUrl: this.daemonUrl,
			version: null,
			auth: this.hasToken,
		};
		if (this.#configError !== undefined) {
			summary.errorCode = this.#configError.code;
			summary.detail = this.#configError.message;
			return summary;
		}

		// Reachable means the daemon answered usable: a health check that is refused, times out or answers with an
		// error status leaves the surface off, so callers never try to drive a daemon that cannot serve them.
		let health: unknown;
		try {
			health = await this.#json("/api/health", { signal });
		} catch (error) {
			if (error instanceof OpenDesignError) {
				summary.errorCode = error.code;
				summary.detail = error.message;
				return summary;
			}
			if (isAbortError(error)) {
				summary.errorCode = "TIMEOUT";
				summary.detail = "Open Design health probe was aborted";
				return summary;
			}
			throw error;
		}
		summary.reachable = true;
		summary.version = readVersion(health);
		if (summary.version === null) {
			try {
				summary.version = readVersion(await this.#json("/api/version", { signal }));
			} catch (error) {
				if (!(error instanceof OpenDesignError) && !isAbortError(error)) throw error;
			}
		}
		return summary;
	}

	/** Answer one proxy action as decoded JSON (streaming actions resolve to their `Response`). */
	async request<K extends OpenDesignAction>(
		action: K,
		...args: OpenDesignCallArgs<K, OpenDesignRequest>
	): Promise<OpenDesignResponses[K]>;
	async request<K extends OpenDesignAction>(
		action: K,
		options: OpenDesignRequest = {},
	): Promise<OpenDesignResponses[K]> {
		if (action === "generateMedia" || action === "waitMediaTask" || action === "mediaTasks") {
			const { data } = await this.#mediaTask(action, options);
			return data as OpenDesignResponses[K];
		}
		const response = await this.execute(action, options);
		if (isRawResponse(action)) return response as OpenDesignResponses[K];
		const text = await readResponseText(response, {
			signal: options.signal,
			limit: this.#bodyTextLimit,
			outcomeUnknown: isWriteAction(action),
		});
		if (text.trim() === "") {
			throw new OpenDesignError("INVALID_RESPONSE", `Open Design ${action} returned an empty body`, response.status);
		}
		try {
			return JSON.parse(text) as OpenDesignResponses[K];
		} catch {
			throw new OpenDesignError("INVALID_RESPONSE", `Open Design ${action} returned invalid JSON`, response.status);
		}
	}

	/** Answer one proxy action without decoding, for callers that stream the body. */
	async execute(action: OpenDesignAction, options: OpenDesignRequest = {}): Promise<Response> {
		switch (action) {
			case "status":
				// The status summary is composed here; no single daemon route answers it.
				return jsonResponse(await this.status(options.signal));
			case "generateMedia":
			case "waitMediaTask":
			case "mediaTasks": {
				const { data, status } = await this.#mediaTask(action, options);
				return Response.json(data, { status });
			}
			case "filePreview":
				return this.#filePreview(options);
			case "previewUrl":
				return jsonResponse(await this.#previewUrl(options));
			case "exportProject":
				return handleExport(this, options);
			case "clip":
				return handleClip(this, "clip", options);
			case "extractBrand":
				return handleClip(this, "extractBrand", options);
			case "critique":
				return this.#critique(options);
			case "importDesignSystem":
				return this.#importDesignSystem(options);
			case "importClaudeDesign":
				return this.#importClaudeDesign(options);
			case "importFolder":
				return this.#importFolder(options);
			default:
				return this.#call(action, options);
		}
	}

	/**
	 * Raw daemon call for the paths that back an adapter; rejects anything outside
	 * the daemon's `/api/` surface. Raw calls are the streaming ones — exports,
	 * archives, uploads — so they carry no duration cutoff; a caller that wants
	 * one passes `init.signal`.
	 */
	async send(path: string, init: RequestInit = {}): Promise<Response> {
		// Raw adapters cannot sidestep the confirmation gate or polling budget.
		if (/^\/api\/(?:(?:projects\/[^/]+|tools)\/media\/generate|media\/tasks\/[^/]+\/wait)\/?(?:\?| *$)/i.test(path)) {
			throw new OpenDesignError("BAD_REQUEST", "Use the typed Open Design media action", 400);
		}
		return this.#send(path, init, 0);
	}

	async #send(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
		this.#ensureConfigured();
		validateDaemonPath(path);
		return this.#fetchChecked(this.daemonUrl + path, init, timeoutMs);
	}

	/** Validate and decode once for both direct consumers and the proxy. */
	async #mediaTask(action: "generateMedia" | "waitMediaTask" | "mediaTasks", options: OpenDesignRequest) {
		const id = requireId(options.id);
		const response = await this.#call(action, options);
		const data = await mediaResponse(response, action, id, text => redactPaths(safeErrorMessage(text, this.#token)));
		return { data, status: response.status };
	}

	/** One call behind {@link DAEMON_PATHS}; a streaming action gets no duration cutoff. */
	async #call(action: OpenDesignAction, options: OpenDesignRequest): Promise<Response> {
		const template = DAEMON_PATHS[action];
		if (template === undefined) {
			throw new OpenDesignError("BAD_REQUEST", `Open Design action ${action} has no daemon route`, 400);
		}
		const path = fillPath(template, action, options);
		if (action === "generateMedia" || action === "waitMediaTask") {
			const body = action === "generateMedia" ? generationBody(options.body) : waitBody(options.body);
			return this.#sendJson(path, "POST", body, options, action);
		}
		if (action === "createProject") {
			// The daemon requires a client-chosen safe id; mint it only when the
			// caller did not supply one, and never overwrite a supplied id.
			const body: Record<string, unknown> = options.body === undefined ? {} : record(options.body, "project body");
			const supplied = body.id;
			if (supplied !== undefined && typeof supplied !== "string") {
				throw new OpenDesignError("BAD_REQUEST", "project id must be a string", 400);
			}
			let id: string;
			if (supplied === undefined || supplied === "") {
				id = crypto.randomUUID();
			} else if (!isSafeProjectId(supplied)) {
				throw new OpenDesignError("BAD_REQUEST", "project id must match the daemon's project id grammar", 400);
			} else {
				id = supplied;
			}
			return this.#sendWithBody(path, action, { ...options, body: { ...body, id } });
		}
		return this.#sendWithBody(path, action, options);
	}

	/**
	 * Preview one project file. Renderable and binary media stream from `/raw/`,
	 * which is what an `<iframe>`, `<img>` or download needs; documents answer
	 * with the daemon's structured document preview.
	 */
	async #filePreview(options: OpenDesignRequest): Promise<Response> {
		const id = requireId(options.id);
		const name = requireName(options.name);
		const documentPreview = DOCUMENT_PREVIEW_EXTENSIONS[extensionOf(name)] === true;
		const encoded = documentPreview ? encodeURIComponent(name) : name.replace(/[^/]+/g, encodeURIComponent);
		const path = documentPreview
			? `/api/projects/${encodeURIComponent(id)}/files/${encoded}/preview`
			: `/api/projects/${encodeURIComponent(id)}/raw/${encoded}`;
		// Query is never forwarded here: the raw route reads preview-bridge switches that would leak the
		// daemon's own preview scope (and project id) into HTML handed to a browser.
		return this.send(path, {
			method: "GET",
			...(options.signal ? { signal: options.signal } : {}),
		});
	}

	/**
	 * Rewrite the daemon's scoped preview URL to the proxy's file route. The daemon
	 * mints `/api/projects/:id/preview/:scope/...` with a bearer scope; handing that
	 * to a browser would leak the scope past the proxy, so only the file name
	 * survives and the proxy re-serves the bytes. The daemon's scope metadata
	 * (`csp`, `iframeSandbox`, `opaqueOrigin`, `expiresAt`) describes that discarded
	 * route, not this one, so it is dropped rather than passed on.
	 */
	async #previewUrl(options: OpenDesignRequest): Promise<ProjectPreviewUrl> {
		const id = requireId(options.id);
		const response = await this.#call("previewUrl", options);
		let payload: unknown;
		try {
			const text = await readResponseText(response, {
				signal: options.signal,
				limit: this.#bodyTextLimit,
			});
			payload = JSON.parse(text) as unknown;
		} catch (error) {
			if (error instanceof OpenDesignError) throw error;
			if (isAbortError(error) || options.signal?.aborted) {
				throw new OpenDesignError("TIMEOUT", "Open Design preview-url response was aborted", 408);
			}
			throw new OpenDesignError("INVALID_RESPONSE", "Open Design preview-url returned invalid JSON", 502);
		}
		if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
			throw new OpenDesignError("INVALID_RESPONSE", "Open Design preview-url returned no file", 502);
		}
		const fields = payload as Record<string, unknown>;
		const file = fields.file;
		if (!isProjectRelativePath(file)) {
			throw new OpenDesignError("INVALID_RESPONSE", "Open Design preview-url returned no file", 502);
		}
		const url = `${OPEN_DESIGN_PREFIX}/projects/${encodeURIComponent(id)}/files/${encodeURIComponent(file)}/preview`;
		return { url, file };
	}

	/**
	 * Start a critique run. The pinned daemon has no critique-start route: critique
	 * is an ordinary run with the critique panel enabled, so the proxy starts a run
	 * whose message names the request. Project metadata is never touched.
	 */
	async #critique(options: OpenDesignRequest): Promise<Response> {
		const id = requireId(options.id);
		const body: Record<string, unknown> = options.body === undefined ? {} : record(options.body, "critique body");
		let fileName: string | undefined;
		const candidate = body.fileName;
		if (candidate !== undefined) {
			if (typeof candidate !== "string") {
				throw new OpenDesignError("BAD_REQUEST", "critique fileName must be a string", 400);
			}
			fileName = requireName(candidate);
		}
		const clientRequestId = idempotencyRequestId(body.clientRequestId);
		return this.#call("startRun", {
			...options,
			body: {
				projectId: id,
				message: critiqueMessage(body, fileName),
				...(clientRequestId === undefined ? {} : { clientRequestId }),
				...optionalFields(body),
			},
		});
	}

	/** Dispatch `{ source }` to the daemon's per-source import route. */
	async #importDesignSystem(options: OpenDesignRequest): Promise<Response> {
		const body = record(options.body, "import body");
		const source = typeof body.source === "string" ? body.source : "";
		const path = DESIGN_SYSTEM_IMPORT_SOURCES[source];
		if (path === undefined) {
			throw new OpenDesignError(
				"BAD_REQUEST",
				`design-system source must be one of ${Object.keys(DESIGN_SYSTEM_IMPORT_SOURCES).join(", ")}`,
				400,
			);
		}
		const forwarded = { ...body };
		delete forwarded.source;
		if (source === "github") {
			if (forwarded.branch === undefined && typeof forwarded.ref === "string") {
				forwarded.branch = forwarded.ref;
			}
			delete forwarded.ref;
		}
		if (source === "local") {
			const localPath =
				typeof forwarded.baseDir === "string"
					? forwarded.baseDir
					: typeof forwarded.path === "string"
						? forwarded.path
						: typeof forwarded.localPath === "string"
							? forwarded.localPath
							: undefined;
			if (localPath !== undefined) forwarded.baseDir = localPath;
			delete forwarded.path;
			delete forwarded.localPath;
		}
		return this.#sendJson(path, "POST", forwarded, options, "importDesignSystem");
	}

	/** Upload the ZIP as the daemon's `file` multipart field. */
	async #importClaudeDesign(options: OpenDesignRequest): Promise<Response> {
		const body = options.body;
		if (typeof FormData !== "undefined" && body instanceof FormData) {
			// A caller-provided multipart body must not bypass the Blob branch's ZIP ceiling.
			const files: Blob[] = [];
			for (const entry of body.values()) {
				const value: unknown = entry;
				if (value instanceof Blob) files.push(value);
			}
			if (files.length !== 1) {
				throw new OpenDesignError("BAD_REQUEST", "claude-design import requires exactly one ZIP file part", 400);
			}
			if (files[0]!.size === 0) throw new OpenDesignError("BAD_REQUEST", "claude-design ZIP is empty", 400);
			if (files[0]!.size > CLAUDE_ZIP_LIMIT) {
				throw new OpenDesignError("BAD_REQUEST", "claude-design ZIP exceeds 100 MiB", 413);
			}
			return this.send("/api/import/claude-design", {
				method: "POST",
				body,
				...(options.signal ? { signal: options.signal } : {}),
			});
		}
		if (typeof Blob === "undefined" || !(body instanceof Blob)) {
			throw new OpenDesignError("BAD_REQUEST", "claude-design import requires a ZIP Blob body", 400);
		}
		if (body.size === 0) throw new OpenDesignError("BAD_REQUEST", "claude-design ZIP is empty", 400);
		if (body.size > CLAUDE_ZIP_LIMIT) {
			throw new OpenDesignError("BAD_REQUEST", "claude-design ZIP exceeds 100 MiB", 413);
		}
		const form = new FormData();
		form.set("file", body, zipFileName(body));
		return this.send("/api/import/claude-design", {
			method: "POST",
			body: form,
			...(options.signal ? { signal: options.signal } : {}),
		});
	}

	/** Map the proxy's friendly `{ path }` onto the daemon's privileged `baseDir` import. */
	async #importFolder(options: OpenDesignRequest): Promise<Response> {
		const body = record(options.body, "folder import body");
		const baseDir = typeof body.baseDir === "string" ? body.baseDir : typeof body.path === "string" ? body.path : "";
		if (baseDir.length === 0 || !baseDir.startsWith("/") || CONTROL_CHARACTERS.test(baseDir)) {
			throw new OpenDesignError("BAD_REQUEST", "folder import requires an absolute baseDir or path", 400);
		}
		const forwarded: Record<string, unknown> = { ...body, baseDir };
		delete forwarded.path;
		return this.#sendJson("/api/import/folder", "POST", forwarded, options, "importFolder");
	}

	async #sendWithBody(path: string, action: OpenDesignAction, options: OpenDesignRequest): Promise<Response> {
		const timeoutMs = isRawResponse(action)
			? (RAW_ACTION_BUDGETS[action] ?? 0)
			: actionBudget(action, this.#timeoutMs);
		const method = OPEN_DESIGN_ROUTES[action].method;
		const query = filteredQuery(action, options.query);
		if (method === "GET") {
			return this.#send(
				`${path}${queryString(query)}`,
				{
					method: "GET",
					...(options.signal ? { signal: options.signal } : {}),
					...(options.lastEventId ? { headers: { "last-event-id": options.lastEventId } } : {}),
				},
				timeoutMs,
			);
		}
		return this.#sendJson(path, method, options.body, options, action, { timeoutMs, query });
	}

	async #sendJson(
		path: string,
		method: string,
		body: unknown,
		options: OpenDesignRequest,
		action: OpenDesignAction,
		transport: { timeoutMs?: number; query?: Record<string, string> } = {},
	): Promise<Response> {
		const query = transport.query ?? filteredQuery(action, options.query);
		let payload: string | undefined;
		if (body !== undefined) {
			try {
				payload = JSON.stringify(body);
			} catch {
				throw new OpenDesignError("BAD_REQUEST", "Open Design request body is not JSON-serializable", 400);
			}
			if (payload === undefined) {
				throw new OpenDesignError("BAD_REQUEST", "Open Design request body is not JSON-serializable", 400);
			}
			if (action === "generateMedia" && Buffer.byteLength(payload) > JSON_BODY_LIMIT) {
				throw new OpenDesignError("BAD_REQUEST", "Media generation body exceeds 16 MiB", 413);
			}
		}
		return this.#send(
			`${path}${queryString(query)}`,
			{
				method,
				...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: payload }),
				...(options.signal ? { signal: options.signal } : {}),
			},
			transport.timeoutMs ?? actionBudget(action, this.#timeoutMs),
		);
	}

	async #json(path: string, options: { signal?: AbortSignal } = {}): Promise<unknown> {
		const response = await this.#send(
			path,
			{ method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
			this.#timeoutMs,
		);
		try {
			const text = await readResponseText(response, {
				signal: options.signal,
				limit: this.#bodyTextLimit,
			});
			return JSON.parse(text) as unknown;
		} catch (error) {
			if (error instanceof OpenDesignError) throw error;
			if (isAbortError(error) || options.signal?.aborted) {
				throw new OpenDesignError("TIMEOUT", "Open Design daemon response was aborted", 408);
			}
			throw new OpenDesignError("INVALID_RESPONSE", "Open Design daemon returned invalid JSON", response.status);
		}
	}

	async #fetchChecked(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
		const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
		const signal = init.signal && timeout ? AbortSignal.any([init.signal, timeout]) : (init.signal ?? timeout);
		let headers: Headers;
		try {
			headers = requestHeaders(init.headers);
		} catch {
			throw new OpenDesignError("BAD_REQUEST", "Open Design request headers are invalid", 400);
		}
		const token = this.#token;
		if (token !== undefined) {
			// routes/media.ts reserves Bearer on wait for run-scoped tool grants. Use OD's
			// API-token Basic scheme there, never retry or downgrade to an anonymous call.
			const wait = url.startsWith(`${this.daemonUrl}/api/media/tasks/`) && url.endsWith("/wait");
			try {
				headers.set(
					"authorization",
					wait ? `Basic ${Buffer.from(`open-design:${token}`).toString("base64")}` : `Bearer ${token}`,
				);
			} catch {
				throw new OpenDesignError("BAD_REQUEST", "Open Design token is invalid", 400);
			}
		}
		const method = (init.method ?? "GET").toUpperCase();
		let retried = false;
		for (;;) {
			let response: Response;
			try {
				response = await this.#fetch(url, {
					...init,
					headers,
					redirect: "manual",
					...(signal ? { signal } : {}),
				});
			} catch (error) {
				if (isAbortError(error) || signal?.aborted) {
					const outcomeUnknown = method !== "GET" && method !== "HEAD";
					throw new OpenDesignError("TIMEOUT", "Open Design request was aborted", 408, { outcomeUnknown });
				}
				// One transient retry for reads: a daemon restart mid-poll must not fail a list call.
				if (!retried && (method === "GET" || method === "HEAD") && !init.signal?.aborted) {
					retried = true;
					await retryDelay(init.signal ?? undefined);
					continue;
				}
				throw new OpenDesignError("UNREACHABLE", "Open Design daemon is not reachable", 0);
			}
			if (response.status >= 300 && response.status < 400) {
				response.body?.cancel().catch(() => {});
				throw new OpenDesignError("DAEMON_ERROR", "Open Design daemon returned a redirect", 502);
			}
			if (!response.ok) {
				if (
					!retried &&
					(method === "GET" || method === "HEAD") &&
					(response.status === 502 || response.status === 503 || response.status === 504) &&
					!init.signal?.aborted
				) {
					retried = true;
					response.body?.cancel().catch(() => {});
					await retryDelay(init.signal ?? undefined);
					continue;
				}
				throw await daemonError(response, this.#token);
			}
			return response;
		}
	}

	#ensureConfigured(): void {
		if (this.#configError !== undefined) throw this.#configError;
	}
}

/**
 * Validate and normalize a daemon base URL; HTTP(S) only, no credentials, query
 * or fragment. Throws {@link OpenDesignError} for values that cannot be used.
 */
export function normalizeDaemonUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new OpenDesignError("BAD_REQUEST", "Open Design daemon URL is not a valid URL", 400);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new OpenDesignError("BAD_REQUEST", "Open Design daemon URL must be http or https", 400);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new OpenDesignError(
			"BAD_REQUEST",
			"Open Design daemon URL must not carry credentials, a query or a fragment",
			400,
		);
	}
	const pathname = url.pathname.replace(/\/+$/, "");
	return `${url.origin}${pathname}`;
}

/** Configure without throwing at construction: an invalid environment must not break a host's startup. */
function resolveDaemonUrl(raw: string): { url: string; error?: OpenDesignError } {
	try {
		return { url: normalizeDaemonUrl(raw) };
	} catch (error) {
		const invalid =
			error instanceof OpenDesignError
				? error
				: new OpenDesignError("BAD_REQUEST", "Open Design daemon URL is not valid", 400);
		return { url: displayDaemonUrl(raw), error: invalid };
	}
}

/** A status-displayable daemon URL: never credentials, a query or a fragment. */
function displayDaemonUrl(raw: string): string {
	const trimmed = raw.trim();
	try {
		const url = new URL(trimmed);
		if (url.protocol === "http:" || url.protocol === "https:") {
			return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`.slice(0, 300);
		}
	} catch {
		// Fall through to the textual scrub below.
	}
	const withoutFragment = trimmed.split(/[?#]/, 1)[0] ?? "";
	const withoutCredentials = withoutFragment.replace(/^([a-z]+:\/\/)[^/]*@/i, "$1");
	return (withoutCredentials || "invalid Open Design daemon URL").slice(0, 300);
}

function fillPath(template: string, action: OpenDesignAction, options: OpenDesignRequest): string {
	if (!template.includes(":")) return template;
	if (template.includes(":name")) {
		throw new OpenDesignError("BAD_REQUEST", `Open Design action ${action} needs its file route`, 400);
	}
	// Skill ids are author-chosen display names ("Alpha Skill", "设计技能"), not the daemon's project
	// grammar; every other route keeps the strict path-id alphabet.
	const id = action === "skill" || action === "skillExample" ? requireCatalogId(options.id) : requireId(options.id);
	let path = template;
	if (path.includes(":surface")) path = path.replace(":surface", requireSurface(options.surface));
	path = path.replace(":id", encodeURIComponent(id));
	if (path.includes(":")) {
		throw new OpenDesignError("BAD_REQUEST", `Open Design action ${action} has an unresolved route`, 400);
	}
	return path;
}

function queryString(query: Record<string, string> | undefined): string {
	if (query === undefined) return "";
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query)) {
		if (typeof value === "string") params.append(key, value);
	}
	const serialized = params.toString();
	return serialized.length > 0 ? `?${serialized}` : "";
}

/** Reject anything that could escape the daemon's `/api/` surface after URL normalization. */
function validateDaemonPath(path: string): void {
	const invalid = "Open Design daemon path must be an /api/ path";
	if (typeof path !== "string" || path.length === 0 || path.length > 4096) {
		throw new OpenDesignError("BAD_REQUEST", invalid, 400);
	}
	if (!path.startsWith("/api/") || path.includes("\\") || path.includes("#") || CONTROL_CHARACTERS.test(path)) {
		throw new OpenDesignError("BAD_REQUEST", invalid, 400);
	}
	const queryIndex = path.indexOf("?");
	const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
	if (pathname.includes("//")) throw new OpenDesignError("BAD_REQUEST", invalid, 400);
	for (const segment of pathname.split("/").slice(1)) {
		if (segment.length === 0) throw new OpenDesignError("BAD_REQUEST", invalid, 400);
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			throw new OpenDesignError("BAD_REQUEST", invalid, 400);
		}
		if (
			decoded === "." ||
			decoded === ".." ||
			decoded.includes("\\") ||
			CONTROL_CHARACTERS.test(decoded) ||
			decoded.split("/").some(part => part.length === 0 || part === "." || part === "..")
		) {
			throw new OpenDesignError("BAD_REQUEST", invalid, 400);
		}
	}
}

/** GET/HEAD never commit; any other method leaves an unknown outcome when its response is lost. */
function isWriteAction(action: OpenDesignAction): boolean {
	const method: string = OPEN_DESIGN_ROUTES[action].method;
	return method !== "GET" && method !== "HEAD";
}

/**
 * Deadline for one action. The default 30 s cutoff is unsafe for a slow non-idempotent write:
 * the daemon may already have committed, and a retry would duplicate the deployment or import.
 */
function actionBudget(action: OpenDesignAction, configured: number): number {
	if (configured === 0) return 0;
	if (action === "waitMediaTask") return Math.max(configured, WAIT_MEDIA_BUDGET_MS);
	if (SLOW_WRITE_ACTIONS[action] === true && configured === DEFAULT_TIMEOUT_MS) return SLOW_WRITE_TIMEOUT_MS;
	return configured;
}

/** Short backoff between read retries; cut short when the caller aborts. */
async function retryDelay(signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted) return;
	const aborted = Promise.withResolvers<void>();
	const onAbort = () => aborted.resolve();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		// `AbortSignal.timeout` arms an unref'd timer: a one-shot host (the `omp open-design` CLI with no
		// daemon and no other handle) drained its event loop inside the pause, so the retry never ran and
		// the process reported that the command ended before completing instead of `UNREACHABLE`.
		await Promise.race([Bun.sleep(RETRY_DELAY_MS), aborted.promise]);
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

/** A daemon error response reduced to a safe, typed message. */
async function daemonError(response: Response, token: string | undefined): Promise<OpenDesignError> {
	let code = statusCode(response.status);
	const fallback = `Open Design daemon answered ${response.status}`;
	let text = "";
	try {
		text = await readResponseText(response, { limit: DAEMON_ERROR_BODY_LIMIT, truncate: true });
	} catch {
		// The body may already be gone; the status alone still identifies the failure.
		return new OpenDesignError(code, fallback, response.status);
	}
	let message = fallback;
	if (text.trim().length > 0) {
		let payload: unknown;
		try {
			payload = JSON.parse(text) as unknown;
		} catch {
			payload = undefined;
		}
		if (payload === undefined) {
			message = text;
		} else if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
			const fields = payload as Record<string, unknown>;
			const error = fields.error;
			if (typeof error === "string" && error.length > 0) {
				// Flat `{ error: "CODE", message }` envelope: keep the detail and name the code.
				message = typeof fields.message === "string" && fields.message.length > 0 ? fields.message : error;
				code = namedErrorCode(error, code);
			} else if (error !== null && typeof error === "object") {
				const nested = error as Record<string, unknown>;
				if (typeof nested.message === "string" && nested.message.length > 0) message = nested.message;
				if (typeof nested.code === "string" && nested.code.length > 0) {
					code = namedErrorCode(nested.code, code);
				}
			} else if (typeof fields.message === "string" && fields.message.length > 0) {
				message = fields.message;
			}
		} else if (typeof payload === "string" && payload.length > 0) {
			message = payload;
		}
	}
	return new OpenDesignError(code, safeErrorMessage(message, token), response.status);
}

/** Daemon error codes the proxy knows; anything else keeps the status-derived category. */
function namedErrorCode(named: string, fallback: OpenDesignErrorCode): OpenDesignErrorCode {
	switch (named) {
		case "BAD_REQUEST":
		case "UNAUTHORIZED":
		case "FORBIDDEN":
		case "NOT_FOUND":
		case "DAEMON_ERROR":
		case "INVALID_RESPONSE":
		case "PAYMENT_REQUIRED":
			return named;
		case PROVIDER_PAYMENT_REQUIRED:
			return "PAYMENT_REQUIRED";
		default:
			return fallback;
	}
}

function statusCode(status: number): OpenDesignErrorCode {
	if (status === 401) return "UNAUTHORIZED";
	if (status === 402) return "PAYMENT_REQUIRED";
	if (status === 403) return "FORBIDDEN";
	if (status === 404) return "NOT_FOUND";
	if (status === 408 || status === 504) return "TIMEOUT";
	if (status >= 400 && status < 500) return "BAD_REQUEST";
	return "DAEMON_ERROR";
}

/** Strip tokens and control characters from anything that will reach a log or a user. */
function safeErrorMessage(message: string, token: string | undefined): string {
	let text = message;
	if (token !== undefined && token.length > 0) text = text.split(token).join("[redacted]");
	// Bound regex work even for callers that did not use the bounded response reader.
	text = redactPaths(text.slice(0, 4096))
		.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
		.replace(/\b(api[_-]?key|token|authorization|secret|password)["']?\s*[=:]\s*["']?[^\s"',;]+/gi, "$1=[redacted]")
		.replace(/\bsk-[\w-]{8,}/gi, "[redacted]")
		.replace(/https?:\/\/[^\s"']+/gi, url => (url.includes("?") ? "[url]" : url));
	text = text
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** `send` is an adapter escape hatch: only representation headers survive; credentials are ours. */
const FORWARDED_HEADERS: Record<string, true> = {
	accept: true,
	"content-type": true,
	"last-event-id": true,
};

function requestHeaders(source: ConstructorParameters<typeof Headers>[0] | undefined): Headers {
	if (source === undefined) return new Headers();
	const incoming = source instanceof Headers ? source : new Headers(source);
	const headers = new Headers();
	incoming.forEach((value, key) => {
		const name = key.toLowerCase();
		if (FORWARDED_HEADERS[name] === true) headers.set(name, value);
	});
	return headers;
}

/**
 * Skill ids come from author-supplied frontmatter (`apps/daemon/src/skills.ts`): spaces, Unicode and
 * `:` are legal, while path separators, backslashes, percent escapes, control characters, leading or
 * trailing whitespace and dot-only ids stay refused. The daemon matches the id exactly, so a
 * permissive-but-safe alphabet here never widens the route surface.
 */
const CATALOG_ID_LIMIT = 512;

function requireCatalogId(id: string | undefined): string {
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		id.length > CATALOG_ID_LIMIT ||
		id !== id.trim() ||
		/^\.+$/.test(id) ||
		/[\\/%\u0000-\u001f\u007f]/.test(id)
	) {
		throw new OpenDesignError("BAD_REQUEST", "Open Design catalog id is missing or invalid", 400);
	}
	return id;
}

function requireSurface(surface: unknown): PromptTemplateSurface {
	if (!isPromptTemplateSurface(surface)) {
		throw new OpenDesignError("BAD_REQUEST", "Open Design prompt-template surface must be image or video", 400);
	}
	return surface;
}

/**
 * Route id grammar for project, media and run paths. The daemon's own catalog ids contain `:` — a
 * user design system is `user:<dir>` (`apps/daemon/src/design-systems/server-services.ts`) and a
 * derived skill card is `<parent>:<child>` (`apps/daemon/src/skills.ts`) — so the separator is
 * allowed for those routes too. Every caller passes the result through `encodeURIComponent`, which
 * escapes it as `%3A` and keeps it inside one path segment. Path separators, backslashes, control
 * characters, whitespace, dot-only ids and anything over 128 characters stay refused.
 */
function requireId(id: string | undefined): string {
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		id.length > 128 ||
		/^\.+$/.test(id) ||
		!/^[A-Za-z0-9._:-]+$/.test(id)
	) {
		throw new OpenDesignError("BAD_REQUEST", "Open Design id is missing or invalid", 400);
	}
	return id;
}

function requireName(name: string | undefined): string {
	if (!isProjectRelativePath(name)) {
		throw new OpenDesignError("BAD_REQUEST", "Open Design file name must be project-relative", 400);
	}
	return name;
}

function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function record(body: unknown, what: string): Record<string, unknown> {
	if (!isRecord(body)) throw new OpenDesignError("BAD_REQUEST", `${what} must be a JSON object`, 400);
	return body;
}

/** Run fields a critique request may forward; project metadata and everything else stay with the proxy. */
const CRITIQUE_PASSTHROUGH = [
	"agentId",
	"conversationId",
	"designSystemId",
	"model",
	"reasoning",
	"serviceTier",
	"skillId",
	"skillIds",
] as const;

function optionalFields(body: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const key of CRITIQUE_PASSTHROUGH) {
		if (body[key] !== undefined) fields[key] = body[key];
	}
	// `effort` is not a pinned-daemon run field; the daemon reads `reasoning`.
	if (fields.reasoning === undefined && typeof body.effort === "string") fields.reasoning = body.effort;
	return fields;
}

/** Forward the caller's stable run idempotency key; never mint a new one on a retry. */
function idempotencyRequestId(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || value.length === 0 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
		throw new OpenDesignError("BAD_REQUEST", "critique clientRequestId is not a safe run idempotency key", 400);
	}
	return value;
}

/** The run message a critique request starts with, naming the caller's own brief or file when given. */
function critiqueMessage(body: Record<string, unknown>, fileName: string | undefined): string {
	const target =
		fileName === undefined ? "this project's current artifact" : `the artifact ${JSON.stringify(fileName)}`;
	const brief = typeof body.message === "string" ? Array.from(body.message.trim()).slice(0, 2_000).join("") : "";
	const focus = brief.length > 0 ? ` Focus: ${brief}` : "";
	return `Run a 5-dimension design critique on ${target}: score philosophy, hierarchy, detail, functionality, and innovation; cite evidence and report Keep / Fix / Quick-wins.${focus}`;
}

/** Keep only the basename of an uploaded ZIP and force a `.zip` extension. */
function zipFileName(blob: Blob): string {
	const raw = typeof File !== "undefined" && blob instanceof File ? blob.name : "";
	const base = raw
		.split(/[\\/]/)
		.pop()
		?.replace(/[\u0000-\u001f\u007f]/g, "")
		.trim()
		.slice(0, 200);
	const name = base !== undefined && base.length > 0 ? base : "claude-design.zip";
	return /\.zip$/i.test(name) ? name : `${name}.zip`;
}

function readVersion(payload: unknown): string | null {
	if (payload === null || typeof payload !== "object") return null;
	const record = payload as Record<string, unknown>;
	const direct = record.version;
	if (typeof direct === "string" && direct.length > 0) return direct;
	if (direct !== null && typeof direct === "object") {
		const nested = (direct as Record<string, unknown>).version;
		if (typeof nested === "string" && nested.length > 0) return nested;
	}
	return null;
}

function jsonResponse(value: unknown): Response {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

export function isAbortError(error: unknown): boolean {
	if (error === null || typeof error !== "object" || !("name" in error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}
