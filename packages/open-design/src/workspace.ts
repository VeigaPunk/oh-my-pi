/**
 * Workspace DTOs for the Open Design proxy: status, agents, projects, files,
 * runs, export, deploy, import, critique conformance and clip.
 *
 * Field names follow the pinned daemon (`nexu-io/open-design@5898d2fe`,
 * v0.27.4). Every DTO cites its upstream source path. JSON bodies keep the
 * daemon's own envelopes; previews, export downloads and the run event stream
 * resolve to a raw `Response`.
 */

import type { Brand } from "./catalog";

// ── Status ──────────────────────────────────────────────────────────────────
// `GET /status` is computed by the proxy, not by a daemon route:
// apps/daemon/src/server.ts (GET /api/health, GET /api/version).

export interface OpenDesignStatus {
	reachable: boolean;
	daemonUrl: string;
	/** Daemon version from `/api/health` (`version`) or `/api/version`. */
	version: string | null;
	/** True when the proxy has a daemon token configured (never the token itself). */
	auth: boolean;
	/** Typed failure code when the health probe failed; absent while reachable. */
	errorCode?: string;
	/** Short sanitized reason for a failed probe; never carries the token or raw daemon text. */
	detail?: string;
}

// ── Projects ────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/project/index.ts (GET/POST /api/projects, GET/DELETE
// /api/projects/:id, POST /api/projects/:id/duplicate)
// packages/contracts/src/api/projects.ts (Project, ProjectDetailResponse,
// CreateProjectResponse, DuplicateProjectResponse)
// packages/contracts/src/api/share.ts (ProjectDeleteResponse)

export type ProjectKind = "prototype" | "deck" | "template" | "other" | "brand" | "image" | "video" | "audio";

export type ProjectDisplayStatus =
	| "not_started"
	| "queued"
	| "running"
	| "awaiting_input"
	| "succeeded"
	| "incomplete"
	| "failed"
	| "canceled";

export interface ProjectStatusInfo {
	value: ProjectDisplayStatus;
	updatedAt?: number;
	runId?: string;
}

export type ProjectPlatform =
	| "auto"
	| "responsive"
	| "web-desktop"
	| "mobile-ios"
	| "mobile-android"
	| "tablet"
	| "desktop-app";

/**
 * Project metadata is an open daemon record (~60 fields, version-specific).
 * The fields omp reads are typed; everything else stays `unknown`.
 */
export interface ProjectMetadata {
	kind: ProjectKind;
	intent?:
		| "live-artifact"
		| "web-clone"
		| "document"
		| "webgl-experience"
		| "worker-visualizer"
		| "marketing"
		| "hyperframes"
		| "motion-design";
	fidelity?: "wireframe" | "high-fidelity";
	platform?: ProjectPlatform;
	importedFrom?: "claude-design" | "folder" | string;
	entryFile?: string;
	sourceFileName?: string;
	baseDir?: string;
	projectLocationId?: string;
	fromTrustedPicker?: true;
	brandId?: string;
	brandSourceUrl?: string;
	brandDesignSystemId?: string;
	sourceProjectId?: string;
	sourceProjectName?: string;
	orchestratorWorkspace?: unknown;
	[key: string]: unknown;
}

export interface Project {
	id: string;
	name: string;
	skillId: string | null;
	designSystemId: string | null;
	createdAt: number;
	updatedAt: number;
	lastUserQueryAt?: number | null;
	status?: ProjectStatusInfo;
	pendingPrompt?: string;
	metadata?: ProjectMetadata;
	appliedPluginSnapshotId?: string;
	customInstructions?: string;
	workspaceVisibility?: "personal" | "team";
	workspaceId?: string | null;
}

export interface CreateProjectResponse {
	project: Project;
	conversationId?: string;
	appliedPluginSnapshotId?: string;
}

export interface ProjectResponse {
	project: Project;
}

export interface ProjectDetailResponse extends ProjectResponse {
	/** Absolute working directory (`metadata.baseDir` for folder imports). */
	resolvedDir: string;
}

export interface DuplicateProjectResponse extends ProjectResponse {
	conversationId: string;
	copiedFiles: string[];
}

export interface ProjectDeleteShareResidual {
	filePath: string;
	slug: string;
	retrying: boolean;
	code?: string;
}

