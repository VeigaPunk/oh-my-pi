/**
 * Clip and brand-extraction adapter for the Open Design proxy.
 *
 * The pinned daemon has no single "clip" route, so the proxy composes one from
 * ordinary endpoints:
 *
 *   POST /clip             → project create (or reuse) + multipart files:
 *                            `POST /api/projects`,
 *                            `GET /api/projects/:id`,
 *                            `GET /api/projects/:id/files`,
 *                            `POST /api/projects/:id/files` (`file` + `name`).
 *                            With `target.asBrand` the same body runs the brand
 *                            pipeline instead.
 *   POST /brands/extract   → brand pipeline (`POST /api/brands`, then
 *                            `POST /api/brands/:id/extract-from-html` when
 *                            rendered `html` is supplied).
 *
 * Upstream sources (OD `nexu-io/open-design@5898d2fe`):
 *   - `apps/daemon/src/routes/project/index.ts` — project create/detail and the
 *     project file upload route (multipart field `file`, optional `name`).
 *   - `apps/daemon/src/brand-routes.ts` — `POST /api/brands` (accepts
 *     `{url?, description?, designMd?}` and requires a URL or a DESIGN.md seed)
 *     and `POST /api/brands/:id/extract-from-html` (`{html, css?, baseUrl?}`).
 *   - `packages/contracts/src/api/{projects,files,brands}.ts` — wire shapes.
 *
 * Caller input is never forwarded verbatim: only the documented clip/brand
 * fields are read, URLs are normalized to http(s), project ids and file names
 * are constrained, payloads are size-capped, and the screenshot is decoded and
 * signature-checked before it is uploaded.
 */

import type { ClipResponse, Project } from "./contract";
import { OpenDesignError, type OpenDesignClient, type OpenDesignRequest } from "./client";

/** Ceiling for page/selection markup; the daemon's extract-from-html parser allows 32 MiB. */
const MAX_HTML_BYTES = 16 * 1024 * 1024;

/** Ceiling for the decoded screenshot; a base64 clip body must fit the proxy's JSON cap. */
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

/** PNG file signature (the eight-byte magic checked before upload). */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Validated and normalized clip request. */
interface ParsedClip {
	url: string;
	title: string;
	html?: string;
	selectionHtml?: string;
	screenshotPng?: Buffer;
	/** Caller idempotency key that becomes the created project's id. */
	clientRequestId?: string;
	target: ParsedClipTarget;
}

interface ParsedClipTarget {
	projectId?: string;
	newProjectName?: string;
	asBrand: boolean;
}

/**
 * Handle the proxy's `clip` and `extractBrand` actions.
 *
 * `extractBrand` answers with the daemon's own JSON (`BrandExtractStartResponse`
 * for a URL-only request, `BrandFinalizeResponse` when HTML finishes the
 * pipeline). `clip` answers with `{ project }` or `{ brand }` per the workspace
 * DTOs; a URL-only brand clip returns `{}` because the kit is still extracting.
 */
export async function handleClip(
	client: OpenDesignClient,
	action: "clip" | "extractBrand",
	options: OpenDesignRequest,
): Promise<Response> {
	if (action === "extractBrand") return extractBrand(client, options);
	return clip(client, options);
}

/** `POST /brands/extract` — start a brand extraction, finishing it from HTML when supplied. */
async function extractBrand(client: OpenDesignClient, options: OpenDesignRequest): Promise<Response> {
	const body = requireRecord(options.body, "extract brand body");
	const name = requireName(body.name);
	const url = optionalHttpUrl(body.url, "url");
	const html = optionalHtml(body.html, "html");
	if (url === undefined && html === undefined) {
		throw badRequest("extractBrand requires url or html");
	}

	const created = await client.send(
		"/api/brands",
		jsonInit(
			{
				...(url === undefined ? { designMd: `# ${name}\n` } : { url }),
				description: name,
			},
			options.signal,
		),
	);
	// URL-only: the daemon reserves the brand/project and extracts in the
	// background. Return its start response verbatim.
	if (html === undefined) return created;

	const brandId = requireResponseId(await readJsonRecord(created, "brand extraction"), "brand extraction");
	return client.send(
		`/api/brands/${encodeURIComponent(brandId)}/extract-from-html`,
		jsonInit({ html, ...(url === undefined ? {} : { baseUrl: url }) }, options.signal),
	);
}

