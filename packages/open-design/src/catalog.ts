/**
 * Catalog DTOs for the Open Design proxy: design systems, skills, plugins,
 * templates, brands, live artifacts, media and routines.
 *
 * Field names follow the pinned daemon (`nexu-io/open-design@5898d2fe`,
 * v0.27.4); every DTO cites its upstream source path. JSON bodies keep the
 * daemon's own envelopes, while HTML previews and the plugin-install SSE
 * stream resolve to a raw `Response`.
 */

// ── Design systems ──────────────────────────────────────────────────────────
// apps/daemon/src/routes/static-resource.ts (GET /api/design-systems)
// apps/daemon/src/routes/design-systems.ts (GET /api/design-systems/:id)
// packages/contracts/src/api/registry.ts (DesignSystemSummary / Detail)

export type DesignSystemSurface = "web" | "image" | "video" | "audio";
export type DesignSystemSource = "built-in" | "installed" | "user";
export type DesignSystemStatus = "draft" | "published";

export interface DesignSystemProvenance {
	companyBlurb?: string;
	sourceUrls?: string[];
	githubUrls?: string[];
	localCodeFiles?: string[];
	figFiles?: string[];
	assetFiles?: string[];
	notes?: string;
	sourceNotes?: string;
}

export type DesignSystemTokenContractGrade = "excellent" | "usable" | "needs-review" | "needs-rebuild";

export interface DesignSystemTokenContract {
	contract?: string;
	grade?: DesignSystemTokenContractGrade;
	score?: number;
	recommendRebuild?: boolean;
	sourceBackedA1?: number;
	requiredA1?: number;
	fallbackTokens?: number;
	selfCheckOk?: boolean;
}

export interface DesignSystemSourceEvidence {
	scannedFileCount?: number;
	tokenCount?: number;
	snippetCount?: number;
	confidence?: Record<string, string | number>;
	evidenceExcerpt?: string;
	tokenContract?: DesignSystemTokenContract;
}

/** The parsed `design-system.json` manifest of an imported package. */
export interface DesignSystemPackageManifest {
	schemaVersion: string;
	id: string;
	name: string;
	category: string;
	source?: {
		type?: string;
		url?: string;
		path?: string;
		branch?: string;
		commit?: string;
		importedAt?: string;
		reference?: string;
		registryUrl?: string;
		item?: string;
		homepage?: string;
	};
	files?: {
		design?: string;
		tokens?: string;
		designTokens?: string;
		tailwind?: string;
		components?: string;
	};
	usage?: string;
	componentsManifest?: string;
	importMode?: string;
	craft?: { applies?: string[]; suggested?: string[]; exemptions?: string[] };
	fonts?: Array<{ family?: string; weight?: string | number; style?: string; file?: string }>;
	preview?: { dir?: string; pages?: Array<{ path?: string; role?: string; title?: string }> };
	sourceFiles?: { scanned?: string; evidence?: string; tokens?: string; report?: string; snippets?: string };
	assetsDir?: string;
}

export interface DesignSystemPackageInfo {
	manifest?: DesignSystemPackageManifest;
	/** Package-relative files the daemon confirmed exist and can serve. */
	availableFiles?: string[];
	sourceEvidence?: DesignSystemSourceEvidence;
}

/** One entry of the catalog list (the daemon strips `body` from the bulk read). */
export interface DesignSystem {
	id: string;
	title: string;
	category: string;
	summary: string;
	swatches?: string[];
	surface?: DesignSystemSurface;
	source?: DesignSystemSource;
	status?: DesignSystemStatus;
	isEditable?: boolean;
	createdAt?: string;
	updatedAt?: string;
	provenance?: DesignSystemProvenance;
	projectId?: string;
	teamSynced?: boolean;
	/** Present in the caller's team-resource index; display membership only. */
	teamShared?: boolean;
	/**
	 * Per-caller mutation verdict. The single-item GET always computes it; the list computes it only
	 * for `teamSynced` entries, and its absence on a personal or built-in entry means mutable.
	 */
	canMutate?: boolean;
}

