/**
 * Production {@link OpenDesignGateway}: wraps the authenticated proxy browser
 * client and normalizes daemon DTOs into the panel's UI-facing shapes.
 *
 * The relay hands out an ephemeral proxy credential per connection. It is
 * injected into every request (JSON, raw preview, export, binary download and
 * SSE) and never logged, persisted or placed in a URL.
 */
import {
	createOpenDesignBrowserClient,
	readOpenDesignEvents,
	type OpenDesignBrowserClient,
	type OpenDesignBrowserFetch,
} from "@oh-my-pi/open-design/browser";
import { EXPORT_BYTE_LIMITS, exportByteLimit } from "@oh-my-pi/open-design/export-policy";
import { readBoundedBody } from "@oh-my-pi/open-design/stream";
import type {
	Agent,
	ClipTarget,
	DesignSystem,
	DocumentPreview,
	DocumentPreviewSection,
	Plugin,
	Project,
	ProjectDeleteShareResidual,
	Run,
	Skill,
} from "@oh-my-pi/open-design/contract";
import {
	OPEN_DESIGN_RELAY_AUTH_HEADER,
	OPEN_DESIGN_RELAY_AUTH_VALUE,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import { trustedOpenDesignBaseUrl, trustedOpenDesignPreviewUrl } from "../open-design-connection";
import type {
	OpenDesignAgent,
	OpenDesignClipInput,
	OpenDesignDownload,
	OpenDesignExportFormat,
	OpenDesignGateway,
	OpenDesignGatewayFactory,
	OpenDesignPlugin,
	OpenDesignPreview,
	OpenDesignProject,
	OpenDesignRun,
	OpenDesignRunEvent,
	OpenDesignRunInput,
	OpenDesignSkill,
	OpenDesignStatus,
	OpenDesignSystem,
} from "./open-design-model";
import { documentPreviewHtml, parseExportFilename } from "./open-design-gateway-utils";

const HTML_FILE = /\.(?:xhtml|html?)$/i;
const NON_STREAMING_DEADLINE_MS = 120_000;
/**
 * A preview is one rendered file, so it takes the document export budget. The relay strips `Content-Length` from
 * proxied replies (the body is re-streamed), so the only possible check is counting bytes as they arrive.
 */
const PREVIEW_BYTE_LIMIT = EXPORT_BYTE_LIMITS.html;

/**
 * A downloaded body as a Blob. `readBoundedBody` allocates its result (offset 0, exact length), but TS types the
 * return as `Uint8Array<ArrayBufferLike>`, which `BlobPart` refuses; the cast states what the reader guarantees.
 */
function blobOf(bytes: Uint8Array, type: string): Blob {
	return new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
}

const DOCUMENT_PREVIEW_KINDS: Readonly<Record<string, true>> = {
	pdf: true,
	document: true,
	presentation: true,
	spreadsheet: true,
};

/** Create the panel's gateway for one relay connection. */
export const createOpenDesignGateway: OpenDesignGatewayFactory = async worker => {
	const connection = await worker.request("openDesign", {});
	let baseUrl = trustedOpenDesignBaseUrl(connection.baseUrl);
	let authorization = `Bearer ${connection.token}`;
	let client: OpenDesignBrowserClient;
	let refreshing: Promise<void> | null = null;
	const credentialListeners = new Set<() => void>();
	const refreshAuthorization = async (): Promise<void> => {
		if (refreshing === null) {
			refreshing = worker.request("openDesign", {}).then(next => {
				const nextBaseUrl = trustedOpenDesignBaseUrl(next.baseUrl);
				const nextAuthorization = `Bearer ${next.token}`;
				// Only a new bearer or base URL kills the scopes minted so far; a refresh that hands back the same
				// credential must stay silent, or a persistent 401 would loop through listener re-mints.
				const changed = nextAuthorization !== authorization || nextBaseUrl !== baseUrl;
				authorization = nextAuthorization;
				if (nextBaseUrl !== baseUrl) {
					baseUrl = nextBaseUrl;
					client = createOpenDesignBrowserClient({ baseUrl, fetch: authorizedFetch });
				}
				if (changed) for (const listener of credentialListeners) listener();
			});
		}
		try {
			await refreshing;
		} finally {
			refreshing = null;
		}
	};
	const authorizedFetch: OpenDesignBrowserFetch = async (input, init = {}) => {
		const send = (target: string): Promise<Response> => {
			const headers = new Headers(init.headers);
			headers.set("Authorization", authorization);
			// An export renders the project before its first byte: a total deadline would cut a legitimate archive, so
			// only the caller's signal (connection abort, panel close) bounds it, as it does an event stream.
			const streaming =
				headers.get("accept")?.includes("text/event-stream") === true || target.split("?", 1)[0]?.endsWith("/export") === true;
			let signal = init.signal ?? undefined;
			if (!streaming) {
				const deadline = AbortSignal.timeout(NON_STREAMING_DEADLINE_MS);
				signal = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
			}
			return globalThis.fetch(target, { ...init, signal, headers, credentials: "omit" });
		};
		let target = input;
		let response = await send(target);
		if (
			response.status !== 401 ||
			response.headers.get(OPEN_DESIGN_RELAY_AUTH_HEADER) !== OPEN_DESIGN_RELAY_AUTH_VALUE
		)
			return response;
		// Only the relay's pre-daemon refusal is replayable. A daemon 401 can describe an already accepted write
		// and is returned to the caller unchanged.
		try {
			await response.body?.cancel();
		} catch {
			// The unauthorized response may already have been consumed by the browser.
		}
		const previousBaseUrl = baseUrl;
		await refreshAuthorization();
		if (previousBaseUrl !== baseUrl) {
			const previous = new URL(previousBaseUrl);
			const current = new URL(baseUrl);
			const requested = new URL(target);
			requested.protocol = current.protocol;
			requested.host = current.host;
			requested.pathname = `${current.pathname}${requested.pathname.slice(previous.pathname.length)}`;
			target = requested.toString();
		}
		response = await send(target);
		return response;
	};
	client = createOpenDesignBrowserClient({ baseUrl, fetch: authorizedFetch });
	const readRun = async (runId: string, signal?: AbortSignal): Promise<OpenDesignRun> => {
		const response = await client.run({ id: runId, signal });
		return toRun(response);
	};

	return {
		onCredentialRefresh(listener: () => void): () => void {
			credentialListeners.add(listener);
			return () => {
				credentialListeners.delete(listener);
			};
		},

		async status(signal?: AbortSignal): Promise<OpenDesignStatus> {
			const status = await client.status({ signal });
			return {
				reachable: status.reachable,
				daemonUrl: status.daemonUrl,
				...(status.version === null ? {} : { version: status.version }),
				...(status.auth === undefined ? {} : { auth: status.auth }),
			};
		},

		async projects(signal?: AbortSignal): Promise<readonly OpenDesignProject[]> {
			const response = await client.projects({ signal });
			return response.projects.flatMap(project => {
				const item = toProject(project);
				return item === null ? [] : [item];
			});
		},

		async designSystems(signal?: AbortSignal): Promise<readonly OpenDesignSystem[]> {
			const response = await client.designSystems({ signal });
			return response.designSystems.flatMap(system => {
				const item = toDesignSystem(system);
				return item === null ? [] : [item];
			});
		},

		async skills(signal?: AbortSignal): Promise<readonly OpenDesignSkill[]> {
			const response = await client.skills({ signal });
			return response.skills.flatMap(skill => {
				const item = toSkill(skill);
				return item === null ? [] : [item];
			});
		},

		async agents(signal?: AbortSignal): Promise<readonly OpenDesignAgent[]> {
			const response = await client.agents({ signal });
			return response.agents.flatMap(agent => {
				const item = toAgent(agent);
				return item === null ? [] : [item];
			});
		},

		async plugins(signal?: AbortSignal): Promise<readonly OpenDesignPlugin[]> {
			const response = await client.plugins({ signal });
			return response.plugins.flatMap(plugin => {
				const item = toPlugin(plugin);
				return item === null ? [] : [item];
			});
		},

		async clip(input: OpenDesignClipInput, signal?: AbortSignal): Promise<OpenDesignProject | null> {
			const response = await client.clip({
				signal,
				body: {
					url: input.url,
					title: input.title,
					html: input.html,
					selectionHtml: input.selectionHtml,
					screenshotPng: input.screenshotPng,
					target: toClipTarget(input.target),
					...(input.clientRequestId === undefined || input.target.kind !== "new"
						? {}
						: { clientRequestId: input.clientRequestId }),
				},
			});
			// The response already carries the project the clip created, so the panel can show it without
			// another list round trip.
			return response.project === undefined ? null : toProject(response.project);
		},

		async startRun(input: OpenDesignRunInput, signal?: AbortSignal): Promise<OpenDesignRun> {
			const pluginId = input.pluginId;
			const response = await client.startRun({
				signal,
				body: {
					projectId: input.projectId,
					agentId: input.agentId,
					message: input.prompt,
					skillId: input.skillId,
					designSystemId: input.designSystemId,
					sessionMode: "design",
					clientRequestId: input.clientRequestId ?? crypto.randomUUID(),
					...(pluginId === undefined || pluginId === "" ? {} : { pluginId }),
				},
			});
			return { id: response.runId, projectId: input.projectId, status: "queued" };
		},

		run: readRun,

		async cancelRun(runId: string, signal?: AbortSignal): Promise<OpenDesignRun> {
			const response = await client.cancelRun({ id: runId, signal });
			return response.run === undefined ? { id: runId, status: "canceled" } : toRun(response.run);
		},

		async *runEvents(
			runId: string,
			signal: AbortSignal,
			after?: string,
		): AsyncGenerator<OpenDesignRunEvent, void, undefined> {
			const response = await client.request("runEvents", {
				id: runId,
				signal,
				...(after === undefined ? {} : { query: { after } }),
			});
			yield* readOpenDesignEvents(response);
		},

		async preview(projectId: string, signal?: AbortSignal): Promise<OpenDesignPreview> {
			const { file } = await client.previewUrl({ id: projectId, signal });
			if (typeof file !== "string" || file.trim() === "") {
				throw new Error(`Open Design returned no preview file for project ${projectId}`);
			}

			if (HTML_FILE.test(file)) {
				const scope = await client.createPreviewScope(projectId, file, signal);
				return {
					contentType: "text/html; charset=utf-8",
					url: trustedOpenDesignPreviewUrl(scope.url, baseUrl),
					expiresAt: scope.expiresAt,
				};
			}

			const response = await client.filePreview({ id: projectId, name: file, signal });
			if (response.body === null) {
				throw new Error(`Open Design returned an empty preview for project ${projectId}`);
			}

			const header = response.headers.get("content-type");
			const mediaType = (header ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";

			if (mediaType === "application/json") {
				const text = await response.text();
				let value: unknown;
				try {
					value = JSON.parse(text);
				} catch {
					throw new Error(`Open Design returned an invalid document preview for project ${projectId}`);
				}
				const document = documentPreview(value, projectId);
				return { contentType: "text/html; charset=utf-8", html: documentPreviewHtml(document) };
			}

			const contentType = header?.trim() || "application/octet-stream";
			const blob = blobOf(await readBoundedBody(response.body, PREVIEW_BYTE_LIMIT, signal), contentType);
			if (blob.size === 0) {
				throw new Error(`Open Design returned an empty preview for project ${projectId}`);
			}
			return { contentType: blob.type || contentType, blob };
		},

		async exportProject(
			projectId: string,
			format: OpenDesignExportFormat,
			signal?: AbortSignal,
		): Promise<OpenDesignDownload> {
			const response = await client.exportProject({ id: projectId, signal, body: { format } });
			if (response.body === null) {
				throw new Error(`Open Design returned an empty ${format} export for project ${projectId}`);
			}
			const filename = parseExportFilename(response.headers.get("content-disposition"), format);
			// One shared policy decides the size: the same numbers the agent tool, the CLI and the stats dashboard use.
			const consumed = await readBoundedBody(response.body, exportByteLimit(format), signal);
			if (consumed.byteLength === 0) {
				throw new Error(`Open Design returned an empty ${format} export for project ${projectId}`);
			}
			const contentType = response.headers.get("content-type")?.trim() || "application/octet-stream";
			return { blob: blobOf(consumed, contentType), filename };
		},

		async applyPlugin(projectId: string, pluginId: string, signal?: AbortSignal): Promise<void> {
			await client.applyPlugin({ id: pluginId, signal, body: { inputs: {} } });
		},

		async duplicateProject(projectId: string, signal?: AbortSignal): Promise<OpenDesignProject> {
			const response = await client.duplicateProject({ id: projectId, signal });
			const project = toProject(response.project);
			if (project === null) throw new Error("Open Design returned an invalid duplicated project");
			return project;
		},

		async deleteProject(projectId: string, signal?: AbortSignal): Promise<readonly ProjectDeleteShareResidual[]> {
			const response = await client.deleteProject({ id: projectId, signal });
			return response.shareResiduals ?? [];
		},
	};
};

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value !== "";
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function toProject(project: Project): OpenDesignProject | null {
	if (project === null || typeof project !== "object" || !nonEmpty(project.id) || !nonEmpty(project.name)) return null;
	const updatedAt =
		typeof project.updatedAt === "string" || typeof project.updatedAt === "number" ? project.updatedAt : undefined;
	return { id: project.id, name: project.name, ...(updatedAt === undefined ? {} : { updatedAt }) };
}

function toRun(run: Run): OpenDesignRun {
	if (!nonEmpty(run.id) || !nonEmpty(run.status))
		throw new Error("Open Design returned an invalid run");
	return {
		id: run.id,
		status: run.status,
		...(run.projectId === null ? {} : { projectId: run.projectId }),
	};
}

function toDesignSystem(system: DesignSystem): OpenDesignSystem | null {
	if (system === null || typeof system !== "object" || !nonEmpty(system.id) || !nonEmpty(system.title)) return null;
	return {
		id: system.id,
		name: system.title,
		...(optionalText(system.category) === undefined ? {} : { category: system.category }),
		...(optionalText(system.summary) === undefined ? {} : { summary: system.summary }),
		swatches: isStringArray(system.swatches) ? system.swatches : [],
	};
}

function toSkill(skill: Skill): OpenDesignSkill | null {
	if (skill === null || typeof skill !== "object" || !nonEmpty(skill.id) || !nonEmpty(skill.name)) return null;
	return {
		id: skill.id,
		name: skill.name,
		...(optionalText(skill.description) === undefined ? {} : { description: skill.description }),
		...(typeof skill.designSystemRequired === "boolean"
			? { designSystemRequired: skill.designSystemRequired }
			: {}),
	};
}

function toAgent(agent: Agent): OpenDesignAgent | null {
	if (agent === null || typeof agent !== "object" || !nonEmpty(agent.id) || !nonEmpty(agent.name)) return null;
	const available = agent.available === true;
	const reason = available ? undefined : agentUnavailableReason(agent);
	return {
		id: agent.id,
		name: agent.name,
		available,
		...(reason === undefined ? {} : { unavailableReason: reason }),
	};
}

/**
 * Why the daemon reports an agent as unavailable: the first error diagnostic names the blocking fault, then the
 * auth message, then any diagnostic. Trimmed and omitted when empty, so the panel never shows a bare label.
 */
function agentUnavailableReason(agent: Agent): string | undefined {
	const diagnostics = Array.isArray(agent.diagnostics) ? agent.diagnostics : [];
	const first = (severity: string): string | undefined => {
		const match = diagnostics.find(entry => entry?.severity === severity && typeof entry.message === "string");
		return match?.message;
	};
	const reason = first("error") ?? agent.authMessage ?? diagnostics.find(entry => nonEmpty(entry?.message))?.message;
	const text = typeof reason === "string" ? reason.trim() : "";
	return text === "" ? undefined : text;
}

function toPlugin(plugin: Plugin): OpenDesignPlugin | null {
	if (plugin === null || typeof plugin !== "object" || !nonEmpty(plugin.id) || !nonEmpty(plugin.title)) return null;
	return {
		id: plugin.id,
		name: plugin.title,
		...(optionalText(plugin.version) === undefined ? {} : { version: plugin.version }),
		...(optionalText(plugin.manifest?.description) === undefined
			? {}
			: { description: plugin.manifest.description }),
	};
}

function toClipTarget(target: OpenDesignClipInput["target"]): ClipTarget {
	switch (target.kind) {
		case "new":
			return { newProjectName: target.name };
		case "existing":
			return { projectId: target.projectId };
		case "brand":
			return { asBrand: true, newProjectName: target.name };
	}
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

/**
 * Validate the daemon's `DocumentPreview` JSON. A preview route answers with
 * this shape; anything else is a broken preview, not a downloadable file.
 */
function documentPreview(value: unknown, projectId: string): DocumentPreview {
	if (typeof value !== "object" || value === null) {
		throw new Error(`Open Design returned an invalid document preview for project ${projectId}`);
	}
	const record = value as Record<string, unknown>;
	if (
		typeof record.kind !== "string" ||
		DOCUMENT_PREVIEW_KINDS[record.kind] !== true ||
		typeof record.title !== "string" ||
		!Array.isArray(record.sections)
	) {
		throw new Error(`Open Design returned an invalid document preview for project ${projectId}`);
	}

	const sections: DocumentPreviewSection[] = record.sections.map((section: unknown) => {
		if (typeof section !== "object" || section === null) {
			throw new Error(`Open Design returned an invalid document preview for project ${projectId}`);
		}
		const entry = section as Record<string, unknown>;
		if (typeof entry.title !== "string" || !isStringArray(entry.lines)) {
			throw new Error(`Open Design returned an invalid document preview for project ${projectId}`);
		}
		return { title: entry.title, lines: entry.lines };
	});

	return {
		kind: record.kind as DocumentPreview["kind"],
		title: record.title,
		sections,
	};
}
