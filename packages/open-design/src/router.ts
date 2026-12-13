/**
 * Router for the Open Design proxy.
 *
 * One instance is mounted per web surface under {@link OPEN_DESIGN_PREFIX}. The
 * router answers only the exact paths and methods in {@link OPEN_DESIGN_ROUTES}:
 * anything off-prefix returns `null` (let the host server route it), unknown
 * paths return `404`, wrong methods return `405`.
 *
 * Security properties:
 * - Writes (`POST`, `DELETE`, and `GET /projects/:id?ensureDir`, which materializes
 *   a directory) are denied unless the host supplies `authorizeWrite`, which runs
 *   before any body or daemon work. Reads are open to the host surface.
 * - Inbound headers (cookies, authorization, origin, range) are never forwarded;
 *   the daemon client owns its token and connection settings.
 * - Daemon responses keep only `Content-Type` and `Content-Disposition`, plus
 *   `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. HTML/SVG
 *   previews and exports also get {@link PREVIEW_CSP}: `sandbox allow-scripts`
 *   first, then `connect-src`, `form-action`, `base-uri` and `object-src` denied.
 * - Errors are `{ error: { code, message } }` with bearer tokens redacted; raw
 *   daemon error bodies are never reflected.
 *
 * Two capability routes sit beside the table: `POST /projects/:id/preview-scope` mints a
 * short-lived, project-bound token (write-authorized like any other write), and
 * `GET /preview/:scope/<path>` serves that project's files read-only. The scope is the
 * authorization for the file route, because a sandboxed iframe sends no headers at all.
 */

import type { OpenDesignAction, OpenDesignErrorCode, OpenDesignMethod, OpenDesignRoute } from "./contract";
import {
	hasMediaConfirmation,
	isPromptTemplateSurface,
	MEDIA_CONFIRMATION_REQUIRED,
	OPEN_DESIGN_PREFIX,
	OPEN_DESIGN_ROUTES,
	type OpenDesignPreviewScope,
	previewScopeUrlPrefix,
} from "./contract";
import { OpenDesignClient, OpenDesignError, type OpenDesignRequest } from "./client";
import { isSafePreviewPath, PREVIEW_SCOPE_PATTERN, PreviewScopeStore } from "./preview-scope";
import { isSafeProjectId, JSON_BODY_LIMIT, redactPaths } from "./validation";

/** Claude Design ZIP uploads are capped at 100 MiB. */
const ZIP_BODY_LIMIT = 100 * 1024 * 1024;

/** A stuck daemon preview fetch must not hold the handler and its iframe forever. */
const PREVIEW_FILE_TIMEOUT_MS = 120_000;

/** Wall-clock gap allowed between request-body chunks; a stalled upload cannot hold a slot forever. */
const BODY_IDLE_TIMEOUT_MS = 30_000;

/** Actions that may return executable markup; they always get the sandbox CSP. */
const PREVIEW_ACTIONS: Partial<Record<OpenDesignAction, true>> = {
	filePreview: true,
	skillExample: true,
	designSystemPreview: true,
	designSystemShowcase: true,
	liveArtifactPreview: true,
};

/**
 * The one policy every browser-executed response carries. `sandbox allow-scripts` stays first and
 * never gains `allow-same-origin`: that would expose the host origin's storage to a preview. The
 * other directives mirror the daemon's own preview policy, so proxied markup cannot connect out,
 * submit forms or resolve a base/object URL.
 */
const PREVIEW_CSP = "sandbox allow-scripts; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";

/**
 * Static daemon routes that share a shape with a parameterized proxy route and
 * must not be reachable by treating the literal segment as an id.
 */
const RESERVED_PARAM_VALUES: Record<string, true> = {
	"plugin:events": true,
	"plugin:stats": true,
	"run:active-count": true,
};

// `text/plain` is the one browser-safelisted request type: accepting it would
// turn every write into a CSRF-simple request, so only declared JSON is read.
const JSON_CONTENT_TYPES: Record<string, true> = {
	"application/json": true,
	"text/json": true,
};

const ZIP_CONTENT_TYPES: Record<string, true> = {
	"application/zip": true,
	"application/x-zip": true,
	"application/x-zip-compressed": true,
	"application/octet-stream": true,
	"binary/octet-stream": true,
};