export interface DesignSystemDetail extends DesignSystem {
	body: string;
	packageInfo?: DesignSystemPackageInfo;
}

export interface DesignSystemsResponse {
	designSystems: DesignSystem[];
}

/**
 * `GET /api/design-systems/:id` spreads the detail at the top level and repeats
 * it under `designSystem`, so both spellings resolve on the same body.
 */
export interface DesignSystemResponse extends DesignSystemDetail {
	designSystem: DesignSystemDetail;
}

export type DesignSystemGenerationJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface DesignSystemGenerationJob {
	id: string;
	kind?: "generation" | "revision" | "token-contract-rebuild";
	status: DesignSystemGenerationJobStatus;
	progress: number;
	steps: Array<{
		id: string;
		title: string;
		status: "pending" | "running" | "succeeded" | "failed";
		message?: string;
		startedAt?: string;
		completedAt?: string;
	}>;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
	designSystemId?: string;
	revisionId?: string;
	error?: string;
	message?: string;
}

export interface DesignSystemTokenContractRebuild {
	decision: {
		designSystemId: string;
		available: boolean;
		recommended: boolean;
		forced: boolean;
		reason: string;
		triggers: string[];
		reportPath?: string;
		grade?: DesignSystemTokenContractGrade;
		score?: number;
		sourceBackedA1?: number;
		requiredA1?: number;
		fallbackTokens?: number;
		selfCheckOk?: boolean;
		weakTokens?: Array<{
			name: string;
			layer?: string;
			confidence: string;
			reason: string;
			sources: string[];
		}>;
	};
	job?: DesignSystemGenerationJob;
}

/** `POST /api/design-systems/import/{github,local,shadcn}` and `/install`. */
export interface ImportDesignSystemResponse {
	designSystem: DesignSystem;
	tokenContractRebuild?: DesignSystemTokenContractRebuild;
}

// ── Skills and design templates ─────────────────────────────────────────────
// apps/daemon/src/routes/static-resource.ts (GET /api/skills, /api/skills/:id,
//   /api/design-templates, /api/skills/:id/example)
// packages/contracts/src/api/registry.ts (SkillSummary)

export type SkillMode = "utility" | "prototype" | "deck" | "template" | "design-system" | "image" | "video" | "audio";
export type SkillSurface = "web" | "image" | "video" | "audio";
export type SkillSource = "built-in" | "user";
export type SkillCritiquePolicy = "required" | "opt-in" | "opt-out" | null;

export interface Skill {
	id: string;
	name: string;
	displayName?: Record<string, string>;
	description: string;
	descriptionI18n?: Record<string, string>;
	triggers: string[];
	mode: SkillMode;
	surface?: SkillSurface;
	platform?: "desktop" | "mobile" | null;
	scenario?: string | null;
	category?: string | null;
	source?: SkillSource;
	previewType: string;
	designSystemRequired: boolean;
	defaultFor: string[];
	upstream: string | null;
	featured?: number | null;
	fidelity?: "wireframe" | "high-fidelity" | null;
	speakerNotes?: boolean | null;
	animations?: boolean | null;
	craftRequires?: string[];
	examplePrompt: string;
	examplePromptI18n?: Record<string, string>;
	aggregatesExamples: boolean;
	critiquePolicy?: SkillCritiquePolicy;
	/** The bulk list computes this from `body`; the single-item detail omits it. */
	hasBody?: boolean;
	teamSynced?: boolean;
}

/** `GET /api/skills/:id` returns the skill itself with its SKILL.md body. */
export interface SkillDetail extends Skill {
	body: string;
}

export interface SkillsResponse {
	skills: Skill[];
}

/** Design templates reuse the skill shape from a separate registry root. */
export type DesignTemplate = Skill;

export interface DesignTemplatesResponse {
	designTemplates: DesignTemplate[];
}