export interface ProjectDeleteResponse {
	/** Describes the local delete only; share residuals may remain live. */
	ok: true;
	shareResiduals?: ReadonlyArray<ProjectDeleteShareResidual>;
}

export interface ProjectsResponse {
	projects: Project[];
}

// ── Files, conversations, previews ──────────────────────────────────────────
// apps/daemon/src/routes/project/index.ts (GET /api/projects/:id/files,
// /files/:name/preview, /conversations, /preview-url)
// apps/daemon/src/document-preview.ts (document preview JSON)
// packages/contracts/src/api/files.ts (ProjectFile, ProjectPreviewUrlResponse)
// packages/contracts/src/api/artifacts.ts (ArtifactManifest)

export type ProjectFileKind =
	| "html"
	| "image"
	| "video"
	| "audio"
	| "sketch"
	| "text"
	| "code"
	| "pdf"
	| "document"
	| "presentation"
	| "spreadsheet"
	| "binary";

export type ArtifactKind =
	| "html"
	| "deck"
	| "react-component"
	| "markdown-document"
	| "svg"
	| "diagram"
	| "code-snippet"
	| "mini-app"
	| "design-system";

export type ArtifactRendererId =
	| "html"
	| "deck-html"
	| "react-component"
	| "markdown"
	| "svg"
	| "diagram"
	| "code"
	| "mini-app"
	| "design-system";

export type ArtifactStatus = "streaming" | "complete" | "error";
export type ArtifactExportKind = "html" | "pdf" | "zip" | "jsx" | "md" | "svg" | "txt";

export interface ArtifactManifest {
	version: 1;
	kind: ArtifactKind;
	title: string;
	entry: string;
	renderer: ArtifactRendererId;
	status?: ArtifactStatus;
	exports: ArtifactExportKind[];
	primary?: string | boolean;
	supportingFiles?: string[];
	createdAt?: string;
	updatedAt?: string;
	sourceSkillId?: string;
	designSystemId?: string | null;
	metadata?: Record<string, unknown>;
	/** Plugin provenance and downstream distribution fields. */
	[key: string]: unknown;
}

export interface ProjectFileStubGuardWarning {
	code: "ARTIFACT_REGRESSION";
	message: string;
	identifier: string;
	newSize: number;
	priorSize: number;
	priorName: string;
}

export interface ProjectFile {
	name: string;
	path?: string;
	localPath?: string;
	type?: "file" | "dir";
	size: number;
	mtime: number;
	kind: ProjectFileKind;
	mime: string;
	artifactKind?: ArtifactKind;
	artifactManifest?: ArtifactManifest;
	stubGuardWarning?: ProjectFileStubGuardWarning;
	traceObjectReason?: "new" | "modified" | "recovered";
}

export interface ProjectFilesResponse {
	files: ProjectFile[];
}

export type ChatSessionMode = "design" | "chat" | "plan";

export interface Conversation {
	id: string;
	projectId: string;
	title: string | null;
	sessionMode?: ChatSessionMode;
	messageCount?: number;
	createdAt: number;
	updatedAt: number;
	totalDurationMs?: number;
	latestRun?: {
		status: RunStatus;
		startedAt?: number;
		endedAt?: number;
		durationMs?: number;
	};
}

export interface ConversationsResponse {
	conversations: Conversation[];
}

/**
 * Proxy file URL for one preview entry, plus the entry's project-relative path.
 *
 * The daemon's `csp`, `iframeSandbox`, `opaqueOrigin` and `expiresAt` describe its own scoped
 * preview route; the proxy rewrites the URL to its host-authorized `/files/:name/preview` route,
 * which has neither that scope nor that lifetime, so those fields are not carried across.
 */
export interface ProjectPreviewUrl {
	url: string;
	file: string;
}

export interface DocumentPreviewSection {
	title: string;
	lines: string[];
}

export interface DocumentPreview {
	kind: "pdf" | "document" | "presentation" | "spreadsheet";
	title: string;
	sections: DocumentPreviewSection[];
}

// ── Export manifest ─────────────────────────────────────────────────────────
// apps/daemon/src/import-export-routes.ts (GET /api/projects/:id/export/manifest)
// packages/contracts/src/api/files.ts (ProjectExportManifestResponse)

export type ProjectExportManifestFileRole = "entry" | "artifact" | "supporting" | "asset" | "source" | "other";

