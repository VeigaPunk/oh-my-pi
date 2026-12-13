/**
 * Shared contract for the Open Design proxy: DTO re-exports, route table, response
 * map, agent-tool details payload and error codes.
 *
 * Types and pure constants only — safe to import from browser, server and tests.
 * Upstream pinned: `nexu-io/open-design@5898d2fe` (v0.27.4). DTO field names follow
 * the daemon at the pinned commit; each DTO in `workspace.ts` / `catalog.ts` cites
 * its upstream source path.
 */

import type {
	CatalogResponses,
	DesignSystem,
	GenerateMediaRequest,
	GenerateMediaResponse,
	Plugin,
	PromptTemplateSurface,
	Skill,
	WaitMediaTaskRequest,
	WaitMediaTaskResponse,
} from "./catalog";
import type { ExportFormat, OpenDesignStatus, Project, Run, WorkspaceResponses } from "./workspace";

export * from "./catalog";
export * from "./workspace";

/** Every proxy route is relative to this prefix. */
export const OPEN_DESIGN_PREFIX = "/api/open-design";

export type OpenDesignMethod = "GET" | "POST" | "DELETE";

/**
 * A minted preview capability: one unguessable token, bound to one project, that lets a sandboxed
 * iframe load the project's entry file and its sibling assets without sending any header.
 *
 * The scope is the authorization. It is minted by a write-authorized route, expires on its own, and
 * never leaves the hosting server's memory.
 */
export interface OpenDesignPreviewScope {
	/** 32 random bytes, base64url (43 characters). */
	scope: string;
	/** Preview URL for the entry file, relative to the proxy prefix and already scope-addressed. */
	url: string;
	/** Epoch milliseconds when the scope stops authorizing. */
	expiresAt: number;
}

/** Scope lifetime: short enough that a copied URL stops working on its own. */
export const PREVIEW_SCOPE_TTL_MS = 30 * 60_000;

/** Path segment every scope-addressed preview file URL starts with, relative to the prefix. */
export const OPEN_DESIGN_PREVIEW_SEGMENT = "preview";

/** `POST` path that mints a scope for one project. */
export function previewScopePath(projectId: string): string {
	return `/projects/${encodeURIComponent(projectId)}/preview-scope`;
}

/** Prefix (relative to the proxy mount) of every scope-addressed file URL. */
export function previewScopeUrlPrefix(scope: string): string {
	return `/${OPEN_DESIGN_PREVIEW_SEGMENT}/${encodeURIComponent(scope)}`;
}

/**
 * Whether `pathname` is a scope-addressed preview file request under `prefix` (default
 * {@link OPEN_DESIGN_PREFIX}). Hosts use this to admit those requests without their own bearer or
 * `Origin` rule: a sandboxed iframe sends neither, and the scope itself is the capability.
 */
const DEFAULT_PREVIEW_SCOPE_PREFIX = `${OPEN_DESIGN_PREFIX}/${OPEN_DESIGN_PREVIEW_SEGMENT}/`;

export function isPreviewScopePath(pathname: string, prefix: string = OPEN_DESIGN_PREFIX): boolean {
	const base = prefix.replace(/\/+$/, "");
	if (base === OPEN_DESIGN_PREFIX) return pathname.startsWith(DEFAULT_PREVIEW_SCOPE_PREFIX);
	return pathname.startsWith(`${base}/${OPEN_DESIGN_PREVIEW_SEGMENT}/`);
}

export interface OpenDesignRoute {
	readonly method: OpenDesignMethod;
	readonly path: string;
}

/**
 * Proxy routes in CONTRACT.md order. Paths are relative to {@link OPEN_DESIGN_PREFIX}
 * and use `:id` / `:name` / `:surface` for path parameters; the router refuses any other path.
 */