// ── Prompt templates ────────────────────────────────────────────────────────
// apps/daemon/src/routes/static-resource.ts (GET /api/prompt-templates strips `prompt`)
// apps/daemon/src/media/prompt-templates.ts (PromptTemplate)

export interface PromptTemplateSource {
	repo: string;
	license: string;
	author?: string;
	url?: string;
}

export interface PromptTemplate {
	id: string;
	surface: "image" | "video";
	title: string;
	summary: string;
	category: string;
	tags: string[];
	model?: string;
	aspect?: string;
	previewImageUrl?: string;
	previewVideoUrl?: string;
	source: PromptTemplateSource;
}

export interface PromptTemplatesResponse {
	promptTemplates: PromptTemplate[];
}

/** Surfaces the daemon's prompt-template routes accept. */
export const PROMPT_TEMPLATE_SURFACES = ["image", "video"] as const;

export type PromptTemplateSurface = (typeof PROMPT_TEMPLATE_SURFACES)[number];

export function isPromptTemplateSurface(value: unknown): value is PromptTemplateSurface {
	return value === "image" || value === "video";
}

/**
 * One template with its body: `GET /api/prompt-templates/:surface/:id` answers `{ promptTemplate }`
 * with the `prompt` the list route strips.
 */
export interface PromptTemplateDetail extends PromptTemplate {
	prompt: string;
}

export interface PromptTemplateResponse {
	promptTemplate: PromptTemplateDetail;
}

// ── Project templates ───────────────────────────────────────────────────────
// apps/daemon/src/routes/project/index.ts (GET /api/templates)
// apps/daemon/src/db.ts (normalizeTemplate)

export interface ProjectTemplateFile {
	name: string;
	content: string;
}

export interface ProjectTemplate {
	id: string;
	name: string;
	description?: string;
	sourceProjectId?: string;
	files: ProjectTemplateFile[];
	createdAt: number;
}

export interface TemplatesResponse {
	templates: ProjectTemplate[];
}

// ── Plugins ─────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/plugins/index.ts (GET /api/plugins, /api/plugins/:id,
//   POST /api/plugins/install (SSE), /api/plugins/:id/apply, .../uninstall)
// packages/contracts/src/plugins/installed.ts (InstalledPluginRecordSchema)
// packages/contracts/src/plugins/manifest.ts (PluginManifestSchema)
// apps/daemon/src/plugins/installer.ts (UninstallResult)
// apps/daemon/src/plugins/apply.ts (ApplyResult)

export type PluginSourceKind = "bundled" | "user" | "project" | "marketplace" | "github" | "url" | "local";
export type TrustTier = "bundled" | "trusted" | "restricted";
export type MarketplaceTrust = "official" | "trusted" | "restricted";
export type PluginTaskKind = "new-generation" | "code-migration" | "figma-migration" | "tune-collab";

/** The subset of plugin.v1 frontmatter the proxy surfaces; unknown keys pass through. */
export interface PluginManifest {
	specVersion?: string;
	name: string;
	title?: string;
	version: string;
	description?: string;
	author?: { name?: string; url?: string };
	license?: string;
	homepage?: string;
	icon?: string;
	tags?: string[];
	od?: {
		kind?: "skill" | "scenario" | "atom" | "bundle";
		taskKind?: PluginTaskKind;
		mode?: string;
		platform?: string;
		scenario?: string;
		preview?: {
			type?: string;
			entry?: string;
			poster?: string;
			video?: string;
			gif?: string;
			motion?: "scroll" | "deck" | "static";
		};
		useCase?: { query?: string; exampleOutputs?: Array<{ path: string; title?: string }> };
	};
	[key: string]: unknown;
}