/** `POST /clip` — capture into a project, or into a brand kit. */
async function clip(client: OpenDesignClient, options: OpenDesignRequest): Promise<Response> {
	const input = parseClip(options.body);
	if (input.target.asBrand) return clipAsBrand(client, input, options.signal);
	return clipToProject(client, input, options.signal);
}

/**
 * Brand-targeted clip: reserve a brand, then run the programmatic extraction
 * against the rendered page the browser captured. Without `html` the daemon
 * only starts the URL-driven background pass, so there is no kit to return yet.
 *
 * The brand name is the `description` slot of `POST /api/brands` (the daemon
 * reads `url`, `description`, `designMd` and `locale`); the panel's mandatory
 * "Brand name" therefore lands in `target.newProjectName`. Neither brand route
 * takes the picked element or a screenshot — `POST /api/brands/:id/extract-from-html`
 * reads `html`, `css` and `baseUrl` only — so `selectionHtml` and
 * `screenshotPng` stay project-clip fields and are never forwarded here.
 */
async function clipAsBrand(
	client: OpenDesignClient,
	input: ParsedClip,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const description = input.target.newProjectName ?? input.title;
	const created = await client.send("/api/brands", jsonInit({ url: input.url, description }, signal));
	if (input.html === undefined) return Response.json({} satisfies ClipResponse);

	const brandId = requireResponseId(await readJsonRecord(created, "brand extraction"), "brand extraction");
	const finalized = await client.send(
		`/api/brands/${encodeURIComponent(brandId)}/extract-from-html`,
		jsonInit({ html: input.html, baseUrl: input.url }, signal),
	);
	const payload = await readJsonRecord(finalized, "brand extraction");
	return Response.json({ brand: requireBrand(payload.brand) } satisfies ClipResponse);
}

/**
 * Project-targeted clip. An existing `target.projectId` is verified and its
 * file inventory read first so the capture never overwrites an existing file;
 * otherwise a project is created — under `clientRequestId` when the caller
 * supplied one, so a retried clip lands on the project its first attempt made
 * instead of minting a second one.
 */
async function clipToProject(
	client: OpenDesignClient,
	input: ParsedClip,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const existingId = input.target.projectId;
	const projectId = existingId ?? input.clientRequestId ?? crypto.randomUUID();
	let created = false;
	let usedNames = new Set<string>();

	try {
		let project: Project;
		if (existingId !== undefined) {
			const [fetched, names] = await Promise.all([
				fetchProject(client, projectId, signal),
				listProjectFileNames(client, projectId, signal),
			]);
			project = fetched;
			usedNames = names;
		} else {
			const outcome = await createOrAdoptProject(client, projectId, input, signal);
			project = outcome.project;
			created = outcome.created;
			// A retried clip continues in the project the first attempt created, so the capture must
			// land beside that attempt's files instead of replacing its `index.html`.
			if (!created) usedNames = await listProjectFileNames(client, projectId, signal);
		}

		const pageName = nextFileName(usedNames, created ? "index" : "clip", ".html");
		const pageContent =
			input.html === undefined
				? referencePage(input.title, input.url, input.selectionHtml)
				: `${referenceComment(input.title, input.url)}${input.html}`;
		await uploadProjectFile(client, projectId, pageName, pageContent, "text/html; charset=utf-8", signal);

		if (input.selectionHtml !== undefined) {
			const selectionName = nextFileName(usedNames, created ? "selection" : "clip-selection", ".html");
			await uploadProjectFile(
				client,
				projectId,
				selectionName,
				`${referenceComment(input.title, input.url)}${input.selectionHtml}`,
				"text/html; charset=utf-8",
				signal,
			);
		}

		if (input.screenshotPng !== undefined) {
			const screenshotName = nextFileName(usedNames, created ? "screenshot" : "clip-screenshot", ".png");
			await uploadProjectFile(client, projectId, screenshotName, input.screenshotPng, "image/png", signal);
		}

		return Response.json({ project } satisfies ClipResponse);
	} catch (error) {
		// A project created by this request must not survive a failed upload;
		// an existing project is left exactly as it was before the clip.
		if (created) await deleteProjectQuietly(client, projectId, signal);
		throw error;
	}
}