interface CompiledRoute {
	readonly action: OpenDesignAction;
	readonly method: OpenDesignMethod;
	readonly segments: readonly string[];
	readonly literal: boolean;
}

const COMPILED_ROUTES: readonly CompiledRoute[] = (
	Object.entries(OPEN_DESIGN_ROUTES) as Array<[OpenDesignAction, OpenDesignRoute]>
).map(([action, route]) => {
	const segments = route.path.split("/").slice(1);
	return {
		action,
		method: route.method,
		segments,
		literal: segments.every(segment => !segment.startsWith(":")),
	};
});

/** A host refusal that names extra response headers for the 403 the router answers with. */
export interface OpenDesignWriteRefusal {
	authorized: false;
	headers?: Readonly<Record<string, string>>;
}

export type OpenDesignWriteDecision = boolean | OpenDesignWriteRefusal;

export interface OpenDesignRouterOptions {
	/** Client used for daemon calls. A default {@link OpenDesignClient} is created when omitted. */
	client?: OpenDesignClient;
	/**
	 * Host-server authorization/CSRF gate for every write: `POST`, `DELETE`, and
	 * `GET /projects/:id?ensureDir` (which creates a directory). It runs before the
	 * request body is read. Omitting it denies every write. Only the literal `true`
	 * authorizes; a refusal may attach headers to the resulting 403.
	 */
	authorizeWrite?: (request: Request) => OpenDesignWriteDecision | Promise<OpenDesignWriteDecision>;
	/**
	 * Preview-scope store, replaced by hosts and tests that need their own lifetime or clock.
	 * Defaults to a fresh store with {@link PREVIEW_SCOPE_TTL_MS} and the built-in cap.
	 */
	previewScopes?: PreviewScopeStore;
	/**
	 * Owner key for a minted scope, derived from the request (the relay uses its bearer token). Revoking that
	 * owner with {@link PreviewScopeStore.revokeOwner} drops its scopes.
	 */
	scopeOwner?: (request: Request) => string | undefined;
	/** Diagnostic hook for swallowed router-internal and host-gate failures. */
	onError?: (error: unknown, request: Request) => void;
	/** Deadline for raw preview daemon calls; defaults to 120 s. SSE/export streams never use it. */
	previewTimeoutMs?: number;
	/** Maximum idle gap while reading a request body; defaults to 30 s. */
	bodyIdleTimeoutMs?: number;
}

/** Returns a response for requests under the Open Design prefix, `null` otherwise. */
export type OpenDesignRouter = (request: Request) => Promise<Response | null>;

export function createOpenDesignRouter(options: OpenDesignRouterOptions = {}): OpenDesignRouter {
	const client = options.client ?? new OpenDesignClient();
	const previewScopes = options.previewScopes ?? new PreviewScopeStore();

	return async (request: Request): Promise<Response | null> => {
		const url = new URL(request.url, "http://open-design.invalid");
		const pathname = url.pathname;
		if (pathname !== OPEN_DESIGN_PREFIX && !pathname.startsWith(`${OPEN_DESIGN_PREFIX}/`)) return null;

		// A bare abort after this route matched may have reached the daemon, so the catch needs the method.
		let routedMethod: string | undefined;

		try {
			const capability = await handlePreviewCapability(request, pathname, client, previewScopes, options);
			if (capability !== undefined) return capability;

			const segments = parsePath(pathname);
			const matches = segments ? matchRoutes(segments) : [];
			if (matches.length === 0 || isReservedStaticRoute(matches)) {
				return errorResponse(404, "NOT_FOUND", "Unknown Open Design route");
			}

			const method = request.method.toUpperCase();
			const candidates = matches.filter(match => match.route.method === method);
			if (candidates.length === 0) {
				const allow = [...new Set(matches.map(match => match.route.method))].sort().join(", ");
				return errorResponse(405, "BAD_REQUEST", "Method not allowed", { allow });
			}

			const { route, params } = candidates[0]!;
			routedMethod = method;
			// `ensureDir` is checked by presence, not truthiness: any value materializes a directory on the
			// daemon, so `?ensureDir=0` is still a write and a refused one must not reach the daemon.
			const isWrite =
				route.method === "POST" ||
				route.method === "DELETE" ||
				(route.action === "project" && url.searchParams.has("ensureDir"));
			if (isWrite) {
				const authorization = await authorizeWrite(options, request);
				if (!authorization.authorized) {
					return errorResponse(
						403,
						"FORBIDDEN",
						"Open Design writes require host authorization",
						authorization.headers,
					);
				}
			}

			const requestOptions = await buildRequestOptions(request, url, route, params, options);
			return finalizeResponse(await client.execute(route.action, requestOptions), route.action);
		} catch (error) {
			options.onError?.(error, request);
			return errorResponseFrom(error, routedMethod);
		}
	};
}