export interface ProjectExportManifestFile extends ProjectFile {
	included: boolean;
	role: ProjectExportManifestFileRole;
	reasons: string[];
}

export interface ProjectExportManifestArtifact {
	file: string;
	title: string;
	kind: ArtifactKind | null;
	renderer: string | null;
	status: string | null;
	exports: string[];
	supportingFiles: string[];
	updatedAt: string | null;
}

export interface ProjectExportManifestResponse {
	schema: "open-design.project-export-manifest.v1";
	projectId: string;
	projectName: string | null;
	generatedAt: string;
	entryFile: string | null;
	files: ProjectExportManifestFile[];
	artifacts: ProjectExportManifestArtifact[];
}

/**
 * Format names accepted by the proxy route (CONTRACT.md). Only `html`, `pdf`, `pptx` and `image` are
 * formats of the daemon's own `POST /api/projects/:id/export`; `zip` streams the project archive and
 * `mp4` delivers an already-rendered video from the project's files, so the proxy serves both without
 * asking the daemon to export them. `pdf`, `pptx` and `image` are rendered by the daemon's desktop
 * screenshot pipeline and answer `501 UPSTREAM_UNAVAILABLE` on a headless daemon.
 */
export type ExportFormat = "html" | "pdf" | "pptx" | "mp4" | "zip" | "image";

// ── Runs ────────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/runs.ts (GET /api/runs, POST /api/runs, GET
// /api/runs/:id, POST /api/runs/:id/cancel, GET /api/runs/:id/events)
// apps/daemon/src/server.ts (critique run lifecycle)
// packages/contracts/src/api/chat.ts (CHAT_RUN_STATUSES, ChatRunListResponse,
// ChatRunCreateResponse, ChatRunCancelResponse)

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export type DeliverableValidation =
	| "valid"
	| "not_succeeded"
	| "no_artifact"
	| "project_missing"
	| "entry_missing"
	| "entry_not_touched"
	| "entry_unreadable"
	| "type_mismatch";

export interface Run {
	id: string;
	projectId: string | null;
	conversationId: string | null;
	assistantMessageId: string | null;
	clientRequestId?: string | null;
	agentId: string | null;
	designSystemId?: string | null;
	status: RunStatus;
	createdAt: number;
	updatedAt: number;
	startedAt?: number | null;
	terminalAt?: number | null;
	cancelRequested?: boolean;
	exitCode?: number | null;
	signal?: string | null;
	error?: string | null;
	errorCode?: string | null;
	failureCategory?: string | null;
	failureDetail?: string | null;
	failureAction?: string | null;
	retryable?: boolean | null;
	resumable?: boolean;
	endedWithUnfinishedWork?: boolean;
	artifactCount?: number;
	artifactPaths?: string[];
	deliverableValid?: boolean;
	deliverableValidation?: DeliverableValidation;
	deliverableEntryFile?: string;
	deliverableArtifactKind?: ProjectFileKind;
	eventsLogPath?: string | null;
	/** Effective run workspace/storage provenance. */
	workspace?: unknown;
	/** Terminal-only eval/observability payload. */
	executionDiagnostics?: unknown;
	strategyTask?: unknown;
}

export interface RunsResponse {
	runs: Run[];
	/** Projects holding an unanswered question form (subset of `runs`). */
	awaitingInputProjectIds?: string[];
	awaitingInputConversationIds?: string[];
}

/** `POST /api/runs` (202) — accepted or deduplicated run creation. */
export interface RunCreateResponse {
	runId: string;
	conversationId?: string | null;
	assistantMessageId?: string | null;
	clientRequestId?: string | null;
	reused?: boolean;
	resumed?: boolean;
	userSubmission?: unknown;
	analyticsAttributionMismatch?: boolean;
	appliedPluginSnapshotId?: string | null;
	pluginId?: string | null;
	taskExecutionId?: string;
	strategyTask?: unknown;
}

export interface RunCancelResponse {
	ok: true;
	run?: Run;
}

// ── Agents ──────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/static-resource.ts (GET /api/agents)
// packages/contracts/src/api/registry.ts (AgentInfo, AgentDiagnostic,
// AgentFixIntent, AgentModelOption)

export type AgentDiagnosticReason =
	| "not-on-path"
	| "not-executable"
	| "shim-broken"
	| "configured-bin-invalid"
	| "version-probe-failed"
	| "untested-version"
	| "runtime-profile-incompatible"
	| "auth-missing"
	| "auth-unknown";

