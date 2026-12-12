/**
 * Production {@link OpenDesignGateway}: wraps the authenticated proxy browser
 * client and normalizes daemon DTOs into the panel's UI-facing shapes.
 *
 * The relay hands out an ephemeral proxy credential per connection. It is
 * injected into every request (JSON, raw preview, export, binary download and
 * SSE) and never logged, persisted or placed in a URL.
 */
import { createOpenDesignBrowserClient, type OpenDesignBrowserFetch } from "@oh-my-pi/open-design/browser";
import type {
	Agent,
	ClipTarget,
	DesignSystem,
	DocumentPreview,
	DocumentPreviewSection,
	Plugin,
	Project,
	Run,
	Skill,
} from "@oh-my-pi/open-design/contract";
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

const HTML_FILE = /\.html?$/i;

const DOCUMENT_PREVIEW_KINDS: Readonly<Record<string, true>> = {
	pdf: true,
	document: true,
	presentation: true,
	spreadsheet: true,
};

/** Create the panel's gateway for one relay connection. */
export const createOpenDesignGateway: OpenDesignGatewayFactory = async worker => {
	const { baseUrl, token } = await worker.request("openDesign", {});
	let authorization = `Bearer ${token}`;
	let refreshing: Promise<void> | null = null;
	const refreshAuthorization = async (): Promise<void> => {
		if (refreshing === null) {
			refreshing = worker.request("openDesign", {}).then(next => {
				authorization = `Bearer ${next.token}`;
			});
		}
		try {
			await refreshing;
		} finally {
			refreshing = null;
		}
	};
	const authorizedFetch: OpenDesignBrowserFetch = async (input, init = {}) => {
		const send = (): Promise<Response> => {
			const headers = new Headers(init.headers);
			headers.set("Authorization", authorization);
			return globalThis.fetch(input, { ...init, headers, credentials: "omit" });
		};
		let response = await send();
		if (response.status !== 401) return response;
		try {
			await response.body?.cancel();
		} catch {
			// The unauthorized response may already have been consumed by the browser.
		}
		await refreshAuthorization();
		response = await send();
		return response;
	};
	const client = createOpenDesignBrowserClient({ baseUrl, fetch: authorizedFetch });
	const readRun = async (runId: string): Promise<OpenDesignRun> => {
		const response = await client.run({ id: runId });
		return toRun(response);
	};

	return {
		async status(): Promise<OpenDesignStatus> {
			const status = await client.status();
			return {
				reachable: status.reachable,
				daemonUrl: status.daemonUrl,
				...(status.version === null ? {} : { version: status.version }),
			};
		},

		async projects(): Promise<readonly OpenDesignProject[]> {
			const response = await client.projects();
			return response.projects.map(toProject);
		},

		async designSystems(): Promise<readonly OpenDesignSystem[]> {
			const response = await client.designSystems();
			return response.designSystems.map(toDesignSystem);
		},

		async skills(): Promise<readonly OpenDesignSkill[]> {
			const response = await client.skills();
			return response.skills.map(toSkill);
		},

		async agents(): Promise<readonly OpenDesignAgent[]> {
			const response = await client.agents();
			return response.agents.filter(agent => agent.available).map(toAgent);
		},

		async plugins(): Promise<readonly OpenDesignPlugin[]> {
			const response = await client.plugins();
			return response.plugins.map(toPlugin);
		},

		async clip(input: OpenDesignClipInput): Promise<void> {
			await client.clip({
				body: {
					url: input.url,
					title: input.title,
					html: input.html,
					selectionHtml: input.selectionHtml,
					screenshotPng: input.screenshotPng,
					target: toClipTarget(input.target),
					// Only a new project has an identity to pin: an existing target already names the project it lands in.
					...(input.clientRequestId === undefined || input.target.kind !== "new"
						? {}
						: { clientRequestId: input.clientRequestId }),
				},
			});
		},

		async startRun(input: OpenDesignRunInput): Promise<OpenDesignRun> {
			// The daemon's apply route persists nothing: it answers with an empty snapshot id. Naming the plugin on
			// the run is what makes the daemon resolve and persist a real snapshot for it.
			const pluginId = input.pluginId;
			const response = await client.startRun({
				body: {
					projectId: input.projectId,
					agentId: input.agentId,
					message: input.prompt,
					skillId: input.skillId,
					designSystemId: input.designSystemId,
					sessionMode: "design",
					clientRequestId: crypto.randomUUID(),
					...(pluginId === undefined || pluginId === "" ? {} : { pluginId }),
				},
			});
			return { id: response.runId, projectId: input.projectId, status: "queued" };
		},

		run: readRun,

		async cancelRun(runId: string): Promise<OpenDesignRun> {
			const response = await client.cancelRun({ id: runId });
			return response.run === undefined ? await readRun(runId) : toRun(response.run);
		},

		async *runEvents(runId: string, signal: AbortSignal): AsyncGenerator<OpenDesignRunEvent, void, undefined> {
			yield* client.events(runId, signal);
		},

		async preview(projectId: string): Promise<OpenDesignPreview> {
			const { file } = await client.previewUrl({ id: projectId });
			if (typeof file !== "string" || file.trim() === "") {
				throw new Error(`Open Design returned no preview file for project ${projectId}`);
			}

			if (HTML_FILE.test(file)) {
				const scope = await client.createPreviewScope(projectId, file);
				return {
					contentType: "text/html; charset=utf-8",
					url: new URL(scope.url, baseUrl).toString(),
					expiresAt: scope.expiresAt,
				};
			}

			const response = await client.filePreview({ id: projectId, name: file });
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

		async exportProject(projectId: string, format: OpenDesignExportFormat): Promise<OpenDesignDownload> {
			const response = await client.exportProject({ id: projectId, body: { format } });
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

		async applyPlugin(projectId: string, pluginId: string): Promise<void> {
			// The route validates the plugin and its inputs; it stores nothing, so the answer is not a snapshot.
			await client.applyPlugin({ id: pluginId, body: { inputs: {} } });
		},

		async duplicateProject(projectId: string): Promise<OpenDesignProject> {
			const response = await client.duplicateProject({ id: projectId });
			return toProject(response.project);
		},

		async deleteProject(projectId: string): Promise<void> {
			await client.deleteProject({ id: projectId });
		},
	};
};

function toProject(project: Project): OpenDesignProject {
	return { id: project.id, name: project.name, updatedAt: project.updatedAt };
}

function toRun(run: Run): OpenDesignRun {
	return {
		id: run.id,
		status: run.status,
		...(run.projectId === null ? {} : { projectId: run.projectId }),
	};
}

function toDesignSystem(system: DesignSystem): OpenDesignSystem {
	return {
		id: system.id,
		name: system.title,
		category: system.category,
		summary: system.summary,
		swatches: system.swatches ?? [],
	};
}

function toSkill(skill: Skill): OpenDesignSkill {
	return {
		id: skill.id,
		name: skill.name,
		description: skill.description,
		designSystemRequired: skill.designSystemRequired,
	};
}

function toAgent(agent: Agent): OpenDesignAgent {
	return { id: agent.id, name: agent.name };
}

function toPlugin(plugin: Plugin): OpenDesignPlugin {
	return {
		id: plugin.id,
		name: plugin.title,
		version: plugin.version,
		description: plugin.manifest.description,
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