/**
 * Runs the host write gate. Only the literal `true` authorizes; an object refusal may name response
 * headers for the 403, letting a host distinguish its own refusal (such as a stale write token) from a
 * daemon refusal. A throwing gate is a header-less refusal, and a malformed header is skipped, so a host
 * bug can never turn the gate into a router failure.
 */
async function authorizeWrite(
	options: OpenDesignRouterOptions,
	request: Request,
): Promise<{ authorized: boolean; headers?: Record<string, string> }> {
	if (!options.authorizeWrite) return { authorized: false };
	let decision: OpenDesignWriteDecision;
	try {
		decision = await options.authorizeWrite(request);
	} catch (error) {
		options.onError?.(error, request);
		return { authorized: false };
	}
	if (decision === true) return { authorized: true };
	if (typeof decision !== "object" || decision === null || decision.authorized !== false) {
		return { authorized: false };
	}
	if (decision.headers === undefined) return { authorized: false };
	const headers = safeExtraHeaders(decision.headers);
	return Object.keys(headers).length === 0 ? { authorized: false } : { authorized: false, headers };
}

/**
 * Host-supplied response headers are allowlisted: framing (`content-length`,
 * `transfer-encoding`, `connection`) and credential headers (`set-cookie`) are
 * dropped, so a reflected refusal cannot desync a proxy or cache in front of the host.
 */
const EXTRA_HEADER_ALLOWED: Record<string, true> = {
	allow: true,
	"retry-after": true,
	"www-authenticate": true,
};

function safeExtraHeaders(source: Readonly<Record<string, string>> | undefined): Record<string, string> {
	if (source === undefined) return {};
	const validated = new Headers();
	for (const [name, value] of Object.entries(source)) {
		const lower = name.toLowerCase();
		if (EXTRA_HEADER_ALLOWED[lower] !== true && !lower.startsWith("x-")) continue;
		try {
			validated.set(lower, value);
		} catch {
			// A malformed host header must not turn its refusal into a router failure.
		}
	}
	const headers: Record<string, string> = {};
	validated.forEach((value, name) => {
		headers[name] = value;
	});
	return headers;
}

/**
 * Answer the two preview-capability routes, or `undefined` when the request is not one of them.
 *
 * `POST /projects/:id/preview-scope` is a write: the host's `authorizeWrite` runs before the body is
 * read. `GET /preview/:scope/<path>` needs no host authorization — the unguessable scope is the
 * capability, and a sandboxed iframe can send nothing else. Every resolution is bound to the
 * project the scope was minted for, so a scope can never reach another project's files.
 */
async function handlePreviewCapability(
	request: Request,
	pathname: string,
	client: OpenDesignClient,
	previewScopes: PreviewScopeStore,
	options: OpenDesignRouterOptions,
): Promise<Response | undefined> {
	const relative = pathname.slice(OPEN_DESIGN_PREFIX.length);
	const method = request.method.toUpperCase();

	if (relative.startsWith("/preview/")) {
		if (method !== "GET") {
			return errorResponse(405, "BAD_REQUEST", "Method not allowed", { allow: "GET" });
		}
		return serveScopedPreview(relative, client, previewScopes, request.signal, options.previewTimeoutMs);
	}

	const mint = /^\/projects\/([^/]+)\/preview-scope$/.exec(relative);
	if (!mint) return undefined;
	if (method !== "POST") {
		return errorResponse(405, "BAD_REQUEST", "Method not allowed", { allow: "POST" });
	}
	let projectId: string;
	try {
		projectId = decodeURIComponent(mint[1] ?? "");
	} catch {
		return errorResponse(400, "BAD_REQUEST", "Invalid project id");
	}
	if (!isSafeProjectId(projectId)) {
		return errorResponse(400, "BAD_REQUEST", "Invalid project id");
	}
	const authorization = await authorizeWrite(options, request);
	if (!authorization.authorized) {
		return errorResponse(403, "FORBIDDEN", "Open Design writes require host authorization", authorization.headers);
	}

	const body = await readJsonBody(request, options.bodyIdleTimeoutMs ?? BODY_IDLE_TIMEOUT_MS);
	const entry = previewEntry(body);
	const owner = options.scopeOwner?.(request);
	const { scope, expiresAt } = previewScopes.mint(projectId, owner === undefined || owner === "" ? undefined : owner);
	const minted: OpenDesignPreviewScope = {
		scope,
		url: `${OPEN_DESIGN_PREFIX}${previewScopeUrlPrefix(scope)}/${encodePrefixedPath(entry)}`,
		expiresAt,
	};
	return new Response(JSON.stringify(minted), {
		status: 200,
		headers: {
			"cache-control": "no-store",
			"content-type": "application/json; charset=utf-8",
			"x-content-type-options": "nosniff",
		},
	});
}