export type AgentDiagnosticSeverity = "error" | "warning" | "info";

export type AgentFixIntent =
	| { kind: "openDocs" }
	| { kind: "openInstall" }
	| { kind: "rescan" }
	| { kind: "setEnv"; envKey: string }
	| { kind: "clearEnv" }
	| { kind: "launchOAuth"; agentId: string };

export interface AgentDiagnostic {
	reason: AgentDiagnosticReason;
	severity: AgentDiagnosticSeverity;
	message: string;
	detail?: string;
	searchedDirs?: string[];
	fixActions?: AgentFixIntent[];
}

export interface AgentModelOption {
	id: string;
	label: string;
	enabled?: boolean;
	default?: boolean;
	inputPriceUsdPerMillion?: number;
	outputPriceUsdPerMillion?: number;
	metadata?: Record<string, unknown>;
	additionalSpeedTiers?: string[];
	serviceTierOptions?: AgentModelOption[];
	reasoningOptions?: AgentModelOption[];
}

export interface Agent {
	id: string;
	name: string;
	bin: string;
	available: boolean;
	authStatus?: "ok" | "missing" | "unknown";
	authMessage?: string;
	path?: string;
	version?: string | null;
	diagnostics?: AgentDiagnostic[];
	models?: AgentModelOption[];
	modelsSource?: "live" | "fallback";
	reasoningOptions?: AgentModelOption[];
	installUrl?: string;
	docsUrl?: string;
	externalMcpInjection?: "claude-mcp-json" | "acp-merge" | "opencode-env-content" | "mimo-env-content";
	supportsCustomModel?: boolean;
	promptInputFormat?: "text" | "stream-json";
	/** Runtime definition fields the daemon includes beyond `AgentInfo`. */
	versionArgs?: string[];
	streamFormat?: string;
	resumesSessionViaAcpLoad?: boolean;
	supportsImagePaths?: boolean;
	defaultModelEnvVar?: string;
}

export interface AgentsResponse {
	agents: Agent[];
}

// ── Deploy ──────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/deploy.ts (POST /deploy/preflight, POST /deploy,
// GET /deployments)
// packages/contracts/src/api/projects.ts (DeploymentInfo,
// ProjectDeploymentsResponse, DeployPreflightResponse)

export type DeployProviderId = "vercel-self" | "cloudflare-pages";

export type DeploymentStatus = "deploying" | "preparing-link" | "ready" | "link-delayed" | "protected" | "failed";

export interface DeploymentLinkInfo {
	url: string;
	status: "ready" | "link-delayed" | "protected" | "failed";
	statusMessage?: string;
	reachableAt?: number;
}

export interface CloudflarePagesDeployment {
	projectName: string;
	pagesDev: DeploymentLinkInfo;
	/** Zone/DNS/custom-domain detail; shape is provider-managed. */
	customDomain?: unknown;
}

export interface Deployment {
	id: string;
	projectId: string;
	fileName: string;
	providerId: DeployProviderId;
	url: string;
	deploymentId?: string;
	deploymentCount: number;
	target: "preview" | "production";
	status: DeploymentStatus;
	statusMessage?: string;
	reachableAt?: number;
	cloudflarePages?: CloudflarePagesDeployment;
	createdAt: number;
	updatedAt: number;
}

export interface ProjectDeploymentsResponse {
	deployments: Deployment[];
}

export type DeployPreflightWarningCode =
	| "broken-reference"
	| "invalid-reference"
	| "large-asset"
	| "large-bundle"
	| "large-html"
	| "external-script"
	| "external-stylesheet"
	| "no-doctype"
	| "no-viewport"
	| "entry-index-conflict";

export interface DeployPreflightWarning {
	code: DeployPreflightWarningCode;
	message: string;
	path?: string;
	url?: string;
	size?: number;
}

export interface DeployPreflightFile {
	path: string;
	size: number;
	mime: string;
	sourcePath: string;
}

export interface DeployPreflightResponse {
	providerId: DeployProviderId;
	entry: string;
	files: DeployPreflightFile[];
	totalFiles: number;
	totalBytes: number;
	warnings: DeployPreflightWarning[];
}

// ── Import ──────────────────────────────────────────────────────────────────
// apps/daemon/src/import-export-routes.ts (POST /api/import/claude-design,
// POST /api/import/folder)
// packages/contracts/src/api/projects.ts (ImportFolderResponse)

