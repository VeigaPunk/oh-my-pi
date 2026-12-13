/** UI-facing Open Design data. The proxy adapter owns daemon DTO and envelope normalization. */
import type { ProjectDeleteShareResidual } from "@oh-my-pi/open-design/contract";
import type { WorkerClient } from "./worker-client";

export interface OpenDesignStatus {
	reachable: boolean;
	daemonUrl: string;
	version?: string;
	auth?: boolean;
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
	/** False when the daemon found the runtime but it cannot start a run (missing auth, broken install). */
	available: boolean;
	/** Why an unavailable agent cannot run; absent when the daemon gave no explanation. */
	unavailableReason?: string;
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
	/** Stable across retries of the same logical start, so a lost response cannot create a second run. */
	clientRequestId?: string;
	/** Plugin the daemon resolves into an immutable snapshot for this run. */
	pluginId?: string;
}

/** Narrow gateway used by the panel; production wraps the authenticated proxy browser client. */
export interface OpenDesignGateway {
	/**
	 * Call `listener` after a refresh swaps this gateway's relay bearer or base URL in place: every preview scope the
	 * old bearer minted is revoked. Returns the unsubscribe.
	 */
	onCredentialRefresh(listener: () => void): () => void;
	status(signal?: AbortSignal): Promise<OpenDesignStatus>;
	projects(signal?: AbortSignal): Promise<readonly OpenDesignProject[]>;
	designSystems(signal?: AbortSignal): Promise<readonly OpenDesignSystem[]>;
	skills(signal?: AbortSignal): Promise<readonly OpenDesignSkill[]>;
	agents(signal?: AbortSignal): Promise<readonly OpenDesignAgent[]>;
	plugins(signal?: AbortSignal): Promise<readonly OpenDesignPlugin[]>;
	/** The clip's new project, or null when it went into an existing project or a brand. */
	clip(input: OpenDesignClipInput, signal?: AbortSignal): Promise<OpenDesignProject | null>;
	startRun(input: OpenDesignRunInput, signal?: AbortSignal): Promise<OpenDesignRun>;
	run(runId: string, signal?: AbortSignal): Promise<OpenDesignRun>;
	cancelRun(runId: string, signal?: AbortSignal): Promise<OpenDesignRun>;
	runEvents(runId: string, signal: AbortSignal, after?: string): AsyncIterable<OpenDesignRunEvent>;
	preview(projectId: string, signal?: AbortSignal): Promise<OpenDesignPreview>;
	exportProject(
		projectId: string,
		format: OpenDesignExportFormat,
		signal?: AbortSignal,
	): Promise<OpenDesignDownload>;
	/** Check that `pluginId` can be applied; the daemon creates the run's snapshot when the run starts. */
	applyPlugin(projectId: string, pluginId: string, signal?: AbortSignal): Promise<void>;
	duplicateProject(projectId: string, signal?: AbortSignal): Promise<OpenDesignProject>;
	/** Shared links the daemon kept live after deleting the project; empty when it removed all of them. */
	deleteProject(projectId: string, signal?: AbortSignal): Promise<readonly ProjectDeleteShareResidual[]>;
}

/** Called after every relay reconnect so short-lived pairing credentials are never persisted or reused. */
export type OpenDesignGatewayFactory = (worker: WorkerClient) => Promise<OpenDesignGateway>;