/**
 * Create the clip's project, or adopt the one a previous attempt with the same
 * `clientRequestId` created. The daemon refuses a second create for the same id
 * (`UNIQUE constraint failed: projects.id`), which is exactly the lost-response
 * retry this key exists for; the project is then verified through the detail
 * route so only an existing project is adopted. Any other create failure, and
 * every clip without a key, keeps its original error.
 */
async function createOrAdoptProject(
	client: OpenDesignClient,
	id: string,
	input: ParsedClip,
	signal: AbortSignal | undefined,
): Promise<{ project: Project; created: boolean }> {
	try {
		return { project: await createProject(client, id, input, signal), created: true };
	} catch (error) {
		if (input.clientRequestId === undefined) throw error;
		let adopted: Project;
		try {
			adopted = await fetchProject(client, id, signal);
		} catch {
			// The id names no project, so the create failed for its own reason.
			throw error;
		}
		return { project: adopted, created: false };
	}
}

async function createProject(
	client: OpenDesignClient,
	id: string,
	input: ParsedClip,
	signal: AbortSignal | undefined,
): Promise<Project> {
	const response = await client.send("/api/projects", jsonInit({ id, name: clipProjectName(input) }, signal));
	const payload = await readJsonRecord(response, "created project");
	return requireProject(payload.project, "created project");
}

async function fetchProject(
	client: OpenDesignClient,
	projectId: string,
	signal: AbortSignal | undefined,
): Promise<Project> {
	const response = await client.send(
		`/api/projects/${encodeURIComponent(projectId)}`,
		withSignal({ method: "GET" }, signal),
	);
	const payload = await readJsonRecord(response, "project");
	return requireProject(payload.project, "project");
}

async function listProjectFileNames(
	client: OpenDesignClient,
	projectId: string,
	signal: AbortSignal | undefined,
): Promise<Set<string>> {
	const response = await client.send(
		`/api/projects/${encodeURIComponent(projectId)}/files`,
		withSignal({ method: "GET" }, signal),
	);
	const payload = await readJsonRecord(response, "project files");
	if (!Array.isArray(payload.files)) {
		throw new OpenDesignError("INVALID_RESPONSE", "project files response is missing its files list", 502);
	}
	const names = new Set<string>();
	for (const entry of payload.files) {
		if (!isRecord(entry) || typeof entry.name !== "string" || entry.type === "dir") continue;
		names.add(entry.name);
	}
	return names;
}

async function uploadProjectFile(
	client: OpenDesignClient,
	projectId: string,
	name: string,
	content: string | Uint8Array,
	type: string,
	signal: AbortSignal | undefined,
): Promise<void> {
	// Multipart fields must precede the file part for busboy to expose `name`
	// to the route's parser (same order the OD web uploader uses).
	const form = new FormData();
	form.append("name", name);
	form.append("file", new Blob([content], { type }), name);
	await client.send(
		`/api/projects/${encodeURIComponent(projectId)}/files`,
		withSignal({ method: "POST", body: form }, signal),
	);
}

/** Best-effort rollback of a project this request created. */
async function deleteProjectQuietly(
	client: OpenDesignClient,
	projectId: string,
	signal: AbortSignal | undefined,
): Promise<void> {
	try {
		await client.send(`/api/projects/${encodeURIComponent(projectId)}`, withSignal({ method: "DELETE" }, signal));
	} catch {
		// The upload error is the meaningful one; leave the daemon to clean up.
	}
}

/** Parse and validate the clip body without forwarding unknown fields. */
function parseClip(body: unknown): ParsedClip {
	const record = requireRecord(body, "clip body");
	const url = requireHttpUrl(record.url, "url");
	const title = clipTitle(record.title, url);
	const html = optionalHtml(record.html, "html");
	const selectionHtml = optionalHtml(record.selectionHtml, "selectionHtml");
	const screenshotPng = optionalPng(record.screenshotPng);
	const clientRequestId = optionalClientRequestId(record.clientRequestId);
	const target = parseTarget(record.target);
	return {
		url,
		title,
		...(html === undefined ? {} : { html }),
		...(selectionHtml === undefined ? {} : { selectionHtml }),
		...(screenshotPng === undefined ? {} : { screenshotPng }),
		...(clientRequestId === undefined ? {} : { clientRequestId }),
		target,
	};
}

/**
 * The caller's idempotency key for a clip that creates a project. It becomes
 * the project id, so it must satisfy the daemon's project id grammar; an empty
 * value is treated as absent.
 */