/** Default entry file for a minted scope and the only shape the body may take. */
const DEFAULT_PREVIEW_ENTRY = "index.html";

function previewEntry(body: unknown): string {
	if (body === undefined || body === null) return DEFAULT_PREVIEW_ENTRY;
	if (typeof body !== "object" || Array.isArray(body)) {
		throw new OpenDesignError("BAD_REQUEST", "preview-scope body must be a JSON object", 400);
	}
	const entry = (body as Record<string, unknown>).entry;
	if (entry === undefined) return DEFAULT_PREVIEW_ENTRY;
	if (typeof entry !== "string" || !isSafePreviewPath(entry)) {
		throw new OpenDesignError("BAD_REQUEST", "entry must be a project-relative file path", 400);
	}
	return entry;
}

/** Serve one project file through a live scope; unknown, expired or malformed scopes are a bare 404. */
async function serveScopedPreview(
	relative: string,
	client: OpenDesignClient,
	previewScopes: PreviewScopeStore,
	signal: AbortSignal,
	timeoutMs = PREVIEW_FILE_TIMEOUT_MS,
): Promise<Response> {
	const match = /^\/preview\/([^/]+)\/(.+)$/.exec(relative);
	const scope = match?.[1];
	const rawPath = match?.[2];
	if (!scope || !rawPath || !PREVIEW_SCOPE_PATTERN.test(scope)) return notFound();
	const bound = previewScopes.resolve(scope);
	if (!bound) return notFound();

	let path: string;
	try {
		path = rawPath.split("/").map(decodeURIComponent).join("/");
	} catch {
		return notFound();
	}
	if (!isSafePreviewPath(path)) return notFound();

	const encoded = path.replace(/[^/]+/g, encodeURIComponent);
	let response: Response;
	try {
		response = await client.send(`/api/projects/${encodeURIComponent(bound.projectId)}/raw/${encoded}`, {
			method: "GET",
			signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
		});
	} catch (error) {
		if (error instanceof OpenDesignError && (error.status === 404 || error.status === 400)) return notFound();
		if (error instanceof OpenDesignError && error.code === "TIMEOUT" && !signal.aborted) {
			return errorResponse(504, "TIMEOUT", "Open Design preview file timed out");
		}
		throw error;
	}
	return withPreviewFileHeaders(response);
}

/** Headers every scope-served file carries: sandboxed markup, no caching, no referrer, no sniffing. */
function withPreviewFileHeaders(response: Response): Response {
	const headers = new Headers();
	const contentType = response.headers.get("content-type");
	if (contentType) headers.set("content-type", contentType);
	headers.set("cache-control", "no-store");
	headers.set("x-content-type-options", "nosniff");
	headers.set("referrer-policy", "no-referrer");
	// Unconditional: a scope URL may be opened top-level, so every file it serves is sandboxed, not just the
	// markup types the pinned daemon happens to use today.
	headers.set("content-security-policy", PREVIEW_CSP);
	const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body;
	return new Response(body, { status: 200, headers });
}

/** Percent-encode each segment of a project-relative path, keeping `/` as the separator. */
function encodePrefixedPath(path: string): string {
	return path.replace(/[^/]+/g, encodeURIComponent);
}

