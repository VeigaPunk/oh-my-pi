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
	const refreshAuthorization = async (): Promise<void> => {
		if (refreshing === null) {
			refreshing = worker.request("openDesign", {}).then(next => {
				const nextBaseUrl = trustedOpenDesignBaseUrl(next.baseUrl);
				authorization = `Bearer ${next.token}`;
				if (nextBaseUrl !== baseUrl) {
					baseUrl = nextBaseUrl;
					client = createOpenDesignBrowserClient({ baseUrl, fetch: authorizedFetch });
				}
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
			const streaming = headers.get("accept")?.includes("text/event-stream") === true;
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
				const item = agent.available ? toAgent(agent) : null;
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

			const blob = await response.blob();
			if (blob.size === 0) {
				throw new Error(`Open Design returned an empty preview for project ${projectId}`);
			}
			return { contentType: blob.type || header?.trim() || "application/octet-stream", blob };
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
			const blob = await response.blob();
			if (blob.size === 0) {
				throw new Error(`Open Design returned an empty ${format} export for project ${projectId}`);
			}
			return { blob, filename };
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
	return agent !== null && typeof agent === "object" && nonEmpty(agent.id) && nonEmpty(agent.name)
		? { id: agent.id, name: agent.name }
		: null;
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