export interface ImportClaudeDesignResponse {
	project: Project;
	conversationId: string;
	entryFile: string;
	files: string[];
}

export interface ImportFolderResponse {
	project: Project;
	conversationId: string;
	entryFile: string | null;
}

// ── Critique conformance ────────────────────────────────────────────────────
// apps/daemon/src/routes/daemon.ts (GET /api/critique/conformance)
// apps/daemon/src/critique/conformance-history.ts (ConformanceDay)
// apps/daemon/src/critique/ratchet.ts (RatchetDecision)
// apps/daemon/src/critique/rollout.ts (RolloutPhase)

export type RolloutPhase = "M0" | "M1" | "M2" | "M3";

export interface ConformanceDay {
	/** ISO date `YYYY-MM-DD`. */
	date: string;
	/** Adapter id (matches `agentId`). */
	adapter: string;
	/** Fraction of runs that shipped, 0..1. */
	shippedRate: number;
	/** Fraction of runs with zero parser warnings, 0..1. */
	cleanParseRate: number;
	totalRuns: number;
}

export type RatchetDecision =
	| { kind: "hold"; current: RolloutPhase; reason: string; passingDays: number; observedDays: number }
	| { kind: "promote"; from: RolloutPhase; to: RolloutPhase; evidenceDays: number }
	| { kind: "demote"; from: RolloutPhase; to: RolloutPhase; reason: string };

export interface CritiqueConformanceResponse {
	window: { days: number; history: ConformanceDay[] };
	decision: RatchetDecision;
}

/**
 * `POST /projects/:id/critique` is a proxy adapter: the pinned daemon has no
 * separate critique-start route (critique is a normal run with the panel
 * enabled), so the proxy starts a run and answers with its creation result.
 */
export type CritiqueResponse = RunCreateResponse;

// ── Clip ────────────────────────────────────────────────────────────────────
// Proxy-composed capture → project/brand. Relay capture fields:
// relay `clipPage` (url/title/html/selectionHtml/screenshotPng) and
// apps/daemon/src/brand-routes.ts (brand extraction) / project create.

export interface ClipTarget {
	projectId?: string;
	newProjectName?: string;
	asBrand?: boolean;
}

export interface ClipInput {
	url: string;
	title: string;
	html?: string;
	/** Outer HTML of the element the user picked, when selecting. */
	selectionHtml?: string;
	/** Base64 PNG bytes (no `data:` prefix), as captured by the relay. */
	screenshotPng?: string;
	/**
	 * Caller-chosen idempotency key for a clip that creates a project (a UUID, for instance). It is
	 * reused verbatim as the new project's id, so retrying a clip whose response was lost lands on the
	 * same project instead of creating a second one. It is ignored when the clip targets an existing
	 * project or a brand, which are already addressed by `target`.
	 */
	clientRequestId?: string;
	target: ClipTarget;
}

export interface ClipResponse {
	project?: Project;
	brand?: Brand;
}

// ── Response map ────────────────────────────────────────────────────────────
/**
 * Response body per proxy action in this area. Previews, export downloads and
 * the run event stream are raw responses, matching
 * `OpenDesignBrowserClient`'s `RAW_RESPONSE_ACTIONS`.
 */
export interface WorkspaceResponses {
	status: OpenDesignStatus;
	agents: AgentsResponse;
	projects: ProjectsResponse;
	createProject: CreateProjectResponse;
	project: ProjectDetailResponse;
	deleteProject: ProjectDeleteResponse;
	files: ProjectFilesResponse;
	filePreview: Response;
	conversations: ConversationsResponse;
	previewUrl: ProjectPreviewUrl;
	duplicateProject: DuplicateProjectResponse;
	runs: RunsResponse;
	startRun: RunCreateResponse;
	run: Run;
	cancelRun: RunCancelResponse;
	runEvents: Response;
	exportManifest: ProjectExportManifestResponse;
	exportProject: Response;
	deployPreflight: DeployPreflightResponse;
	deploy: Deployment;
	deployments: ProjectDeploymentsResponse;
	importClaudeDesign: ImportClaudeDesignResponse;
	importFolder: ImportFolderResponse;
	critique: CritiqueResponse;
	conformance: CritiqueConformanceResponse;
	clip: ClipResponse;
}