export interface Plugin {
	id: string;
	title: string;
	version: string;
	sourceKind: PluginSourceKind;
	source: string;
	pinnedRef?: string;
	sourceDigest?: string;
	sourceMarketplaceId?: string;
	sourceMarketplaceEntryName?: string;
	sourceMarketplaceEntryVersion?: string;
	marketplaceTrust?: MarketplaceTrust;
	resolvedSource?: string;
	resolvedRef?: string;
	manifestDigest?: string;
	archiveIntegrity?: string;
	trust: TrustTier;
	capabilitiesGranted: string[];
	manifest: PluginManifest;
	fsPath: string;
	installedAt: number;
	updatedAt: number;
}

export interface PluginsResponse {
	plugins: Plugin[];
}

/** Frozen apply-time view of a plugin; persisted verbatim in snapshots. */
export interface AppliedPluginSnapshot {
	snapshotId: string;
	pluginId: string;
	pluginSpecVersion?: string;
	pluginVersion: string;
	manifestSourceDigest: string;
	sourceMarketplaceId?: string;
	sourceMarketplaceEntryName?: string;
	sourceMarketplaceEntryVersion?: string;
	marketplaceTrust?: MarketplaceTrust;
	resolvedSource?: string;
	resolvedRef?: string;
	archiveIntegrity?: string;
	pinnedRef?: string;
	inputs: Record<string, string | number | boolean>;
	capabilitiesGranted: string[];
	capabilitiesRequired: string[];
	assetsStaged: unknown[];
	taskKind: PluginTaskKind;
	appliedAt: number;
	connectorsRequired: unknown[];
	connectorsResolved: unknown[];
	mcpServers: unknown[];
	pluginTitle?: string;
	pluginDescription?: string;
	query?: string;
	status: "fresh" | "stale";
}

/** `POST /api/plugins/:id/apply` — `ApplyResult` plus the daemon's envelope. */
export interface PluginApplyResponse {
	ok: true;
	query: string;
	trust: "trusted" | "restricted";
	capabilitiesGranted: string[];
	capabilitiesRequired: string[];
	appliedPlugin: AppliedPluginSnapshot;
	projectMetadata: {
		name?: string;
		skillId?: string;
		designSystemId?: string;
		craftRequires?: string[];
		taskKind?: PluginTaskKind;
	};
	warnings: string[];
	manifestSourceDigest: string;
	contextItems?: unknown[];
	inputs?: unknown[];
	assets?: unknown[];
	mcpServers?: unknown[];
	pipeline?: unknown;
	genuiSurfaces?: unknown[];
}

/** `POST /api/plugins/:id/uninstall` — `plugins.uninstallPlugin` result. */
export interface PluginUninstallResponse {
	ok: boolean;
	removedFolder?: string;
	warning?: string;
}

// ── Brands ──────────────────────────────────────────────────────────────────
// apps/daemon/src/brand-routes.ts (GET /api/brands, /api/brands/:id,
//   POST /api/brands, /api/brands/:id/finalize, .../extract-from-html)
// packages/contracts/src/api/brands.ts

export type BrandColorRole =
	| "background"
	| "surface"
	| "foreground"
	| "muted"
	| "border"
	| "accent"
	| "accent-secondary";

export interface BrandColor {
	role: BrandColorRole;
	/** Lowercase #rrggbb. */
	hex: string;
	/** oklch() string; empty in the provisional kit. */
	oklch: string;
	name: string;
	usage: string;
}

export interface BrandFontSpec {
	family: string;
	fallbacks: string[];
	weights: number[];
	googleFontsUrl?: string;
	notes?: string;
}

export interface BrandVoice {
	adjectives: string[];
	tone: string;
	messagingPillars: string[];
	vocabulary: { use: string[]; avoid: string[] };
}

export interface BrandImagerySample {
	file: string;
	kind?: string;
	caption?: string;
}

export interface BrandImagery {
	style: string;
	subjects: string[];
	treatment: string;
	avoid: string[];
	samples?: BrandImagerySample[];
}

export interface BrandLayout {
	radius: string;
	borderWeight: string;
	spacing: string;
	postureRules: string[];
}

