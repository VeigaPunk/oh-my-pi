/**
 * Browser client for omp's Open Design proxy. Browser code never calls the
 * Open Design daemon directly; every call targets a host server that mounts
 * `createOpenDesignRouter` under {@link OPEN_DESIGN_PREFIX}.
 */

import {
	hasMediaConfirmation,
	isPromptTemplateSurface,
	isStreamAction,
	MEDIA_CONFIRMATION_REQUIRED,
	OPEN_DESIGN_PREFIX,
	OPEN_DESIGN_PREVIEW_SEGMENT,
	OPEN_DESIGN_ROUTES,
	type OpenDesignAction,
	type OpenDesignCallArgs,
	type OpenDesignErrorCode,
	type OpenDesignPreviewScope,
	type OpenDesignResponses,
	PROVIDER_PAYMENT_REQUIRED,
	previewScopePath,
} from "./contract";
import { isSafePreviewPath, PREVIEW_SCOPE_PATTERN } from "./preview-scope";
import { isRecord } from "./validation";

/** Fetch shape accepted by the client, injected for browsers and tests. */
export type OpenDesignBrowserFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface OpenDesignBrowserClientOptions {
	/** Proxy base URL including the prefix. Defaults to {@link OPEN_DESIGN_PREFIX}. */
	baseUrl?: string;
	/** Transport; defaults to `globalThis.fetch`. */
	fetch?: OpenDesignBrowserFetch;
	/** Bound on the decoded text of a successful JSON body (64 MiB by default); longer bodies truncate. */
	bodyTextLimit?: number;
	/** Bound on the decoded text of an error body (64 KiB by default); longer bodies truncate. */
	errorBodyLimit?: number;
}

export interface OpenDesignRequestOptions {
	/** Value for a `:id` route parameter. */
	id?: string;
	/** Value for the `:name` route parameter of `filePreview`. */
	name?: string;
	/** Value for the `:surface` route parameter of `promptTemplate`: `image` or `video`. */
	surface?: string;
	/** Query string parameters appended after the route path. */
	query?: Record<string, string>;
	/** JSON-serializable body, or a `Blob`/`File` for uploads. */
	body?: unknown;
	/** Aborts the fetch (and, for `events`, the open stream). */
	signal?: AbortSignal;
}

/** One decoded server-sent event from a run event stream. */
export interface OpenDesignServerSentEvent {
	event: string;
	data: string;
	id?: string;
}

export class OpenDesignBrowserError extends Error {
	readonly code: OpenDesignErrorCode;
	/** HTTP status; `0` when no response was produced. */
	readonly status: number;
	readonly action?: OpenDesignAction;
	/** A non-idempotent write may have committed before its response was lost; do not blindly retry it. */
	readonly outcomeUnknown?: boolean;
	/** Parsed error payload, or the truncated response text. */
	readonly detail?: unknown;

	constructor(
		message: string,
		options: {
			code: OpenDesignErrorCode;
			status?: number;
			action?: OpenDesignAction;
			outcomeUnknown?: boolean;
			detail?: unknown;
			cause?: unknown;
		},
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "OpenDesignBrowserError";
		this.code = options.code;
		this.status = options.status ?? 0;
		this.action = options.action;
		if (options.outcomeUnknown === true) this.outcomeUnknown = true;
		this.detail = options.detail;
	}
}

export interface OpenDesignBrowserClientCore {
	/** Typed proxy call; preview/export/stream actions resolve to a raw `Response`. */
	request<K extends OpenDesignAction>(
		action: K,
		...args: OpenDesignCallArgs<K, OpenDesignRequestOptions>
	): Promise<OpenDesignResponses[K]>;
	/** Build the URL a call would use, without fetching it. */
	url(action: OpenDesignAction, options?: OpenDesignRequestOptions): string;
	/** Consume `GET /runs/:id/events` as decoded server-sent events. */
	events(id: string, signal?: AbortSignal): AsyncGenerator<OpenDesignServerSentEvent, void, undefined>;
	/**
	 * Mint a project preview capability. Use the returned `url` as a sandboxed `<iframe src>`: its
	 * pages and sibling assets load without a header, and the scope dies on its own.
	 */
	createPreviewScope(projectId: string, entry?: string, signal?: AbortSignal): Promise<OpenDesignPreviewScope>;
	/** Address one file under a live scope; `path` is project-relative ("styles.css", "img/logo.png"). */
	previewScopeUrl(scope: string, path?: string): string;
}

