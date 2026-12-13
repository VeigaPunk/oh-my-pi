/** OMP's media boundary. The daemon owns model capabilities, provider credentials and execution. */
import { readResponseText } from "./body";
import { OpenDesignError } from "./client";
import {
	hasMediaConfirmation,
	MEDIA_CONFIRMATION_REQUIRED,
	MEDIA_FAILURE_NEXT_STEPS,
	type ProjectMediaTask,
	type ProjectMediaTaskError,
	type ProjectMediaTaskFile,
	type WaitMediaTaskRequest,
	type WaitMediaTaskResponse,
} from "./contract";
import { externalLinkUrl, isProjectRelativePath, isRecord } from "./validation";

/** Aggregate bound across the primary and extra references. Individual models may accept fewer. */
const MAX_REFERENCES = 16;
const MAX_WAIT_MS = 25_000;
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp)$/i;

/** The daemon trims and resolves these on its filesystem. Also reject drive letters and URI schemes. */
function mediaPath(value: unknown): value is string {
	return isProjectRelativePath(value) && value === value.trim() && !/^(?:~|[a-z][\w+.-]*(?::|%3a))/i.test(value);
}

function reference(value: unknown): value is string {
	return mediaPath(value) && IMAGE_EXTENSION.test(value);
}

function invalid(message: string): never {
	throw new OpenDesignError("BAD_REQUEST", message, 400);
}