function optionalClientRequestId(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badRequest("clientRequestId must be a string");
	if (value.trim().length === 0) return undefined;
	return requireProjectId(value, "clientRequestId");
}

function parseTarget(value: unknown): ParsedClipTarget {
	if (value === undefined || value === null) return { asBrand: false };
	if (!isRecord(value)) throw badRequest("target must be a JSON object");

	let projectId: string | undefined;
	if (value.projectId !== undefined) {
		if (typeof value.projectId !== "string") throw badRequest("target.projectId must be a string");
		projectId = requireProjectId(value.projectId);
	}

	let newProjectName: string | undefined;
	if (value.newProjectName !== undefined) {
		if (typeof value.newProjectName !== "string") {
			throw badRequest("target.newProjectName must be a string");
		}
		const normalized = value.newProjectName.replace(/\s+/g, " ").trim();
		if (normalized.length > 0) newProjectName = normalized.slice(0, 120);
	}

	let asBrand = false;
	if (value.asBrand !== undefined) {
		if (typeof value.asBrand !== "boolean") throw badRequest("target.asBrand must be a boolean");
		asBrand = value.asBrand;
	}
	if (asBrand && projectId !== undefined) {
		throw badRequest("target.asBrand cannot be combined with target.projectId");
	}

	return {
		...(projectId === undefined ? {} : { projectId }),
		...(newProjectName === undefined ? {} : { newProjectName }),
		asBrand,
	};
}

/** Constrain an id to the daemon's safe project id grammar (no traversal). */
function requireProjectId(value: string, field = "target.projectId"): string {
	const id = value.trim();
	if (id.length === 0 || id.length > 128 || /^\.+$/.test(id) || !/^[A-Za-z0-9._-]+$/.test(id)) {
		throw badRequest(`${field} is not a safe Open Design project id`);
	}
	return id;
}

function clipTitle(value: unknown, url: string): string {
	const hostname = new URL(url).hostname;
	const fallback = hostname.length > 0 ? hostname : "Web clip";
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "string") throw badRequest("title must be a string");
	const title = value.replace(/\s+/g, " ").trim();
	return title.length === 0 ? fallback : title.slice(0, 300);
}

function clipProjectName(input: ParsedClip): string {
	const requested = input.target.newProjectName;
	const candidate = requested !== undefined && requested.length > 0 ? requested : input.title;
	const name = candidate.replace(/\s+/g, " ").trim().slice(0, 120);
	return name.length > 0 ? name : "Web clip";
}

/** `requireHttpUrl` for a required field. */
function requireHttpUrl(value: unknown, field: string): string {
	const url = optionalHttpUrl(value, field);
	if (url === undefined) throw badRequest(`${field} is required`);
	return url;
}

/** Normalize an optional http(s) URL; empty and absent values stay absent. */
function optionalHttpUrl(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badRequest(`${field} must be a string`);
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	if (trimmed.length > 8_192) throw badRequest(`${field} is too long`);
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw badRequest(`${field} must be an absolute http(s) URL`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw badRequest(`${field} must be an absolute http(s) URL`);
	}
	return parsed.href;
}

function requireName(value: unknown): string {
	if (typeof value !== "string") throw badRequest("name is required");
	const name = value.replace(/\s+/g, " ").trim();
	if (name.length === 0) throw badRequest("name is required");
	return name.slice(0, 200);
}

/** Optional markup, preserved byte-for-byte but capped before it reaches the daemon. */
function optionalHtml(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badRequest(`${field} must be a string`);
	if (value.trim().length === 0) return undefined;
	if (Buffer.byteLength(value, "utf8") > MAX_HTML_BYTES) {
		throw badRequest(`${field} exceeds ${MAX_HTML_BYTES / (1024 * 1024)} MiB`);
	}
	return value;
}

/**
 * Decode the screenshot. The relay sends bare base64 PNG bytes; a standard
 * `data:image/png;base64,…` URL is accepted too. Everything else — another
 * MIME, malformed base64, a missing PNG signature, or an oversized image — is
 * rejected before any upload starts.
 */