export interface BrandSeedOverrides {
	colorPrimary?: string;
	colorSuccess?: string;
	colorWarning?: string;
	colorError?: string;
	colorInfo?: string;
	colorLink?: string;
	colorTextBase?: string;
	colorBgBase?: string;
	fontFamily?: string;
	fontFamilyCode?: string;
	fontSize?: number;
	borderRadius?: number;
	sizeUnit?: number;
	sizeStep?: number;
	controlHeight?: number;
	lineWidth?: number;
	motionUnit?: number;
	motionBase?: number;
	wireframe?: boolean;
	motion?: boolean;
}

/** The canonical brand kit written by extraction/finalize. */
export interface Brand {
	name: string;
	tagline: string;
	description: string;
	sourceUrl: string;
	logo: {
		primary: string | null;
		alternates: string[];
		notes: string;
	};
	colors: BrandColor[];
	typography: {
		display: BrandFontSpec;
		body: BrandFontSpec;
		mono?: BrandFontSpec;
	};
	voice: BrandVoice;
	imagery: BrandImagery;
	layout: BrandLayout;
	seed?: BrandSeedOverrides;
}

export type BrandStatus = "extracting" | "needs_input" | "ready" | "failed";

/** Server-written lifecycle record stored next to brand.json. */
export interface BrandMeta {
	id: string;
	sourceUrl: string;
	createdAt: number;
	updatedAt: number;
	status: BrandStatus;
	error?: string;
	extractionTerminalRunId?: string;
	extractionTerminalError?: string;
	designSystemId?: string;
	locale?: string;
	projectId?: string;
	extractionConversationId?: string;
	extractionRunId?: string;
	systemFiles?: string[];
	blocked?: boolean;
	blockedReason?: string;
	conversationId?: string;
	extractionTranscriptMessageId?: string;
	extractionTranscriptUserMessageId?: string;
	extractionStartedAt?: number;
	extractionAttemptId?: string;
}

export interface BrandSummary {
	meta: BrandMeta;
	brand: Brand | null;
}

export interface BrandsResponse {
	brands: BrandSummary[];
}

export interface BrandDetailResponse {
	meta: BrandMeta;
	brand: Brand | null;
	/** Prose brand guide markdown, when present. */
	guide: string | null;
}

/** `POST /api/brands` — the reserved ids returned before extraction runs. */
export interface BrandExtractStartResponse {
	id: string;
	projectId: string;
	conversationId: string;
	sourceUrl: string;
	status: BrandStatus;
	designSystemId?: string;
	brandName?: string;
}

/** `POST /api/brands/:id/finalize` and `.../extract-from-html`. */
export interface BrandFinalizeResponse {
	id: string;
	brand: Brand;
	designSystemId: string;
	projectId: string;
	files: string[];
}

/**
 * `POST /brands/extract` starts an extraction. A URL-only request returns the
 * reserved ids ({@link BrandExtractStartResponse}); a request carrying rendered
 * `html` finishes the pipeline and returns the registered kit
 * ({@link BrandFinalizeResponse}).
 */
export type ExtractBrandResponse = BrandExtractStartResponse | BrandFinalizeResponse;

// ── Live artifacts ──────────────────────────────────────────────────────────
// apps/daemon/src/routes/live-artifact.ts (GET /api/live-artifacts,
//   /:artifactId/preview, POST /:artifactId/refresh)
// packages/contracts/src/api/live-artifacts.ts

export type LiveArtifactJsonValue =
	| string
	| number
	| boolean
	| null
	| LiveArtifactJsonValue[]
	| { [key: string]: LiveArtifactJsonValue };
export interface LiveArtifactJsonObject {
	[key: string]: LiveArtifactJsonValue;
}

