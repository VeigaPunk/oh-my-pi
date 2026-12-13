/**
 * Open Design DTOs as the dashboard reads them through the `/api/open-design`
 * proxy. The proxy passes daemon envelopes through unchanged, so field names
 * follow the OD daemon (`nexu-io/open-design`, `packages/contracts/src`).
 * Only the fields the dashboard renders are typed; everything else stays
 * reachable through the raw JSON views.
 */

import type {
	Brand,
	BrandDetailResponse,
	BrandMeta,
	BrandSummary,
	CloudMediaModelsResponse,
	Conversation,
	CritiqueConformanceResponse,
	Deployment,
	DesignSystem,
	LiveArtifactSummary,
	MediaModel,
	MediaModelsResponse,
	OpenDesignStatus,
	Plugin,
	Project,
	ProjectFile,
	ProjectMediaTask,
	ProjectMediaTaskError,
	ProjectMediaTaskFile,
	ProjectTemplate,
	PromptTemplate,
	Routine,
	Run,
	RunsResponse,
	Skill,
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

export type OdStatus = OpenDesignStatus;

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

export type OdProject = Project;

export type OdProjectFile = ProjectFile;

export type OdConversation = Conversation;

export type OdRun = Run & { pluginId?: string | null };
export type OdRunList = Omit<RunsResponse, "runs"> & { runs: OdRun[] };

export interface OdStartRunRequest {
	projectId: string;
	message?: string;
	agentId?: string;
	skillId?: string;
	designSystemId?: string;
	model?: string;
	/** Pin an installed plugin to this run; the daemon persists an applied-plugin snapshot. */
	pluginId?: string;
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

/** Deploy providers the pinned daemon accepts (`DeployProviderId` in its contract). */
export type OdDeployProviderId = "vercel-self" | "cloudflare-pages";

export type OdDeployment = Deployment;

export type OdDesignSystem = DesignSystem & { /** Detail only: the DESIGN.md body. */ body?: string };

export type OdDesignSystemImport =
	| { source: "github"; url: string; ref?: string }
	| { source: "local"; path: string }
	| { source: "shadcn"; url: string };

export type OdSkill = Skill;

export type OdPlugin = Plugin;

/**
 * `POST /plugins/:id/apply` answers the plugin's rendered brief plus the
 * project patch it wants; it persists nothing, so the caller turns this into a
 * project (pinning `pluginId`) and the run the brief was written for.
 */
export interface OdPluginApplyResult {
	ok?: boolean;
	/** The rendered example brief; a run's `message`. */
	query: string;
	projectMetadata?: {
		name?: string;
		skillId?: string;
		designSystemId?: string;
		taskKind?: string;
		[key: string]: unknown;
	};
	trust?: string;
	capabilitiesGranted?: string[];
	capabilitiesRequired?: string[];
	appliedPlugin?: {
		pluginId?: string;
		pluginTitle?: string;
		/** Empty until a project pins the plugin or a run resolves it. */
		snapshotId?: string;
		inputs?: Record<string, unknown>;
	};
	warnings?: string[];
	[key: string]: unknown;
}

export type OdTemplate = ProjectTemplate;
export type OdPromptTemplate = PromptTemplate;
/** Detail-only: the list route strips `prompt`, so the drawer fetches this envelope. */
export type OdPromptTemplateDetail = OdPromptTemplate & { prompt: string };
/** The two surfaces the pinned daemon serves prompt templates for. */
export type OdPromptTemplateSurface = "image" | "video";

/** A brand's identity and lifecycle (`meta` in the daemon's brand files). */
export type OdBrandMeta = BrandMeta;
export type OdBrandKit = Brand;
export type OdBrandSummary = BrandSummary;
export type OdBrandDetail = BrandDetailResponse;
export type OdLiveArtifact = LiveArtifactSummary;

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

/** `RoutineSchedule` in the daemon contract; unknown kinds stay untrusted. */
export type OdRoutineSchedule =
	| { kind: "hourly"; minute: number }
	| { kind: "daily" | "weekdays"; time: string; timezone: string }
	| { kind: "weekly"; time: string; timezone: string; weekday: number };

/** The routine's newest run (`lastRun` in the daemon contract; there is no `lastRunAt`). */
export interface OdRoutineLastRun {
	runId?: string;
	status?: string;
	trigger?: string;
	startedAt?: number;
	completedAt?: number;
	projectId?: string;
	conversationId?: string;
	agentRunId?: string;
	summary?: string;
	error?: string;
	errorCode?: string;
}

export type OdRoutine = Routine;
export type OdConformance = CritiqueConformanceResponse;