function optionalPng(value: unknown): Buffer | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badRequest("screenshotPng must be a base64 PNG string");
	let payload = value.trim();
	if (payload.length === 0) return undefined;

	if (/^data:/i.test(payload)) {
		const match = /^data:image\/png;base64,([\s\S]*)$/i.exec(payload);
		if (!match) {
			throw badRequest("screenshotPng must be a PNG data URL (data:image/png;base64,…) or bare base64 PNG bytes");
		}
		payload = match[1] ?? "";
	}
	payload = payload.replace(/\s+/g, "");
	if (payload.length === 0) throw badRequest("screenshotPng is empty");
	if (payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
		throw badRequest("screenshotPng is not valid base64");
	}

	const bytes = Buffer.from(payload, "base64");
	if (bytes.length === 0) throw badRequest("screenshotPng is empty");
	if (bytes.length > MAX_SCREENSHOT_BYTES) {
		throw badRequest(`screenshotPng exceeds ${MAX_SCREENSHOT_BYTES / (1024 * 1024)} MiB`);
	}
	if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		throw badRequest("screenshotPng is not a PNG image");
	}
	return bytes;
}

/** Pick the first free `stem[-n].ext` name and reserve it for this request. */
function nextFileName(used: Set<string>, stem: string, extension: string): string {
	let candidate = `${stem}${extension}`;
	let index = 2;
	while (used.has(candidate)) {
		candidate = `${stem}-${index}${extension}`;
		index += 1;
		if (index > 999) {
			candidate = `${stem}-${crypto.randomUUID()}${extension}`;
			break;
		}
	}
	used.add(candidate);
	return candidate;
}

/** Provenance comment prepended to captured markup; safe inside an HTML comment. */
function referenceComment(title: string, url: string): string {
	return `<!-- Open Design clip | title: ${escapeComment(title)} | url: ${escapeComment(url)} -->\n`;
}

/** Minimal openable page for a clip that carried no full-page markup. */
function referencePage(title: string, url: string, selectionHtml: string | undefined): string {
	const escapedTitle = escapeHtml(title);
	const escapedUrl = escapeHtml(url);
	const lines = [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		`<title>${escapedTitle}</title>`,
		`<meta name="od-clip-url" content="${escapedUrl}">`,
		"</head>",
		"<body>",
		`<p>Clipped from <a href="${escapedUrl}">${escapedTitle}</a></p>`,
		...(selectionHtml === undefined ? [] : [`<div data-od-clip-selection>${selectionHtml}</div>`]),
		"</body>",
		"</html>",
		"",
	];
	return lines.join("\n");
}

function escapeComment(value: string): string {
	return escapeHtml(value.replace(/\s+/g, " ").trim()).replaceAll("--", "- -");
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

async function readJsonRecord(response: Response, what: string): Promise<Record<string, unknown>> {
	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new OpenDesignError("INVALID_RESPONSE", `${what} response is not valid JSON`, 502);
	}
	if (!isRecord(payload)) {
		throw new OpenDesignError("INVALID_RESPONSE", `${what} response is not a JSON object`, 502);
	}
	return payload;
}

function requireResponseId(payload: Record<string, unknown>, what: string): string {
	if (typeof payload.id !== "string" || payload.id.length === 0) {
		throw new OpenDesignError("INVALID_RESPONSE", `${what} response is missing its id`, 502);
	}
	return payload.id;
}

function requireProject(value: unknown, what: string): Project {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") {
		throw new OpenDesignError("INVALID_RESPONSE", `${what} response is missing the project`, 502);
	}
	return value as unknown as Project;
}

function requireBrand(value: unknown): NonNullable<ClipResponse["brand"]> {
	if (!isRecord(value) || typeof value.name !== "string" || value.name.length === 0) {
		throw new OpenDesignError("INVALID_RESPONSE", "brand extraction response is missing the brand kit", 502);
	}
	return value as unknown as NonNullable<ClipResponse["brand"]>;
}

function requireRecord(value: unknown, what: string): Record<string, unknown> {
	if (!isRecord(value)) throw badRequest(`${what} must be a JSON object`);
	return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function badRequest(message: string): OpenDesignError {
	return new OpenDesignError("BAD_REQUEST", message, 400);
}

function jsonInit(body: Record<string, unknown>, signal: AbortSignal | undefined): RequestInit {
	return withSignal(
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
		signal,
	);
}

/** Attach a caller-supplied abort signal to a daemon fetch init. */
function withSignal(init: RequestInit, signal: AbortSignal | undefined): RequestInit {
	if (signal === undefined) return init;
	return { ...init, signal };
}