/** Markup a browser executes or renders as a document: the types that need the sandbox CSP. */
function isRenderableMarkup(contentType: string): boolean {
	const essence = contentType.toLowerCase();
	return (
		essence.startsWith("text/html") ||
		essence.startsWith("application/xhtml+xml") ||
		essence.startsWith("image/svg+xml") ||
		essence.startsWith("application/xml") ||
		essence.startsWith("text/xml")
	);
}

/** A bare 404: an unknown or expired scope must not confirm that anything exists. */
function notFound(): Response {
	return new Response("Not Found", {
		status: 404,
		headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
	});
}

/**
 * Splits the post-prefix path into decoded segments. Decoding happens once per
 * raw segment, so an encoded separator such as `nested%2Findex.html` becomes a
 * nested `:name` value. Traversal pieces, backslashes, NUL and double encoding
 * are refused everywhere.
 */
function parsePath(pathname: string): string[] | null {
	const relative = pathname.slice(OPEN_DESIGN_PREFIX.length);
	if (!relative.startsWith("/")) return null;
	const segments: string[] = [];
	for (const raw of relative.slice(1).split("/")) {
		if (raw === "") return null;
		let decoded = "";
		try {
			decoded = decodeURIComponent(raw);
		} catch {
			// Rejected below as an empty segment.
		}
		if (
			decoded === "" ||
			decoded.includes("\0") ||
			decoded.includes("\\") ||
			/%[0-9a-f]{2}/i.test(decoded) ||
			decoded.split("/").some(piece => piece === "" || piece === "." || piece === "..")
		) {
			throw new OpenDesignError("BAD_REQUEST", "Invalid path segment", 400);
		}
		segments.push(decoded);
	}
	return segments;
}

interface PathMatch {
	readonly route: CompiledRoute;
	readonly params: Readonly<Record<string, string>>;
}

function matchRoutes(segments: readonly string[]): PathMatch[] {
	const matches: PathMatch[] = [];
	for (const route of COMPILED_ROUTES) {
		const params = matchSegments(route, segments);
		if (params) matches.push({ route, params });
	}
	// A literal route beats a parameterized reading of the same path even when
	// only the parameterized route supports the method.
	const literal = matches.filter(match => match.route.literal);
	return literal.length > 0 ? literal : matches;
}

function matchSegments(route: CompiledRoute, segments: readonly string[]): Record<string, string> | null {
	if (route.segments.length !== segments.length) return null;
	const params: Record<string, string> = {};
	for (let index = 0; index < route.segments.length; index++) {
		const pattern = route.segments[index];
		const value = segments[index];
		if (pattern === undefined || value === undefined) return null;
		if (!pattern.startsWith(":")) {
			if (pattern !== value) return null;
			continue;
		}
		const key = pattern.slice(1);
		// Encoded separators are valid only for the file-preview `:name`.
		if (key !== "name" && value.includes("/")) {
			throw new OpenDesignError("BAD_REQUEST", "Invalid path segment", 400);
		}
		params[key] = value;
	}
	return params;
}

function isReservedStaticRoute(matches: readonly PathMatch[]): boolean {
	for (const { route, params } of matches) {
		for (const value of Object.values(params)) {
			// Express-style daemon routes match case-insensitively.
			if (RESERVED_PARAM_VALUES[`${route.action}:${value.toLowerCase()}`] === true) return true;
		}
	}
	return false;
}

async function buildRequestOptions(
	request: Request,
	url: URL,
	route: CompiledRoute,
	params: Readonly<Record<string, string>>,
	routerOptions: OpenDesignRouterOptions,
): Promise<OpenDesignRequest> {
	// Raw preview actions otherwise have no client cutoff. SSE and export streams keep only the caller's signal.
	const signal =
		PREVIEW_ACTIONS[route.action] === true
			? AbortSignal.any([
					request.signal,
					AbortSignal.timeout(routerOptions.previewTimeoutMs ?? PREVIEW_FILE_TIMEOUT_MS),
				])
			: request.signal;
	const options: OpenDesignRequest = { signal };
	const id = params.id;
	if (id !== undefined) options.id = id;
	const name = params.name;
	if (name !== undefined) options.name = name;
	const surface = params.surface;
	if (surface !== undefined) {
		if (!isPromptTemplateSurface(surface)) {
			throw new OpenDesignError("BAD_REQUEST", "Prompt-template surface must be image or video", 400);
		}
		options.surface = surface;
	}

	const query: Record<string, string> = {};
	url.searchParams.forEach((value, key) => {
		query[key] = value;
	});
	if (Object.keys(query).length > 0) options.query = query;

	const lastEventId = request.headers.get("last-event-id");
	if (lastEventId) options.lastEventId = lastEventId;

	if (route.method !== "POST") return options;
	const body =
		route.action === "importClaudeDesign"
			? await readZipBody(request, routerOptions.bodyIdleTimeoutMs ?? BODY_IDLE_TIMEOUT_MS)
			: await readJsonBody(request, routerOptions.bodyIdleTimeoutMs ?? BODY_IDLE_TIMEOUT_MS);
	if (route.action === "generateMedia" && !hasMediaConfirmation(body)) {
		throw new OpenDesignError("BAD_REQUEST", MEDIA_CONFIRMATION_REQUIRED, 400);
	}
	if (body !== undefined) options.body = body;
	return options;
}