/** Generic transport plus one method per route action. */
export type OpenDesignBrowserClient = OpenDesignBrowserClientCore & {
	[K in OpenDesignAction]: (
		...args: OpenDesignCallArgs<K, OpenDesignRequestOptions>
	) => Promise<OpenDesignResponses[K]>;
};

/** Actions whose response is a raw `Response` rather than JSON. */
const RAW_RESPONSE_ACTIONS: Partial<Record<OpenDesignAction, true>> = {
	filePreview: true,
	designSystemPreview: true,
	designSystemShowcase: true,
	skillExample: true,
	liveArtifactPreview: true,
	exportProject: true,
	runEvents: true,
	installPlugin: true,
};

/** A daemon SSE line or event may not grow without bound in browser memory. */
const SSE_BUFFER_LIMIT = 1024 * 1024;

/** A successful JSON body decodes at most this many characters into browser memory. */
const DEFAULT_BODY_TEXT_LIMIT = 64 * 1024 * 1024;

/** Error bodies decode at most this many characters; only their first 300 reach the message. */
const DEFAULT_ERROR_BODY_LIMIT = 64 * 1024;

/** Whether an action resolves to a raw `Response` on both sides of the proxy. */
export function isRawResponse(action: OpenDesignAction): boolean {
	return RAW_RESPONSE_ACTIONS[action] === true;
}

const PATH_PARAMETER = /:([A-Za-z][A-Za-z0-9_]*)/g;