export type LiveArtifactStatus = "active" | "archived" | "error";
export type LiveArtifactRefreshStatus = "never" | "idle" | "running" | "succeeded" | "failed";
export type LiveArtifactPreviewType = "html" | "jsx" | "markdown";
export type LiveArtifactSourceType = "local_file" | "daemon_tool" | "connector_tool";
export type LiveArtifactConnectorApprovalPolicy = "read_only_auto" | "manual_refresh_granted_for_read_only";
export type LiveArtifactRefreshPermission = "none" | "manual_refresh_granted_for_read_only";
export type LiveArtifactOutputTransform = "identity" | "compact_table" | "metric_summary";
export type LiveArtifactProvenanceGenerator = "agent" | "refresh_runner";
export type LiveArtifactProvenanceSourceType = "connector" | "local_file" | "user_input" | "derived";

export interface LiveArtifactPreview {
	type: LiveArtifactPreviewType;
	entry: string;
}

export interface LiveArtifactSource {
	type: LiveArtifactSourceType;
	toolName?: string;
	input: LiveArtifactJsonObject;
	connector?: {
		connectorId: string;
		accountLabel?: string;
		toolName: string;
		approvalPolicy?: LiveArtifactConnectorApprovalPolicy;
	};
	outputMapping?: {
		dataPaths?: Array<{ from: string; to: string }>;
		transform?: LiveArtifactOutputTransform;
	};
	refreshPermission: LiveArtifactRefreshPermission;
}

export interface LiveArtifactDocument {
	format: "html_template_v1";
	templatePath: "template.html";
	generatedPreviewPath: "index.html";
	dataPath: "data.json";
	dataJson: LiveArtifactJsonObject;
	dataSchemaJson?: LiveArtifactJsonObject;
	sourceJson?: LiveArtifactSource;
}

export interface LiveArtifactProvenanceSource {
	label: string;
	type: LiveArtifactProvenanceSourceType;
	ref?: string;
}

export interface LiveArtifactProvenance {
	generatedAt: string;
	generatedBy: LiveArtifactProvenanceGenerator;
	notes?: string;
	sources: LiveArtifactProvenanceSource[];
}

export interface LiveArtifact {
	schemaVersion: 1;
	id: string;
	projectId: string;
	sessionId?: string;
	createdByRunId?: string;
	title: string;
	slug: string;
	status: LiveArtifactStatus;
	pinned: boolean;
	preview: LiveArtifactPreview;
	refreshStatus: LiveArtifactRefreshStatus;
	createdAt: string;
	updatedAt: string;
	lastRefreshedAt?: string;
	document: LiveArtifactDocument;
}

export type LiveArtifactSummary = Omit<LiveArtifact, "document"> & { hasDocument: boolean };

export interface LiveArtifactsResponse {
	artifacts: LiveArtifactSummary[];
}

export interface LiveArtifactRefreshResponse {
	artifact: LiveArtifact;
	refresh: {
		id: string;
		status: "succeeded";
		refreshedSourceCount: number;
	};
}

// ── Media ───────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/media.ts (GET /api/media/models, GET /api/projects/:id/media/tasks,
//   POST /api/projects/:id/media/generate, POST /api/media/tasks/:id/wait)
// apps/daemon/src/media/models.ts (MediaProvider / MediaModel / catalogues)
// packages/contracts/src/api/media.ts (ProjectMediaTask)

export type AudioKind = "music" | "speech" | "sfx";

export interface MediaProvider {
	id: string;
	label: string;
	hint: string;
	integrated: boolean;
	defaultBaseUrl?: string;
	docsUrl?: string;
	credentialsRequired?: boolean;
	settingsVisible?: boolean;
	supportsCustomModel?: boolean;
	customModelPlaceholder?: string;
}

export interface MediaModel {
	id: string;
	label: string;
	hint: string;
	provider: string;
	caps: string[];
	default?: boolean;
}

/** Static catalogue: `GET /api/media/models`. */
export interface MediaModelsResponse {
	providers: MediaProvider[];
	image: MediaModel[];
	video: MediaModel[];
	audio: Record<AudioKind, MediaModel[]>;
	aspects: string[];
	videoLengthsSec: number[];
	audioDurationsSec: number[];
}