async function readJsonBody(request: Request, idleTimeoutMs: number): Promise<unknown> {
	const { bytes, chunks, total } = await readBody(request, JSON_BODY_LIMIT, idleTimeoutMs);
	if (total === 0) return undefined;

	const contentType = (request.headers.get("content-type") ?? "").toLowerCase().split(";", 1)[0]?.trim() ?? "";
	if (contentType !== "" && JSON_CONTENT_TYPES[contentType] !== true && !contentType.endsWith("+json")) {
		throw new OpenDesignError("BAD_REQUEST", "Expected a JSON request body", 415);
	}

	let text: string;
	try {
		if (bytes !== undefined) {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} else {
			const decoder = new TextDecoder("utf-8", { fatal: true });
			text = "";
			for (const chunk of chunks) text += decoder.decode(chunk, { stream: true });
			text += decoder.decode();
		}
	} catch {
		throw new OpenDesignError("BAD_REQUEST", "Request body is not valid UTF-8", 400);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new OpenDesignError("BAD_REQUEST", "Invalid JSON request body", 400);
	}
}

async function readZipBody(request: Request, idleTimeoutMs: number): Promise<Blob> {
	const contentType = (request.headers.get("content-type") ?? "").toLowerCase().split(";", 1)[0]?.trim() ?? "";
	if (contentType !== "" && ZIP_CONTENT_TYPES[contentType] !== true) {
		throw new OpenDesignError("BAD_REQUEST", "Expected a ZIP request body", 415);
	}
	const { bytes, chunks, total } = await readBody(request, ZIP_BODY_LIMIT, idleTimeoutMs);
	if (total === 0) {
		throw new OpenDesignError("BAD_REQUEST", "Claude Design ZIP file required", 400);
	}
	// One File over the received chunks: no contiguous copy of a 100 MiB upload.
	return new File(bytes === undefined ? chunks : [bytes], "claude-design.zip", { type: "application/zip" });
}

interface ReadBodyResult {
	/** Fully filled pre-allocation when Content-Length was accurate; undefined otherwise. */
	bytes: Uint8Array | undefined;
	/** Every received chunk in order; the ZIP path consumes these without a contiguous copy. */
	chunks: Uint8Array[];
	total: number;
}

