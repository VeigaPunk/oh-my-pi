/**
 * Open Design DTOs as the dashboard reads them through the `/api/open-design`
 * proxy. The proxy passes daemon envelopes through unchanged, so field names
 * follow the OD daemon (`nexu-io/open-design`, `packages/contracts/src`).
 * Only the fields the dashboard renders are typed; everything else stays
 * reachable through the raw JSON views.
 */

import type {
	CloudMediaModelsResponse,
	MediaModel,
	MediaModelsResponse,
	ProjectMediaTask,
	ProjectMediaTaskError,
	ProjectMediaTaskFile,
} from "@oh-my-pi/open-design/contract";

// Media and preview DTOs are shared with the proxy contract; downstream views
// import them from here so one module owns the dashboard's naming.
export type {
	AudioKind,
	CloudMediaModelsResponse,
	GenerateMediaRequest,
	GenerateMediaResponse,
	MediaFailureNextStep,
	MediaModel,
	MediaModelsResponse,
	MediaProvider,
	MediaTaskStatus,
	OpenDesignPreviewScope,
	ProjectMediaTask,
	ProjectMediaTaskError,
	ProjectMediaTaskFile,
	WaitMediaTaskRequest,
	WaitMediaTaskResponse,
} from "@oh-my-pi/open-design/contract";

export interface OdStatus {
	reachable: boolean;
	daemonUrl: string;
	version: string | null;
	auth: boolean | string | null;
	error?: string;
}

export interface OdAgentModel {
	id: string;
	label?: string;
	enabled?: boolean;
	default?: boolean;
}

export interface OdAgent {
	id: string;
	name: string;
	bin?: string;
	available?: boolean;
	version?: string | null;
	path?: string | null;
	docsUrl?: string;
	installUrl?: string;
	models?: OdAgentModel[];
}

export type OdRunStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

export interface OdProject {
	id: string;
	name: string;
	skillId: string | null;
	designSystemId: string | null;
	createdAt: number;
	updatedAt: number;
	lastUserQueryAt?: number | null;
	status?: { value?: string; label?: string } | string;
	pendingPrompt?: string;
	metadata?: Record<string, unknown>;
}

export interface OdProjectFile {
	name: string;
	path?: string;
	type?: "file" | "dir";
	size: number;
	mtime: number;
	kind: string;
	mime: string;
	artifactKind?: string;
}

export interface OdConversation {
	id: string;
	projectId: string;
	title: string | null;
	messageCount?: number;
	createdAt: number;
	updatedAt: number;
	latestRun?: { status: OdRunStatus; startedAt?: number; endedAt?: number; durationMs?: number };
}

export interface OdRun {
	id: string;
	projectId: string | null;
	conversationId: string | null;
	agentId: string | null;
	designSystemId?: string | null;
	pluginId?: string | null;
	status: OdRunStatus;
	createdAt: number;
	updatedAt: number;
	startedAt?: number | null;
	terminalAt?: number | null;
	error?: string | null;
	errorCode?: string | null;
	artifactCount?: number;
	artifactPaths?: string[];
}

export interface OdRunList {
	runs: OdRun[];
	awaitingInputProjectIds?: string[];
}

export interface OdStartRunRequest {
	projectId: string;
	message?: string;
	agentId?: string;
	skillId?: string;
	designSystemId?: string;
	model?: string;
}

export interface OdStartRunResponse {
	runId: string;
	conversationId?: string | null;
}

/** One server-sent event from `GET /runs/:id/events`. */
export interface OdRunEvent {
	event: string;
	data: string;
	id?: string;
}

export const OD_EXPORT_FORMATS = ["html", "pdf", "pptx", "mp4", "zip", "image"] as const;
export type OdExportFormat = (typeof OD_EXPORT_FORMATS)[number];

export interface OdDeployment {
	id: string;
	projectId: string;
	fileName: string;
	providerId: string;
	url: string;
	target: "preview" | "production";
	status: string;
	statusMessage?: string;
	createdAt: number;
	updatedAt: number;
}

export interface OdDesignSystem {
	id: string;
	title: string;
	category?: string;
	summary?: string;
	swatches?: string[];
	surface?: string;
	source?: string;
	status?: string;
	isEditable?: boolean;
	/** Detail only: the DESIGN.md body. */
	body?: string;
}

export type OdDesignSystemImport =
	| { source: "github"; url: string; ref?: string }
	| { source: "local"; path: string }
	| { source: "shadcn"; url: string };

export interface OdSkill {
	id: string;
	name: string;
	description?: string;
	triggers?: string[];
	mode?: string;
	surface?: string;
	source?: string;
	category?: string | null;
	scenario?: string | null;
	previewType?: string | null;
	examplePrompt?: string | null;
	designSystemRequired?: boolean;
}

export interface OdPlugin {
	id: string;
	title?: string;
	version?: string;
	sourceKind?: string;
	source?: string;
	trust?: string;
	marketplaceTrust?: string;
	capabilitiesGranted?: string[];
	installedAt?: number;
	updatedAt?: number;
	manifest?: { name?: string; description?: string; title?: string; tags?: string[] };
}

export interface OdTemplate {
	id: string;
	name?: string;
	title?: string;
	description?: string;
	summary?: string;
	category?: string | null;
	createdAt?: number;
}

export interface OdPromptTemplate {
	id: string;
	title: string;
	summary?: string;
	category?: string;
	surface?: string;
	tags?: string[];
	model?: string;
	aspect?: string;
	previewImageUrl?: string;
	source?: string;
}

export interface OdBrand {
	id: string;
	name?: string;
	url?: string;
	status?: string;
	createdAt?: number;
	updatedAt?: number;
	colors?: unknown;
}

export interface OdLiveArtifact {
	id: string;
	title?: string;
	name?: string;
	projectId?: string;
	status?: string;
	updatedAt?: number;
	refreshedAt?: number;
}

/** One catalogue row (`MediaModel` in the proxy contract). */
export type OdMediaModel = MediaModel;
/** Static catalogue: `GET /api/media/models`, possibly partial. */
export type OdMediaModels = Partial<MediaModelsResponse>;
/** Per-workspace Vela catalogue: `GET /api/media/models?cloud=true`. */
export type OdCloudMediaModels = CloudMediaModelsResponse;
/** One project media task row (`ProjectMediaTask` in the proxy contract). */
export type OdMediaTask = ProjectMediaTask;
export type OdMediaTaskFile = ProjectMediaTaskFile;
export type OdMediaTaskError = ProjectMediaTaskError;

export interface OdRoutine {
	id: string;
	name?: string;
	title?: string;
	description?: string;
	schedule?: unknown;
	enabled?: boolean;
	lastRunAt?: number | null;
}

export interface OdConformance {
	window?: { days?: number; history?: unknown[] };
	decision?: { current?: string; kind?: string; observedDays?: number; passingDays?: number; reason?: string };
}