export const OPEN_DESIGN_ROUTES = {
	status: { method: "GET", path: "/status" },
	agents: { method: "GET", path: "/agents" },
	projects: { method: "GET", path: "/projects" },
	createProject: { method: "POST", path: "/projects" },
	project: { method: "GET", path: "/projects/:id" },
	deleteProject: { method: "DELETE", path: "/projects/:id" },
	files: { method: "GET", path: "/projects/:id/files" },
	filePreview: { method: "GET", path: "/projects/:id/files/:name/preview" },
	conversations: { method: "GET", path: "/projects/:id/conversations" },
	previewUrl: { method: "GET", path: "/projects/:id/preview-url" },
	duplicateProject: { method: "POST", path: "/projects/:id/duplicate" },
	runs: { method: "GET", path: "/runs" },
	startRun: { method: "POST", path: "/runs" },
	run: { method: "GET", path: "/runs/:id" },
	cancelRun: { method: "POST", path: "/runs/:id/cancel" },
	runEvents: { method: "GET", path: "/runs/:id/events" },
	exportManifest: { method: "GET", path: "/projects/:id/export/manifest" },
	exportProject: { method: "POST", path: "/projects/:id/export" },
	deployPreflight: { method: "POST", path: "/projects/:id/deploy/preflight" },
	deploy: { method: "POST", path: "/projects/:id/deploy" },
	deployments: { method: "GET", path: "/projects/:id/deployments" },
	designSystems: { method: "GET", path: "/design-systems" },
	designSystem: { method: "GET", path: "/design-systems/:id" },
	designSystemPreview: { method: "GET", path: "/design-systems/:id/preview" },
	designSystemShowcase: { method: "GET", path: "/design-systems/:id/showcase" },
	importDesignSystem: { method: "POST", path: "/design-systems/import" },
	skills: { method: "GET", path: "/skills" },
	skill: { method: "GET", path: "/skills/:id" },
	skillExample: { method: "GET", path: "/skills/:id/example" },
	plugins: { method: "GET", path: "/plugins" },
	plugin: { method: "GET", path: "/plugins/:id" },
	installPlugin: { method: "POST", path: "/plugins/install" },
	applyPlugin: { method: "POST", path: "/plugins/:id/apply" },
	uninstallPlugin: { method: "POST", path: "/plugins/:id/uninstall" },
	templates: { method: "GET", path: "/templates" },
	designTemplates: { method: "GET", path: "/design-templates" },
	promptTemplates: { method: "GET", path: "/prompt-templates" },
	promptTemplate: { method: "GET", path: "/prompt-templates/:surface/:id" },
	brands: { method: "GET", path: "/brands" },
	brand: { method: "GET", path: "/brands/:id" },
	extractBrand: { method: "POST", path: "/brands/extract" },
	liveArtifacts: { method: "GET", path: "/live-artifacts" },
	liveArtifactPreview: { method: "GET", path: "/live-artifacts/:id/preview" },
	refreshLiveArtifact: { method: "POST", path: "/live-artifacts/:id/refresh" },
	mediaModels: { method: "GET", path: "/media/models" },
	mediaTasks: { method: "GET", path: "/projects/:id/media/tasks" },
	generateMedia: { method: "POST", path: "/projects/:id/media/generate" },
	waitMediaTask: { method: "POST", path: "/media/tasks/:id/wait" },
	importClaudeDesign: { method: "POST", path: "/import/claude-design" },
	importFolder: { method: "POST", path: "/import/folder" },
	critique: { method: "POST", path: "/projects/:id/critique" },
	conformance: { method: "GET", path: "/critique/conformance" },
	routines: { method: "GET", path: "/routines" },
	runRoutine: { method: "POST", path: "/routines/:id/run" },
	clip: { method: "POST", path: "/clip" },
} as const satisfies Record<string, OpenDesignRoute>;

export type OpenDesignAction = keyof typeof OPEN_DESIGN_ROUTES;

/** Actions that answer with a server-sent event stream instead of JSON. */
const STREAM_ACTIONS: Partial<Record<OpenDesignAction, true>> = {
	runEvents: true,
	installPlugin: true,
};