/** `GET /api/media/models?cloud=true` — the per-workspace Vela catalogue. */
export interface CloudMediaModelsResponse {
	source: "account_workspace_catalogue";
	video: MediaModel[];
	image?: MediaModel[];
}

export type MediaTaskStatus = "queued" | "running" | "done" | "failed" | "interrupted";

export const MEDIA_FAILURE_NEXT_STEPS = [
	"revise-request",
	"switch-model",
	"open-settings",
	"sign-in",
	"add-credit",
	"confirm-paid-resubmission",
	"retry-later",
	"update-app",
	"unsupported",
	"contact-support",
] as const;
export type MediaFailureNextStep = (typeof MEDIA_FAILURE_NEXT_STEPS)[number];

/** OMP confirmation plus the daemon's generation options (apps/daemon/src/media/index.ts). */
export interface GenerateMediaRequest {
	/** Acknowledge provider use and possible charges for this submission only. Not forwarded. */
	confirm: true;
	surface: "image" | "video" | "audio";
	model: string;
	prompt?: string;
	output?: string;
	aspect?: string;
	quality?: string;
	resolution?: string;
	length?: number;
	duration?: number;
	voice?: string;
	audioKind?: AudioKind;
	language?: string;
	loop?: boolean;
	promptInfluence?: number;
	compositionDir?: string;
	/** Primary and additional reference images are project-relative file names, not URLs or bytes. */
	image?: string;
	images?: string[];
}

export interface GenerateMediaResponse {
	taskId: string;
	status: "queued" | "running";
	startedAt: number;
}

export interface WaitMediaTaskRequest {
	since?: number;
	timeoutMs?: number;
}

/** apps/daemon/src/media/task-store.ts: mediaTaskSnapshot returns a delta, not a task-list row. */
export interface WaitMediaTaskResponse extends Pick<
	ProjectMediaTask,
	"taskId" | "status" | "startedAt" | "endedAt" | "progress"
> {
	nextSince: number;
	file?: ProjectMediaTaskFile | null;
	error?: ProjectMediaTaskError | null;
}

export interface ProjectMediaTaskFile {
	name: string;
	size?: number;
	mtime?: number;
	kind?: string;
	mime?: string;
	/** Generation provenance from apps/daemon/src/media/index.ts; never raw provider diagnostics. */
	model?: string;
	surface?: string;
	providerId?: string;
	intentionalStub?: boolean;
	usedStubFallback?: boolean;
	warnings?: string[];
}

export interface ProjectMediaTaskError {
	message: string;
	status?: number;
	code?: string;
	subject?: "prompt" | "input_image" | "output_image";
	retryable?: boolean;
	nextStep?: MediaFailureNextStep;
	/** Why the provider refused the task for billing (open daemon string, at most 120 characters). */
	billingReason?: string;
	/** Where to top up; absolute https (http only on loopback), credential-free, at most 2048 characters. */
	rechargeUrl?: string;
}

/** One task row consumed by the per-output progress UI. */
export interface ProjectMediaTask {
	taskId: string;
	sequence?: number;
	batchId?: string;
	batchIndex?: number;
	batchSize?: number;
	runId?: string;
	status: MediaTaskStatus;
	startedAt: number;
	endedAt: number | null;
	elapsed: number;
	surface?: string;
	model?: string;
	progress: string[];
	progressCount: number;
	file?: ProjectMediaTaskFile;
	error?: ProjectMediaTaskError;
}

export interface ProjectMediaTasksResponse {
	tasks: ProjectMediaTask[];
}

// ── Routines ────────────────────────────────────────────────────────────────
// apps/daemon/src/routes/routine.ts (GET /api/routines, POST /api/routines/:id/run)
// packages/contracts/src/api/routines.ts

export type RoutineScheduleKind = "hourly" | "daily" | "weekdays" | "weekly";
/** Sunday=0 .. Saturday=6, mirroring JS Date.getDay(). */
export type RoutineWeekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface RoutineHourlySchedule {
	kind: "hourly";
	minute: number;
}