/** Reads a request body with a hard byte cap and an idle deadline; Content-Length is checked first. */
async function readBody(request: Request, limit: number, idleTimeoutMs: number): Promise<ReadBodyResult> {
	const declared = request.headers.get("content-length");
	const declaredLength = declared === null ? Number.NaN : Number(declared);
	if (Number.isFinite(declaredLength) && declaredLength > limit) {
		throw new OpenDesignError("BAD_REQUEST", `Request body exceeds ${Math.round(limit / 1024 / 1024)} MiB`, 413);
	}

	const reader = request.body?.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = Number.isFinite(declaredLength) && declaredLength > 0 ? new Uint8Array(declaredLength) : undefined;
	let total = 0;
	if (reader !== undefined) {
		try {
			for (;;) {
				const { promise: timeout, reject } = Promise.withResolvers<never>();
				const idle = setTimeout(
					() => reject(new OpenDesignError("TIMEOUT", "Request body read timed out", 408)),
					idleTimeoutMs,
				);
				try {
					const read = reader.read();
					// A post-timeout stream rejection still has a handler after the race has settled.
					read.catch(() => {});
					const chunk = await Promise.race([read, timeout]);
					if (chunk.done) break;
					const value = chunk.value;
					const start = total;
					total += value.byteLength;
					if (total > limit) {
						throw new OpenDesignError(
							"BAD_REQUEST",
							`Request body exceeds ${Math.round(limit / 1024 / 1024)} MiB`,
							413,
						);
					}
					if (bytes !== undefined) {
						if (total <= bytes.byteLength) {
							bytes.set(value, start);
						} else {
							// Content-Length lied downward: retain the filled prefix and collect the remainder.
							chunks.push(bytes.subarray(0, start));
							bytes = undefined;
							chunks.push(value);
						}
					} else {
						chunks.push(value);
					}
				} finally {
					clearTimeout(idle);
				}
			}
		} catch (error) {
			await reader.cancel().catch(() => {});
			if (request.signal.aborted) {
				throw new OpenDesignError("TIMEOUT", "Request body read was aborted", 408);
			}
			throw error;
		}
	}

	if (bytes !== undefined) {
		if (total === bytes.byteLength) return { bytes, chunks: [], total };
		return { bytes: undefined, chunks: [bytes.subarray(0, total)], total };
	}
	return { bytes: undefined, chunks, total };
}

/**
 * Re-emits a daemon response with an allowlisted header set. Status and body
 * stream are preserved; the client has already turned redirects and non-ok
 * statuses into typed errors.
 */
function finalizeResponse(response: Response, action: OpenDesignAction): Response {
	const headers = new Headers();
	const contentType = response.headers.get("content-type");
	if (contentType) headers.set("content-type", contentType);
	const contentDisposition = response.headers.get("content-disposition");
	if (contentDisposition) headers.set("content-disposition", contentDisposition);
	headers.set("cache-control", "no-store");
	headers.set("x-content-type-options", "nosniff");
	// Previews and exports can be opened top-level in a browser, so they always carry the sandbox CSP; the
	// daemon's content type only decides the rest of the headers, never whether it is safe to execute.
	if (PREVIEW_ACTIONS[action] === true || action === "exportProject") {
		headers.set("content-security-policy", PREVIEW_CSP);
	} else if (contentType !== null && isRenderableMarkup(contentType)) {
		headers.set("content-security-policy", PREVIEW_CSP);
	}
	const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body;
	return new Response(body, { status: response.status, headers });
}

function errorResponseFrom(error: unknown, routedMethod: string | undefined): Response {
	if (error instanceof OpenDesignError) {
		const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
		return errorResponse(status, error.code, error.message, undefined, error.outcomeUnknown === true);
	}
	const name = (error as { name?: unknown } | null)?.name;
	if (name === "AbortError" || name === "TimeoutError") {
		const outcomeUnknown = routedMethod !== undefined && routedMethod !== "GET" && routedMethod !== "HEAD";
		return errorResponse(408, "TIMEOUT", "Open Design request was aborted", undefined, outcomeUnknown);
	}
	return errorResponse(502, "DAEMON_ERROR", "Open Design proxy request failed");
}

function errorResponse(
	status: number,
	code: OpenDesignErrorCode,
	message: string,
	extraHeaders?: Record<string, string>,
	outcomeUnknown = false,
): Response {
	const headers = new Headers({
		"cache-control": "no-store",
		"content-type": "application/json; charset=utf-8",
		"x-content-type-options": "nosniff",
	});
	for (const [name, value] of Object.entries(safeExtraHeaders(extraHeaders))) headers.set(name, value);
	const body = { code, message: sanitizeMessage(message), ...(outcomeUnknown ? { outcomeUnknown: true } : {}) };
	return new Response(JSON.stringify({ error: body }), { status, headers });
}

/**
 * Browser-facing error text: no bearer, no filesystem layout, no daemon internals.
 *
 * The daemon's own messages embed absolute paths (`ENOENT: …, open '/home/u/project/x'`), which would tell a
 * remote dashboard reader about this machine. Errors keep their code and a short sentence; the full text
 * stays in server-side logs and in the agent tool, where the reader already has local access.
 */
function sanitizeMessage(message: string): string {
	let cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
	cleaned = redactPaths(cleaned).replace(/\s+/g, " ").trim();
	if (cleaned.length === 0) return "Open Design request failed";
	return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}