/** Whether `action` answers with a server-sent event stream rather than a JSON body. */
export function isStreamAction(action: OpenDesignAction): boolean {
	return STREAM_ACTIONS[action] === true;
}

/** Actions the daemon scopes to one project through a required `query.projectId`. */
const PROJECT_SCOPED_ACTIONS: Partial<Record<OpenDesignAction, true>> = {
	liveArtifacts: true,
	liveArtifactPreview: true,
	refreshLiveArtifact: true,
};

/** Whether `action` requires `query.projectId` before the daemon will answer it. */
export function requiresProjectId(action: OpenDesignAction): boolean {
	return PROJECT_SCOPED_ACTIONS[action] === true;
}

/** Every media route requires an id; only generation requires a body. */
export type OpenDesignCallArgs<K extends OpenDesignAction, Options> = {
	[A in OpenDesignAction]: A extends "generateMedia"
		? [options: Options & { id: string; body: GenerateMediaRequest }]
		: A extends "waitMediaTask"
			? [options: Options & { id: string; body?: WaitMediaTaskRequest }]
			: A extends "mediaTasks"
				? [options: Options & { id: string }]
				: A extends "promptTemplate"
					? [options: Options & { id: string; surface: PromptTemplateSurface }]
					: A extends "liveArtifacts"
						? [options: Options & { query: Record<string, string> & { projectId: string } }]
						: A extends "liveArtifactPreview" | "refreshLiveArtifact"
							? [
									options: Options & {
										id: string;
										query: Record<string, string> & { projectId: string };
									},
								]
							: [options?: Options];
}[K];

export const MEDIA_CONFIRMATION_REQUIRED =
	"Media generation uses a provider and may incur charges; confirm: true is required";

/**
 * Appended to a timed-out non-idempotent write's result wherever a human or a model reads it. The
 * daemon may have committed the write before the deadline, so the caller must inspect the daemon's
 * state instead of retrying, and the surfaces must not present the timeout as a clean refusal.
 */
export const OUTCOME_UNKNOWN_HINT =
	"Outcome unknown: the write may have committed; check the daemon's state before retrying.";

/**
 * Run failure code the daemon records on `run.errorCode` when the model provider refuses a run for
 * billing (provider HTTP 402). Runs carry it as an open string, so surfaces compare against this.
 */
export const PROVIDER_PAYMENT_REQUIRED = "PROVIDER_PAYMENT_REQUIRED";

/** Shown wherever a payment-required run or proxy error reaches a human or a model. */
export const PAYMENT_REQUIRED_HINT =
	"Payment required: the model provider refused the request for billing; check the provider balance or plan, then retry.";

export function hasMediaConfirmation(body: unknown): boolean {
	return (
		typeof body === "object" &&
		body !== null &&
		"confirm" in body &&
		Object.hasOwn(body, "confirm") &&
		body.confirm === true
	);
}

/**
 * Response body for each proxy action. Preview bodies (`…/preview`), export
 * downloads and the `runEvents` SSE stream resolve to a raw `Response`.
 */
export interface OpenDesignResponses extends WorkspaceResponses, CatalogResponses {}

type AssertRouteResponseKeys<K extends PropertyKey, T extends Record<K, unknown>> = T;

/**
 * Response body per action. Also a compile-time guard that {@link OpenDesignResponses}
 * carries exactly one key per route: a missing response fails the indexed access, an
 * extra response with no route fails the `Record` constraint.
 */
export type OpenDesignResponseMap = AssertRouteResponseKeys<
	keyof OpenDesignResponses,
	{ [A in OpenDesignAction]: OpenDesignResponses[A] }
>;

export type OpenDesignErrorCode =
	| "UNREACHABLE"
	| "TIMEOUT"
	| "BAD_REQUEST"
	| "UNAUTHORIZED"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "DAEMON_ERROR"
	| "INVALID_RESPONSE"
	/** HTTP 402 or the daemon's `PROVIDER_PAYMENT_REQUIRED`: a billing problem, not a malformed request. */
	| "PAYMENT_REQUIRED";