/** Copy only a closed JSON shape. Never forward the confirmation or caller-controlled transport fields. */
export function generationBody(value: unknown): Record<string, unknown> {
	if (!isRecord(value) || !hasMediaConfirmation(value)) invalid(MEDIA_CONFIRMATION_REQUIRED);
	const { confirm: _confirm, ...body } = value;
	const { surface, model } = body;
	if (surface !== "image" && surface !== "video" && surface !== "audio")
		invalid("surface must be image, video or audio");
	// Model ids can be namespaced paths, including models not in the static catalogue.
	if (!isProjectRelativePath(model) || /\s|[?#]|:\/\/|^(?:~|[a-z]:|data:|file:|https?:)/i.test(model))
		invalid("A media model id is required, not a URL or host path");
	for (const [field, item] of Object.entries(body)) {
		switch (field) {
			case "surface":
			case "model":
				break;
			case "prompt":
			case "aspect":
			case "quality":
			case "resolution":
			case "voice":
			case "language":
				if (typeof item !== "string") invalid(`${field} must be a string`);
				break;
			case "length":
			case "duration":
			case "promptInfluence":
				if (!Number.isFinite(item)) invalid(`${field} must be a finite number`);
				break;
			case "loop":
				if (typeof item !== "boolean") invalid("loop must be a boolean");
				break;
			case "audioKind":
				if (item !== "music" && item !== "speech" && item !== "sfx")
					invalid("audioKind must be music, speech or sfx");
				break;
			case "output":
			case "compositionDir":
				if (!mediaPath(item)) invalid(`${field} must be a project-relative path`);
				break;
			case "image":
				if (!reference(item)) invalid("image must name a project PNG, JPEG, WebP or GIF");
				break;
			case "images":
				if (!Array.isArray(item) || item.length + (body.image === undefined ? 0 : 1) > MAX_REFERENCES) {
					invalid(`images must be an array with at most ${MAX_REFERENCES} references including image`);
				}
				// Materialize the validated strings; do not serialize an array's custom toJSON.
				body.images = Array.from(item, path => {
					if (!reference(path)) invalid("images must name project PNG, JPEG, WebP or GIF files");
					return path;
				});
				break;
			default:
				invalid("Unsupported media generation field");
		}
	}
	return body;
}

export function waitBody(value: unknown = {}): WaitMediaTaskRequest {
	if (!isRecord(value) || Object.keys(value).some(key => key !== "since" && key !== "timeoutMs")) {
		invalid("Media wait accepts only since and timeoutMs");
	}
	const { since = 0, timeoutMs = MAX_WAIT_MS } = value;
	if (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0)
		invalid("since must be a non-negative integer");
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) invalid("timeoutMs must be a finite number");
	return { since, timeoutMs: Math.max(0, Math.min(MAX_WAIT_MS, timeoutMs)) };
}

function invalidResponse(outcomeUnknown = false): never {
	throw new OpenDesignError("INVALID_RESPONSE", "Open Design returned an invalid media task", 502, { outcomeUnknown });
}

function taskFile(value: unknown, redact: Redact, outcomeUnknown = false): ProjectMediaTaskFile {
	if (!isRecord(value) || !mediaPath(value.name)) invalidResponse(outcomeUnknown);
	const file: ProjectMediaTaskFile = { name: value.name };
	if (typeof value.size === "number" && Number.isFinite(value.size)) file.size = value.size;
	if (typeof value.mtime === "number" && Number.isFinite(value.mtime)) file.mtime = value.mtime;
	if (typeof value.kind === "string") file.kind = value.kind.slice(0, 64);
	if (typeof value.mime === "string") file.mime = value.mime.slice(0, 128);
	if (typeof value.surface === "string") file.surface = value.surface.slice(0, 64);
	if (typeof value.model === "string") file.model = value.model.slice(0, 1024);
	if (typeof value.providerId === "string") file.providerId = value.providerId.slice(0, 128);
	if (typeof value.intentionalStub === "boolean") file.intentionalStub = value.intentionalStub;
	if (typeof value.usedStubFallback === "boolean") file.usedStubFallback = value.usedStubFallback;
	if (Array.isArray(value.warnings))
		file.warnings = value.warnings
			.slice(0, 8)
			.filter(item => typeof item === "string")
			.map(redact);
	return file;
}

type Redact = (message: string) => string;

/** Daemon billing reasons are short tokens (`insufficient_balance`, …); the contract leaves them open. */
const MAX_BILLING_REASON_LENGTH = 120;

function taskError(value: unknown, redact: Redact, outcomeUnknown = false): ProjectMediaTaskError {
	if (!isRecord(value) || typeof value.message !== "string") invalidResponse(outcomeUnknown);
	const error: ProjectMediaTaskError = { message: redact(value.message) };
	if (typeof value.code === "string") error.code = redact(value.code);
	if (typeof value.status === "number") error.status = value.status;
	if (typeof value.retryable === "boolean") error.retryable = value.retryable;
	if (value.subject === "prompt" || value.subject === "input_image" || value.subject === "output_image")
		error.subject = value.subject;
	const nextStep = MEDIA_FAILURE_NEXT_STEPS.find(step => step === value.nextStep);
	if (nextStep) error.nextStep = nextStep;
	if (typeof value.billingReason === "string" && value.billingReason.length > 0)
		error.billingReason = redact(value.billingReason.slice(0, MAX_BILLING_REASON_LENGTH));
	// Never through `redact`: its URL scrub turns any link with a query string into `[url]`.
	const rechargeUrl = externalLinkUrl(value.rechargeUrl);
	if (rechargeUrl) error.rechargeUrl = rechargeUrl;
	return error;
}

/** A validated list row; optional fields are copied only when present and every string is bounded. */
type ProjectMediaTaskRow = ProjectMediaTask;

function mediaTaskRow(value: unknown, redact: Redact, outcomeUnknown = false): ProjectMediaTaskRow {
	if (!isRecord(value)) invalidResponse(outcomeUnknown);
	const { taskId, status, startedAt, endedAt, elapsed, progress, progressCount } = value;
	if (
		typeof taskId !== "string" ||
		!/^[\w.-]{1,128}$/.test(taskId) ||
		/^\.+$/.test(taskId) ||
		(status !== "queued" &&
			status !== "running" &&
			status !== "done" &&
			status !== "failed" &&
			status !== "interrupted") ||
		typeof startedAt !== "number" ||
		!Number.isFinite(startedAt) ||
		typeof elapsed !== "number" ||
		!Number.isFinite(elapsed) ||
		(endedAt !== null && (typeof endedAt !== "number" || !Number.isFinite(endedAt))) ||
		typeof progressCount !== "number" ||
		!Number.isSafeInteger(progressCount) ||
		progressCount < 0 ||
		!Array.isArray(progress) ||
		progress.length > 8 ||
		!progress.every(line => typeof line === "string") ||
		progress.length > progressCount
	)
		invalidResponse(outcomeUnknown);
	const row: ProjectMediaTaskRow = {
		taskId,
		status,
		startedAt,
		endedAt,
		elapsed,
		progressCount,
		progress: progress.map(redact),
	};
	if (value.sequence !== undefined) {
		if (typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence)) invalidResponse(outcomeUnknown);
		row.sequence = value.sequence;
	}
	if (value.batchId !== undefined) {
		if (typeof value.batchId !== "string") invalidResponse(outcomeUnknown);
		row.batchId = value.batchId.slice(0, 128);
	}
	if (value.batchIndex !== undefined) {
		if (typeof value.batchIndex !== "number" || !Number.isSafeInteger(value.batchIndex) || value.batchIndex < 0)
			invalidResponse(outcomeUnknown);
		row.batchIndex = value.batchIndex;
	}
	if (value.batchSize !== undefined) {
		if (typeof value.batchSize !== "number" || !Number.isSafeInteger(value.batchSize) || value.batchSize < 0)
			invalidResponse(outcomeUnknown);
		row.batchSize = value.batchSize;
	}
	if (value.runId !== undefined) {
		if (typeof value.runId !== "string") invalidResponse(outcomeUnknown);
		row.runId = value.runId.slice(0, 128);
	}
	if (value.surface !== undefined) {
		if (typeof value.surface !== "string") invalidResponse(outcomeUnknown);
		row.surface = value.surface.slice(0, 64);
	}
	if (value.model !== undefined) {
		if (typeof value.model !== "string") invalidResponse(outcomeUnknown);
		row.model = value.model.slice(0, 1024);
	}
	if (value.file != null) row.file = taskFile(value.file, redact, outcomeUnknown);
	if (value.error != null) row.error = taskError(value.error, redact, outcomeUnknown);
	return row;
}