/** Create a client for one mounted proxy prefix. */
export function createOpenDesignBrowserClient(options: OpenDesignBrowserClientOptions = {}): OpenDesignBrowserClient {
	const baseUrl = normalizeBaseUrl(options.baseUrl ?? OPEN_DESIGN_PREFIX);
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const bodyTextLimit = options.bodyTextLimit ?? DEFAULT_BODY_TEXT_LIMIT;
	const errorBodyLimit = options.errorBodyLimit ?? DEFAULT_ERROR_BODY_LIMIT;

	const url = (action: OpenDesignAction, requestOptions: OpenDesignRequestOptions = {}): string =>
		buildUrl(baseUrl, action, requestOptions);

	const request = async <K extends OpenDesignAction>(
		action: K,
		requestOptions: OpenDesignRequestOptions = {},
	): Promise<OpenDesignResponses[K]> => {
		// buildUrl rejects unknown actions and missing/invalid path parameters.
		const target = buildUrl(baseUrl, action, requestOptions);
		const route = OPEN_DESIGN_ROUTES[action];
		if (action === "generateMedia" && !hasMediaConfirmation(requestOptions.body)) {
			throw new OpenDesignBrowserError(MEDIA_CONFIRMATION_REQUIRED, { code: "BAD_REQUEST", status: 400, action });
		}
		const serialized = serializeBody(requestOptions.body);
		const headers: Record<string, string> = {};
		if (isStreamAction(action)) headers.Accept = "text/event-stream";
		if (serialized.contentType) headers["Content-Type"] = serialized.contentType;

		const init: RequestInit = { method: route.method, headers };
		if (serialized.body !== undefined) init.body = serialized.body;
		if (requestOptions.signal) init.signal = requestOptions.signal;

		let response: Response;
		try {
			response = await fetchImpl(target, init);
		} catch (error) {
			if (isAbortError(error) || requestOptions.signal?.aborted) throw error;
			throw new OpenDesignBrowserError(`Open Design ${action} request failed`, {
				code: "UNREACHABLE",
				action,
				cause: error,
			});
		}

		if (!response.ok) throw await createHttpError(response, action, errorBodyLimit);
		if (isRawResponse(action)) return response as OpenDesignResponses[K];

		let payload: unknown;
		try {
			payload = JSON.parse(await readTextAtMost(response, bodyTextLimit));
		} catch (error) {
			if (isAbortError(error) || requestOptions.signal?.aborted) {
				throw new OpenDesignBrowserError(`Open Design ${action} response was aborted`, {
					code: "TIMEOUT",
					status: 408,
					action,
					cause: error,
				});
			}
			throw new OpenDesignBrowserError(`Open Design returned invalid JSON for ${action}`, {
				code: "INVALID_RESPONSE",
				status: response.status,
				action,
				cause: error,
			});
		}
		if (!isRecord(payload)) {
			throw new OpenDesignBrowserError(`Open Design returned a non-object body for ${action}`, {
				code: "INVALID_RESPONSE",
				status: response.status,
				action,
			});
		}
		return payload as unknown as OpenDesignResponses[K];
	};

	const events = async function* (
		id: string,
		signal?: AbortSignal,
	): AsyncGenerator<OpenDesignServerSentEvent, void, undefined> {
		yield* readOpenDesignEvents(await request("runEvents", { id, signal }));
	};

	const previewScopeUrl = (scope: string, path = "index.html"): string => {
		if (!PREVIEW_SCOPE_PATTERN.test(scope)) {
			throw new OpenDesignBrowserError("Open Design preview scope id is malformed", { code: "BAD_REQUEST" });
		}
		if (!isSafePreviewPath(path)) {
			throw new OpenDesignBrowserError("Open Design preview path must be project-relative", {
				code: "BAD_REQUEST",
			});
		}
		return `${baseUrl}/${OPEN_DESIGN_PREVIEW_SEGMENT}/${scope}/${path.replace(/[^/]+/g, encodeURIComponent)}`;
	};

	const createPreviewScope = async (
		projectId: string,
		entry?: string,
		signal?: AbortSignal,
	): Promise<OpenDesignPreviewScope> => {
		if (projectId.length === 0) {
			throw new OpenDesignBrowserError("Open Design preview scope requires a project id", {
				code: "BAD_REQUEST",
			});
		}
		const init: RequestInit = { method: "POST" };
		if (entry !== undefined) {
			init.headers = { "Content-Type": "application/json" };
			init.body = JSON.stringify({ entry });
		}
		if (signal) init.signal = signal;
		let response: Response;
		try {
			response = await fetchImpl(`${baseUrl}${previewScopePath(projectId)}`, init);
		} catch (error) {
			if (isAbortError(error) || signal?.aborted) throw error;
			throw new OpenDesignBrowserError("Open Design preview scope request failed", {
				code: "UNREACHABLE",
				cause: error,
			});
		}
		if (!response.ok) throw await createHttpError(response, undefined, errorBodyLimit);
		let payload: unknown;
		try {
			payload = JSON.parse(await readTextAtMost(response, bodyTextLimit));
		} catch (error) {
			throw new OpenDesignBrowserError("Open Design returned an invalid preview scope", {
				code: "INVALID_RESPONSE",
				status: response.status,
				cause: error,
			});
		}
		if (!isPreviewScopePayload(payload, baseUrl)) {
			throw new OpenDesignBrowserError("Open Design returned an invalid preview scope", {
				code: "INVALID_RESPONSE",
				status: response.status,
			});
		}
		return payload;
	};

	const actions = Object.fromEntries(
		(Object.keys(OPEN_DESIGN_ROUTES) as OpenDesignAction[]).map(action => [
			action,
			(requestOptions?: OpenDesignRequestOptions) => request(action, requestOptions),
		]),
	);
	return { request, url, events, createPreviewScope, previewScopeUrl, ...actions } as OpenDesignBrowserClient;
}

/** Decode one SSE response body (run events, plugin install progress). */
export async function* readOpenDesignEvents(
	response: Response,
): AsyncGenerator<OpenDesignServerSentEvent, void, undefined> {
	if (!response.ok) throw await createHttpError(response);
	if (!response.body) {
		throw new OpenDesignBrowserError("Open Design event stream has no body", {
			code: "INVALID_RESPONSE",
			status: response.status,
		});
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let eventName = "";
	let data = "";
	let eventId: string | undefined;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (value) {
				buffer += decoder.decode(value, { stream: true });
				if (buffer.length > SSE_BUFFER_LIMIT) {
					throw new OpenDesignBrowserError("Open Design event stream sent an oversized line", {
						code: "INVALID_RESPONSE",
						status: response.status,
					});
				}
			}
			if (done) buffer += decoder.decode();

			for (;;) {
				const cr = buffer.indexOf("\r");
				const lf = buffer.indexOf("\n");
				let end: number;
				let skip: number;
				if (lf !== -1 && (cr === -1 || lf < cr)) {
					end = lf;
					skip = 1;
				} else if (cr !== -1) {
					// A chunk may split CRLF; wait for the next chunk.
					if (!done && cr === buffer.length - 1) break;
					end = cr;
					skip = buffer.charCodeAt(cr + 1) === 10 ? 2 : 1;
				} else {
					break;
				}

				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + skip);

				if (line === "") {
					if (data.length > 0) {
						yield {
							event: eventName || "message",
							data: data.slice(0, -1),
							...(eventId === undefined ? {} : { id: eventId }),
						};
					}
					data = "";
					eventName = "";
					eventId = undefined;
					continue;
				}
				if (line.startsWith(":")) continue;

				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				let fieldValue = colon === -1 ? "" : line.slice(colon + 1);
				if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);

				switch (field) {
					case "event":
						eventName = fieldValue;
						break;
					case "data":
						data += `${fieldValue}\n`;
						if (data.length > SSE_BUFFER_LIMIT) {
							throw new OpenDesignBrowserError("Open Design event stream sent an oversized event", {
								code: "INVALID_RESPONSE",
								status: response.status,
							});
						}
						break;
					case "id":
						if (!fieldValue.includes("\0")) eventId = fieldValue;
						break;
					default:
						// `retry` and unknown fields are ignored, per the SSE spec.
						break;
				}
			}

			if (done) break;
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// The server may already have closed the stream.
		}
		reader.releaseLock();
	}
}

function normalizeBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim();
	if (trimmed.includes("?") || trimmed.includes("#")) {
		throw new OpenDesignBrowserError("Open Design base URL must not contain a query or fragment", {
			code: "BAD_REQUEST",
		});
	}
	const normalized = trimmed.replace(/\/+$/, "");
	if (
		normalized.length === 0 ||
		normalized.startsWith("//") ||
		(!normalized.startsWith("/") && !/^https?:\/\//.test(normalized))
	) {
		throw new OpenDesignBrowserError("Open Design base URL must be root-relative or absolute http(s)", {
			code: "BAD_REQUEST",
		});
	}
	return normalized;
}

function buildUrl(baseUrl: string, action: OpenDesignAction, options: OpenDesignRequestOptions): string {
	const route = OPEN_DESIGN_ROUTES[action];
	if (!route) {
		throw new OpenDesignBrowserError(`Unknown Open Design action: ${String(action)}`, {
			code: "BAD_REQUEST",
			action,
		});
	}

	const path = route.path.replace(PATH_PARAMETER, (_match, parameter: string) => {
		const value =
			parameter === "id"
				? options.id
				: parameter === "name"
					? options.name
					: parameter === "surface"
						? options.surface
						: undefined;
		if (value === undefined || value.length === 0 || value === "." || value === "..") {
			throw new OpenDesignBrowserError(`Open Design action ${action} requires a valid ${parameter}`, {
				code: "BAD_REQUEST",
				action,
			});
		}
		if (parameter === "surface" && !isPromptTemplateSurface(value)) {
			throw new OpenDesignBrowserError(`Open Design action ${action} requires surface image or video`, {
				code: "BAD_REQUEST",
				action,
			});
		}
		// encodeURIComponent keeps slashes in nested file names escaped (%2F),
		// so they stay inside the single `:name` route segment.
		return encodeURIComponent(value);
	});

	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(options.query ?? {})) {
		if (value !== undefined) query.append(key, value);
	}
	const serializedQuery = query.toString();
	return `${baseUrl}${path}${serializedQuery ? `?${serializedQuery}` : ""}`;
}

interface SerializedBody {
	body: RequestInit["body"];
	contentType?: string;
}

/** JSON-encode plain bodies; pass uploads through with their own content type. */
function serializeBody(body: unknown): SerializedBody {
	if (body === undefined || body === null) return { body: undefined };
	if (body instanceof Blob) return { body, contentType: body.type || undefined };
	try {
		const json = JSON.stringify(body);
		return json === undefined ? { body: undefined } : { body: json, contentType: "application/json" };
	} catch (error) {
		throw new OpenDesignBrowserError("Open Design request body is not JSON-serializable", {
			code: "BAD_REQUEST",
			cause: error,
		});
	}
}

/**
 * Decode a response body, stopping at `limit` characters. Reaching the cap truncates the text and
 * cancels the reader instead of throwing, so an oversized body fails later as invalid JSON.
 */
async function readTextAtMost(response: Response, limit: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (text.length < limit) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			text += decoder.decode(value, { stream: true });
		}
		text = text.slice(0, limit);
		try {
			await reader.cancel();
		} catch {
			// The stream may already be closed or errored.
		}
		return text;
	} finally {
		reader.releaseLock();
	}
}

