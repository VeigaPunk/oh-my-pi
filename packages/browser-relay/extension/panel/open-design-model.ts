/** UI-facing Open Design data. The proxy adapter owns daemon DTO and envelope normalization. */
import type { WorkerClient } from "./worker-client";

export interface OpenDesignStatus {
	reachable: boolean;
	daemonUrl: string;
	version?: string;
}

export interface OpenDesignProject {
	id: string;
	name: string;
	summary?: string;
	updatedAt?: string | number;
}

export interface OpenDesignSystem {
	id: string;
	name: string;
	category?: string;
	summary?: string;
	swatches: readonly string[];
}

export interface OpenDesignSkill {
	id: string;
	name: string;
	description?: string;
	designSystemRequired?: boolean;
}

export interface OpenDesignAgent {
	id: string;
	name: string;
}

export interface OpenDesignPlugin {
	id: string;
	name: string;
	version?: string;
	description?: string;
}

export interface OpenDesignRun {
	id: string;
	projectId?: string;
	status: string;
}

export interface OpenDesignRunEvent {
	event: string;
	data: string;
	id?: string;
}

export type OpenDesignExportFormat = "html" | "pdf" | "pptx" | "mp4" | "zip" | "image";

export interface OpenDesignDownload {
	blob: Blob;
	filename: string;
}

export interface OpenDesignPreview {
	contentType: string;
	/** HTML or a safe static rendering of a document preview. */
	html?: string;
	/** Image, video, PDF or other media for a sandboxed blob-URL iframe. */
	blob?: Blob;
	/** Scope-addressed HTML entry; loads the entry and sibling assets without request headers. */
	url?: string;
	/** Epoch ms after which the scope no longer authorizes; re-mint before showing it again. */
	expiresAt?: number;
}

export type OpenDesignClipTarget =
	| { kind: "new"; name: string }
	| { kind: "existing"; projectId: string }
	| { kind: "brand"; name: string };

export interface OpenDesignClipInput {
	url: string;
	title: string;
	html: string;
	/** Idempotency key for a clip into a new project: a retry after a lost response lands in the same project. */
	clientRequestId?: string;
	selectionHtml?: string;
	screenshotPng?: string;
	target: OpenDesignClipTarget;
}

export interface OpenDesignRunInput {
	projectId: string;
	skillId: string;
	designSystemId: string;
	agentId: string;
	prompt: string;
	/** Plugin the daemon resolves into an immutable snapshot for this run. */
	pluginId?: string;
}

/** Narrow gateway used by the panel; production wraps the authenticated proxy browser client. */
export interface OpenDesignGateway {
	status(): Promise<OpenDesignStatus>;
	projects(): Promise<readonly OpenDesignProject[]>;
	designSystems(): Promise<readonly OpenDesignSystem[]>;
	skills(): Promise<readonly OpenDesignSkill[]>;
	agents(): Promise<readonly OpenDesignAgent[]>;
	plugins(): Promise<readonly OpenDesignPlugin[]>;
	clip(input: OpenDesignClipInput): Promise<void>;
	startRun(input: OpenDesignRunInput): Promise<OpenDesignRun>;
	run(runId: string): Promise<OpenDesignRun>;
	cancelRun(runId: string): Promise<OpenDesignRun>;
	runEvents(runId: string, signal: AbortSignal): AsyncIterable<OpenDesignRunEvent>;
	preview(projectId: string): Promise<OpenDesignPreview>;
	exportProject(projectId: string, format: OpenDesignExportFormat): Promise<OpenDesignDownload>;
	/** Check that `pluginId` can be applied; the daemon creates the run's snapshot when the run starts. */
	applyPlugin(projectId: string, pluginId: string): Promise<void>;
	duplicateProject(projectId: string): Promise<OpenDesignProject>;
	deleteProject(projectId: string): Promise<void>;
}

/** Called after every relay reconnect so short-lived pairing credentials are never persisted or reused. */
export type OpenDesignGatewayFactory = (worker: WorkerClient) => Promise<OpenDesignGateway>;