/** Fields every `open_design` tool result carries, regardless of kind. */
export interface OpenDesignToolDetailsBase {
	/** Preview path relative to {@link OPEN_DESIGN_PREFIX}; absent when there is no preview. */
	previewUrl?: string;
	/** Inline preview thumbnail as a data URL (≤ 64 KiB), so transcripts render offline. */
	thumbnailDataUrl?: string;
	/** One-line human-readable summary for renderers. */
	summary?: string;
}

export interface OpenDesignStatusDetails extends OpenDesignToolDetailsBase {
	kind: "status";
	status: OpenDesignStatus;
}

export interface OpenDesignProjectDetails extends OpenDesignToolDetailsBase {
	kind: "project";
	project: Project;
	/** Files of the project when the daemon reports them; at most 50 entries. */
	files?: { name: string; kind?: string; bytes?: number }[];
	/** Every file the daemon reports, which exceeds `files.length` when that list is capped. */
	fileCount?: number;
}

export interface OpenDesignProjectListDetails extends OpenDesignToolDetailsBase {
	kind: "projectList";
	projects: Project[];
}

export interface OpenDesignRunDetails extends OpenDesignToolDetailsBase {
	kind: "run";
	run: Run;
}

/** A submission receipt or a single wait snapshot. A receipt does not imply a file exists. */
export interface OpenDesignMediaTaskDetails extends OpenDesignToolDetailsBase {
	kind: "mediaTask";
	projectId?: string;
	task: GenerateMediaResponse | WaitMediaTaskResponse;
}

export interface OpenDesignArtifactDetails extends OpenDesignToolDetailsBase {
	kind: "artifact";
	id: string;
	name: string;
	/** Bounded inline HTML for sandboxed `srcDoc` rendering with a restrictive CSP. */
	content?: string;
}

export interface OpenDesignExportDetails extends OpenDesignToolDetailsBase {
	kind: "export";
	format: ExportFormat;
	fileName: string;
	/** Download size in bytes when known. */
	bytes?: number;
}

export interface OpenDesignDesignSystemDetails extends OpenDesignToolDetailsBase {
	kind: "designSystem";
	designSystem: DesignSystem;
	/** Font families declared by the package, when available on a detail read. */
	fonts?: string[];
}

export interface OpenDesignDesignSystemListDetails extends OpenDesignToolDetailsBase {
	kind: "designSystemList";
	designSystems: DesignSystem[];
}

export interface OpenDesignSkillListDetails extends OpenDesignToolDetailsBase {
	kind: "skillList";
	skills: Skill[];
}

export interface OpenDesignPluginListDetails extends OpenDesignToolDetailsBase {
	kind: "pluginList";
	plugins: Plugin[];
}

export interface OpenDesignDeployDetails extends OpenDesignToolDetailsBase {
	kind: "deploy";
	projectId: string;
	url?: string;
	status?: string;
}

export interface OpenDesignErrorDetails extends OpenDesignToolDetailsBase {
	kind: "error";
	code: OpenDesignErrorCode;
	message: string;
	/**
	 * Set only for a timed-out non-idempotent write: the daemon may have committed it before the
	 * deadline, so the result is unknown and the write must not be replayed blindly. Mirrors
	 * `OpenDesignError.outcomeUnknown` from the client and `CONTRACT.md` §Bounds.
	 */
	outcomeUnknown?: boolean;
}

/** Payload attached to every `open_design` tool result, discriminated by `kind`. */
export type OpenDesignToolDetails =
	| OpenDesignStatusDetails
	| OpenDesignProjectDetails
	| OpenDesignProjectListDetails
	| OpenDesignRunDetails
	| OpenDesignMediaTaskDetails
	| OpenDesignArtifactDetails
	| OpenDesignExportDetails
	| OpenDesignDesignSystemDetails
	| OpenDesignDesignSystemListDetails
	| OpenDesignSkillListDetails
	| OpenDesignPluginListDetails
	| OpenDesignDeployDetails
	| OpenDesignErrorDetails;