export interface RoutineDailySchedule {
	kind: "daily";
	/** 24h "HH:MM" wall-clock time in `timezone`. */
	time: string;
	timezone: string;
}

export interface RoutineWeekdaysSchedule {
	kind: "weekdays";
	time: string;
	timezone: string;
}

export interface RoutineWeeklySchedule {
	kind: "weekly";
	time: string;
	timezone: string;
	weekday: RoutineWeekday;
}

export type RoutineSchedule =
	| RoutineHourlySchedule
	| RoutineDailySchedule
	| RoutineWeekdaysSchedule
	| RoutineWeeklySchedule;

export type RoutineProjectMode = "create_each_run" | "reuse";

export type RoutineProjectTarget = { mode: "create_each_run" } | { mode: "reuse"; projectId: string };

export type RoutineRunStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";
export type RoutineRunTrigger = "manual" | "scheduled";

export interface RoutineLastRunSummary {
	runId: string;
	status: RoutineRunStatus;
	trigger: RoutineRunTrigger;
	startedAt: number;
	completedAt?: number;
	projectId: string;
	conversationId: string;
	agentRunId: string;
	summary?: string;
	error?: string;
	errorCode?: string;
}

/** Run-context selection persisted on a routine; workspace-owned keys pass through. */
export interface RoutineContextSelection {
	workspaceScope?: unknown | null;
	[key: string]: unknown;
}

export interface Routine {
	id: string;
	name: string;
	prompt: string;
	schedule: RoutineSchedule;
	target: RoutineProjectTarget;
	skillId: string | null;
	agentId: string | null;
	context?: RoutineContextSelection;
	enabled: boolean;
	nextRunAt: number | null;
	lastRun: RoutineLastRunSummary | null;
	createdAt: number;
	updatedAt: number;
}

export interface RoutineRun {
	id: string;
	routineId: string;
	trigger: RoutineRunTrigger;
	status: RoutineRunStatus;
	projectId: string;
	conversationId: string;
	agentRunId: string;
	startedAt: number;
	completedAt: number | null;
	summary: string | null;
	error: string | null;
	errorCode: string | null;
}

export interface RoutinesResponse {
	routines: Routine[];
}

/** `POST /api/routines/:id/run` (202) — aside from `pinned` contracts. */
export interface RunRoutineResponse {
	routine: Routine;
	run: RoutineRun | null;
	projectId: string;
	conversationId: string;
	agentRunId: string;
}

/**
 * Response body per proxy action in this area. HTML previews (design system,
 * skill example, live artifact) and the plugin-install SSE stream are raw
 * responses.
 */
export interface CatalogResponses {
	designSystems: DesignSystemsResponse;
	designSystem: DesignSystemResponse;
	designSystemPreview: Response;
	designSystemShowcase: Response;
	importDesignSystem: ImportDesignSystemResponse;
	skills: SkillsResponse;
	skill: SkillDetail;
	skillExample: Response;
	plugins: PluginsResponse;
	plugin: Plugin;
	installPlugin: Response;
	applyPlugin: PluginApplyResponse;
	uninstallPlugin: PluginUninstallResponse;
	templates: TemplatesResponse;
	designTemplates: DesignTemplatesResponse;
	promptTemplates: PromptTemplatesResponse;
	promptTemplate: PromptTemplateResponse;
	brands: BrandsResponse;
	brand: BrandDetailResponse;
	extractBrand: ExtractBrandResponse;
	liveArtifacts: LiveArtifactsResponse;
	liveArtifactPreview: Response;
	refreshLiveArtifact: LiveArtifactRefreshResponse;
	mediaModels: MediaModelsResponse | CloudMediaModelsResponse;
	mediaTasks: ProjectMediaTasksResponse;
	generateMedia: GenerateMediaResponse;
	waitMediaTask: WaitMediaTaskResponse;
	routines: RoutinesResponse;
	runRoutine: RunRoutineResponse;
}