async function createHttpError(
	response: Response,
	action?: OpenDesignAction,
	errorBodyLimit = DEFAULT_ERROR_BODY_LIMIT,
): Promise<OpenDesignBrowserError> {
	let text = "";
	try {
		text = await readTextAtMost(response, errorBodyLimit);
	} catch {
		// The body may be gone; the status still identifies the failure.
	}

	let payload: unknown;
	if (text) {
		try {
			payload = JSON.parse(text);
		} catch {
			// Non-JSON error body; fall back to the text below.
		}
	}

	const statusText = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
	const trimmed = text.trim();
	const fields = proxyErrorFields(payload);
	const message = fields.message ?? (payload === undefined && trimmed ? trimmed.slice(0, 300) : statusText);

	return new OpenDesignBrowserError(`Open Design ${action ?? "preview scope"} failed: ${message}`, {
		code: errorCode(response.status, fields.code),
		status: response.status,
		action,
		outcomeUnknown: fields.outcomeUnknown,
		detail: payload !== undefined ? payload : trimmed || undefined,
	});
}

interface ProxyErrorFields {
	code: unknown;
	message?: string;
	outcomeUnknown?: boolean;
}

/** Read both `{ code, message }` and `{ error: { code, message } }` proxy errors. */
function proxyErrorFields(payload: unknown): ProxyErrorFields {
	if (typeof payload === "string") return { code: undefined, message: payload || undefined };
	if (typeof payload !== "object" || payload === null) return { code: undefined };
	// JSON.parse output at the transport boundary; every field stays unknown.
	const record: Record<string, unknown> = payload as Record<string, unknown>;
	const error = record.error;
	if (typeof error === "object" && error !== null) {
		const nested: Record<string, unknown> = error as Record<string, unknown>;
		const message = nested.message;
		return {
			code: nested.code ?? record.code,
			message: typeof message === "string" && message ? message : undefined,
			outcomeUnknown: nested.outcomeUnknown === true || record.outcomeUnknown === true,
		};
	}
	const message = typeof error === "string" ? error : record.message;
	return {
		code: record.code,
		message: typeof message === "string" && message ? message : undefined,
		outcomeUnknown: record.outcomeUnknown === true,
	};
}

/** Prefer the proxy's structured error code, then fall back to the HTTP status. */
function errorCode(status: number, serverCode: unknown): OpenDesignErrorCode {
	switch (serverCode) {
		case "UNREACHABLE":
		case "TIMEOUT":
		case "BAD_REQUEST":
		case "UNAUTHORIZED":
		case "FORBIDDEN":
		case "NOT_FOUND":
		case "DAEMON_ERROR":
		case "INVALID_RESPONSE":
		case "PAYMENT_REQUIRED":
			return serverCode;
		case PROVIDER_PAYMENT_REQUIRED:
			return "PAYMENT_REQUIRED";
		default:
			break;
	}

	switch (status) {
		case 400:
			return "BAD_REQUEST";
		case 401:
			return "UNAUTHORIZED";
		case 402:
			return "PAYMENT_REQUIRED";
		case 403:
			return "FORBIDDEN";
		case 404:
			return "NOT_FOUND";
		case 408:
		case 504:
			return "TIMEOUT";
		case 502:
		case 503:
			return "UNREACHABLE";
		default:
			return "DAEMON_ERROR";
	}
}

function isAbortError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("name" in error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}

/** A minted scope must stay under this proxy's preview prefix before it reaches an iframe src. */
function isPreviewScopePayload(value: unknown, baseUrl: string): value is OpenDesignPreviewScope {
	if (value === null || typeof value !== "object") return false;
	const record: Record<string, unknown> = value as Record<string, unknown>;
	const relativePrefix = `${OPEN_DESIGN_PREFIX}/${OPEN_DESIGN_PREVIEW_SEGMENT}/${record.scope}/`;
	const proxyPrefix = `${baseUrl}/${OPEN_DESIGN_PREVIEW_SEGMENT}/${record.scope}/`;
	return (
		typeof record.scope === "string" &&
		PREVIEW_SCOPE_PATTERN.test(record.scope) &&
		typeof record.url === "string" &&
		(record.url.startsWith(relativePrefix) || record.url.startsWith(proxyPrefix)) &&
		typeof record.expiresAt === "number" &&
		Number.isFinite(record.expiresAt)
	);
}