/** A provider failure is nested inside HTTP 200, including on the existing task-list route. */
export async function mediaResponse(
	response: Response,
	action: "generateMedia" | "waitMediaTask" | "mediaTasks",
	id: string,
	redact: Redact,
): Promise<object> {
	// Only `mediaTasks` is a read; a lost generate/wait body may hide a charged submission.
	const outcomeUnknown = action !== "mediaTasks";
	let data: unknown;
	try {
		data = JSON.parse(await readResponseText(response, { outcomeUnknown }));
	} catch (error) {
		// The reader owns abort (TIMEOUT) and unreadable-body (INVALID_RESPONSE) classification.
		if (error instanceof OpenDesignError) throw error;
		invalidResponse(outcomeUnknown);
	}
	if (!isRecord(data)) invalidResponse(outcomeUnknown);
	if (action === "mediaTasks") {
		if (!Array.isArray(data.tasks)) invalidResponse(outcomeUnknown);
		data.tasks = data.tasks.map(task => mediaTaskRow(task, redact, outcomeUnknown));
		return data;
	}
	const { taskId, startedAt, status } = data;
	if (
		typeof taskId !== "string" ||
		!/^[\w.-]{1,128}$/.test(taskId) ||
		/^\.+$/.test(taskId) ||
		typeof startedAt !== "number" ||
		!Number.isFinite(startedAt)
	)
		invalidResponse(outcomeUnknown);
	if (action === "generateMedia") {
		if (status !== "running" && status !== "queued") invalidResponse(outcomeUnknown);
		return { taskId, status, startedAt };
	}
	if (
		taskId !== id ||
		(status !== "queued" &&
			status !== "running" &&
			status !== "done" &&
			status !== "failed" &&
			status !== "interrupted")
	)
		invalidResponse(outcomeUnknown);
	const { progress, endedAt, nextSince = data.progressCount } = data;
	if (
		!Array.isArray(progress) ||
		!progress.every(line => typeof line === "string") ||
		(endedAt !== null && (typeof endedAt !== "number" || !Number.isFinite(endedAt))) ||
		typeof nextSince !== "number" ||
		!Number.isSafeInteger(nextSince) ||
		nextSince < 0
	)
		invalidResponse(outcomeUnknown);
	const snapshot: WaitMediaTaskResponse = {
		taskId,
		status,
		startedAt,
		endedAt,
		progress: progress.map(redact),
		nextSince,
	};
	if (status === "done" && data.file !== undefined)
		snapshot.file = data.file === null ? null : taskFile(data.file, redact, outcomeUnknown);
	if ((status === "failed" || status === "interrupted") && data.error !== undefined)
		snapshot.error = data.error === null ? null : taskError(data.error, redact, outcomeUnknown);
	return snapshot;
}
