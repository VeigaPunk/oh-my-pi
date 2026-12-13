/**
 * Details payloads for the `open_design` agent tool.
 *
 * The daemon answers with large, version-specific records: absolute filesystem
 * paths (`resolvedDir`, `localPath`, `fsPath`, `eventsLogPath`), strategy task
 * graphs, execution diagnostics, SKILL.md bodies and open-ended metadata. Tool
 * results only need a bounded, display-safe projection, so every builder below
 * copies an explicit allowlist of fields and never spreads a daemon object
 * wholesale.
 *
 * Previews are referenced by `previewUrl` relative to the proxy prefix. When the
 * daemon's real preview bytes are already in hand (a raw preview `Response`),
 * HTML is kept inline up to 64 KiB for sandboxed `srcDoc` rendering and a real
 * thumbnail is produced through {@link openDesignThumbnail}. Optional preview
 * work never fails the details: an unavailable preview simply omits the field.
 */

import { OPEN_DESIGN_PREFIX, PAYMENT_REQUIRED_HINT, PROVIDER_PAYMENT_REQUIRED } from "@oh-my-pi/open-design/contract";
import type { OpenDesignClient, OpenDesignRequest } from "@oh-my-pi/open-design/client";
import { redactPaths } from "@oh-my-pi/open-design/validation";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type {
	DeliverableValidation,
	DesignSystem,
	OpenDesignAction,
	OpenDesignArtifactDetails,
	OpenDesignDeployDetails,
	OpenDesignDesignSystemDetails,
	OpenDesignMediaTaskDetails,
	OpenDesignResponses,
	OpenDesignRunDetails,
	OpenDesignStatus,
	OpenDesignToolDetails,
	OpenDesignToolDetailsBase,
	Plugin,
	PluginManifest,
	Project,
	ProjectDisplayStatus,
	ProjectFileKind,
	ProjectStatusInfo,
	Run,
	RunStatus,
	Skill,
} from "@oh-my-pi/open-design";
import { MAX_DOCUMENT_BYTES, openDesignThumbnail } from "./open-design-thumbnail";

/** Markup the thumbnail renderer reads as an SVG document rather than as raster bytes. */
const SVG_MIME_TYPE = "image/svg+xml";

/** Bound on inline HTML carried in `artifact.content`; the transcript renders offline. */
const MAX_INLINE_HTML_BYTES = 64 * 1024;
/** Bound on a raster preview read for a thumbnail; larger images are not worth decoding. */
const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
/** Bound on entries copied from any daemon list. */
const MAX_LIST_ITEMS = 100;
/** Bound on project file summaries attached to one details payload. */
const MAX_PROJECT_FILES = 50;
/** Bound on run artifact paths copied into a run summary. */
const MAX_ARTIFACT_PATHS = 20;
/** Bound on one-line summaries. */
const MAX_SUMMARY_LENGTH = 280;
/** Bound on names, ids and other labels. */
const MAX_LABEL_LENGTH = 120;
/** Bound on catalog descriptions copied into details. */
const MAX_TEXT_LENGTH = 600;
/** Bound on skill example prompts copied into details. */
const MAX_PROMPT_LENGTH = 1000;
/** Bound on agent ids named in a fallback summary. */
const MAX_AGENT_IDS = 8;
/** Bound on unique font families surfaced for a design system. */
const MAX_FONTS = 12;

/** Short-lived successful thumbnails, isolated by live connection and bounded per client. */
const thumbnailCaches = new WeakMap<OpenDesignClient, LRUCache<string, string>>();

function thumbnailCacheFor(client: OpenDesignClient): LRUCache<string, string> {
	let cache = thumbnailCaches.get(client);
	if (!cache) {
		cache = new LRUCache<string, string>({ max: 32, ttl: 60_000 });
		thumbnailCaches.set(client, cache);
	}
	return cache;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(Bearer\s+)[^\s"',;]+/gi, "$1[redacted]"],
	[
		/\b((?:api[_-]?key|(?:access[_-]?)?token|authorization|secret|password)\s*[=:]\s*)["']?[^\s"',;]+/gi,
		"$1[redacted]",
	],
];

/** Strip credential-shaped values before daemon content reaches a transcript. */
export function redactSecretValues(text: string): string {
	let result = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
	return result;
}

const RUN_STATUSES: readonly RunStatus[] = ["queued", "running", "succeeded", "failed", "canceled"];

const PROJECT_DISPLAY_STATUSES: readonly ProjectDisplayStatus[] = [
	"not_started",
	"queued",
	"running",
	"awaiting_input",
	"succeeded",
	"incomplete",
	"failed",
	"canceled",
];

const DELIVERABLE_VALIDATIONS: readonly DeliverableValidation[] = [
	"valid",
	"not_succeeded",
	"no_artifact",
	"project_missing",
	"entry_missing",
	"entry_not_touched",
	"entry_unreadable",
	"type_mismatch",
];

/** One project file as surfaced in details: project-relative name, kind and size only. */
interface ProjectFileSummary {
	name: string;
	kind?: string;
	bytes?: number;
}

/** What one raw preview response contributes to details. */
interface PreviewSnapshot {
	mime: string;
	title?: string;
	summary?: string;
	/** Bounded inline markup, only for HTML. */
	content?: string;
	/** Bytes or text handed to the thumbnail pipeline. */
	thumbnailContent?: string | Uint8Array;
	thumbnailMime?: string;
}

type UnknownRecord = Record<string, unknown>;

/**
 * Build the bounded details payload for one `open_design` tool result.
 *
 * `result` is whatever the client resolved for `action`: a JSON body, or the raw
 * streamed `Response` of a preview/export/event action. The caller keeps
 * ownership of that response; details only read a clone when they need bytes,
 * and never consume run event streams or export downloads.
 */
export async function openDesignDetails(
	client: OpenDesignClient,
	action: OpenDesignAction,
	options: OpenDesignRequest,
	result: unknown,
): Promise<OpenDesignToolDetails> {
	const signal = options.signal;

	switch (action) {
		case "status": {
			const record = asRecord(result);
			const status: OpenDesignStatus = {
				reachable: bool(record?.reachable) ?? false,
				daemonUrl: sanitizeDaemonUrl(text(record?.daemonUrl) ?? ""),
				version: nullableText(record?.version),
				auth: bool(record?.auth) ?? false,
			};
			return {
				kind: "status",
				status,
				summary: clampSummary(
					`daemon ${status.reachable ? "reachable" : "unreachable"}${status.version ? ` (v${status.version})` : ""}`,
				),
			};
		}

		case "agents": {
			const agents = asArray(asRecord(result)?.agents);
			const availableIds: string[] = [];
			let available = 0;
			for (const entry of agents) {
				const agent = asRecord(entry);
				if (bool(agent?.available) !== true) continue;
				available += 1;
				const id = text(agent?.id);
				if (id && availableIds.length < MAX_AGENT_IDS) availableIds.push(id);
			}
			const names = availableIds.length > 0 ? `: ${availableIds.join(", ")}` : "";
			return fallbackArtifact(
				"agents",
				"Open Design agents",
				`${agents.length} agents, ${available} available${names}`,
			);
		}

		case "projects": {
			const rawProjects = asArray(asRecord(result)?.projects);
			const projects = collect(rawProjects, minimalProject, MAX_LIST_ITEMS);
			const truncated = projects.length < rawProjects.length ? ` (${projects.length} shown)` : "";
			return {
				kind: "projectList",
				projects,
				summary: clampSummary(`${rawProjects.length} projects${truncated}`),
			};
		}

		case "createProject": {
			const record = asRecord(result);
			const project = minimalProject(record?.project) ?? minimalProject(result);
			if (!project) return fallbackArtifact(text(options.id), "Project", "project created");
			return { kind: "project", project, summary: clampSummary(`created ${project.name}`) };
		}

		case "project": {
			const record = asRecord(result);
			const project = minimalProject(record?.project) ?? minimalProject(result);
			if (!project) return fallbackArtifact(text(options.id), "Project", "project detail unavailable");
			const files = await fetchProjectFiles(client, project.id, signal);
			const previewFile = preferredPreviewFile(files?.items ?? []);
			const hint = await projectPreviewHint(client, project.id, previewFile, signal);
			return {
				kind: "project",
				project,
				...(files ? { files: files.items, fileCount: files.total } : {}),
				...(previewFile ? { previewUrl: projectFilePreviewPath(project.id, previewFile) } : {}),
				...(hint.thumbnailDataUrl ? { thumbnailDataUrl: hint.thumbnailDataUrl } : {}),
				summary: projectSummary(project, files?.total),
			};
		}

		case "deleteProject": {
			const record = asRecord(result);
			const projectId = text(options.id) ?? "project";
			const residuals = asArray(record?.shareResiduals).length;
			const summary =
				bool(record?.ok) === true
					? `deleted${residuals > 0 ? `; ${residuals} share residuals remain` : ""}`
					: "delete requested";
			return fallbackArtifact(projectId, `Deleted project ${projectId}`, summary);
		}

		case "files": {
			const record = asRecord(result);
			const files = projectFileSummaries(record?.files);
			const projectId = text(options.id);
			const previewFile = preferredPreviewFile(files.items);
			const [project, hint] = await Promise.all([
				projectId ? fetchProject(client, projectId, signal) : undefined,
				projectId ? projectPreviewHint(client, projectId, previewFile, signal) : undefined,
			]);
			const previewUrl = projectId && previewFile ? projectFilePreviewPath(projectId, previewFile) : undefined;
			if (project) {
				return {
					kind: "project",
					project,
					files: files.items,
					// `files` is capped at MAX_PROJECT_FILES; the real total is what the card must show.
					fileCount: files.total,
					...(previewUrl ? { previewUrl } : {}),
					...(hint?.thumbnailDataUrl ? { thumbnailDataUrl: hint.thumbnailDataUrl } : {}),
					summary: projectSummary(project, files.total),
				};
			}
			const truncated = files.items.length < files.total ? ` (${files.items.length} shown)` : "";
			const artifact: OpenDesignArtifactDetails = {
				kind: "artifact",
				id: clampIdentifier(projectId ?? "project-files"),
				name: clampLabel(`Files${projectId ? ` for ${projectId}` : ""}`),
				...(previewUrl ? { previewUrl } : {}),
				...(hint?.thumbnailDataUrl ? { thumbnailDataUrl: hint.thumbnailDataUrl } : {}),
				summary: clampSummary(`${files.total} files${truncated}`),
			};
			return artifact;
		}

		case "filePreview": {
			const projectId = text(options.id);
			const fileName = text(options.name);
			const previewUrl = projectId && fileName ? projectFilePreviewPath(projectId, fileName) : undefined;
			if (!(result instanceof Response)) {
				return fallbackArtifact(
					projectId && fileName ? `${projectId}/${fileName}` : fileName,
					fileName ?? "Project file",
					"file preview unavailable",
				);
			}
			return artifactFromResponse(
				result,
				projectId && fileName ? `${projectId}/${fileName}` : (fileName ?? "file-preview"),
				fileName ?? "Project file",
				previewUrl,
				signal,
				thumbnailCacheFor(client),
				projectId && fileName ? `${projectId}\0${fileName}` : undefined,
			);
		}

		case "conversations": {
			const conversations = asArray(asRecord(result)?.conversations);
			return fallbackArtifact(
				text(options.id),
				`Conversations${text(options.id) ? ` for ${text(options.id)}` : ""}`,
				`${conversations.length} conversations`,
			);
		}

		case "previewUrl": {
			const record = asRecord(result);
			const file = text(record?.file);
			const projectId = text(options.id);
			const fileName = file ?? "entry file";
			// The client rewrites the daemon's scoped URL to the proxy file route;
			// details carry it relative to the proxy prefix.
			const proxyUrl = text(record?.url);
			const previewUrl =
				proxyUrl?.startsWith(`${OPEN_DESIGN_PREFIX}/`) === true
					? proxyUrl.slice(OPEN_DESIGN_PREFIX.length)
					: undefined;
			const details: OpenDesignArtifactDetails = {
				kind: "artifact",
				id: clampIdentifier(projectId ?? "preview-url"),
				name: clampLabel(`Preview URL${projectId ? ` for ${projectId}` : ""}`),
				...(previewUrl ? { previewUrl } : {}),
				summary: clampSummary(`sandboxed preview of ${fileName} (opaque origin)`),
			};
			return details;
		}

		case "duplicateProject": {
			const record = asRecord(result);
			const project = minimalProject(record?.project);
			const copied = asArray(record?.copiedFiles).length;
			if (!project) return fallbackArtifact(text(options.id), "Project", "project duplicated");
			return {
				kind: "project",
				project,
				summary: clampSummary(`duplicated ${project.name}${copied > 0 ? `; ${copied} files copied` : ""}`),
			};
		}

		case "runs": {
			const runs = asArray(asRecord(result)?.runs);
			let active = 0;
			for (const entry of runs) {
				const status = text(asRecord(entry)?.status);
				if (status === "queued" || status === "running") active += 1;
			}
			return fallbackArtifact(
				"runs",
				"Open Design runs",
				`${runs.length} runs${active > 0 ? `, ${active} active` : ""}`,
			);
		}

		case "startRun": {
			const record = asRecord(result);
			const runId = text(record?.runId);
			if (!runId) return fallbackArtifact(text(options.id), "Run", "run accepted");
			return runDetailsFor(client, runId, signal, "started");
		}

		case "run": {
			const run = minimalRun(result);
			if (run) return runDetails(run);
			return fallbackArtifact(text(options.id), "Run", "run status unavailable");
		}

		case "cancelRun": {
			const record = asRecord(result);
			const run = minimalRun(record?.run) ?? minimalRun(result);
			if (run) return runDetails(run, "cancel requested");
			const runId = text(options.id);
			if (runId) return runDetailsFor(client, runId, signal, "cancel requested");
			return fallbackArtifact("run", "Run", "cancel requested");
		}

		case "exportManifest": {
			const record = asRecord(result);
			const projectId = text(record?.projectId) ?? text(options.id) ?? "export";
			const projectName = text(record?.projectName);
			const files = asArray(record?.files).length;
			const artifacts = asArray(record?.artifacts).length;
			const entry = text(record?.entryFile) ?? "none";
			return fallbackArtifact(
				`${projectId}-export-manifest`,
				`Export manifest${projectName ? `: ${projectName}` : ""}`,
				`${files} files, ${artifacts} artifacts; entry ${entry}`,
			);
		}

		case "deployPreflight": {
			const record = asRecord(result);
			const projectId = text(options.id) ?? "project";
			const entry = text(record?.entry);
			const totalFiles = number(record?.totalFiles);
			const totalBytes = number(record?.totalBytes);
			const warnings = asArray(record?.warnings).length;
			const parts: string[] = [];
			if (entry) parts.push(entry);
			if (totalFiles !== undefined) parts.push(`${totalFiles} files`);
			if (totalBytes !== undefined) parts.push(`${totalBytes} bytes`);
			if (warnings > 0) parts.push(`${warnings} warnings`);
			const details: OpenDesignDeployDetails = {
				kind: "deploy",
				projectId,
				status: "preflight",
				summary: clampSummary(`preflight${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`),
			};
			return details;
		}

		case "deploy": {
			const record = asRecord(result);
			const projectId = text(record?.projectId) ?? text(options.id) ?? "project";
			const url = text(record?.url);
			const status = text(record?.status);
			const details: OpenDesignDeployDetails = {
				kind: "deploy",
				projectId,
				...(url ? { url } : {}),
				...(status ? { status } : {}),
				summary: clampSummary(`deploy ${status ?? "requested"}${url ? `: ${url}` : ""}`),
			};
			return details;
		}

		case "deployments": {
			const deployments = asArray(asRecord(result)?.deployments);
			let latest: UnknownRecord | undefined;
			let latestAt = Number.NEGATIVE_INFINITY;
			for (const entry of deployments) {
				const record = asRecord(entry);
				if (!record) continue;
				const at = number(record.updatedAt) ?? number(record.createdAt) ?? Number.NEGATIVE_INFINITY;
				if (at >= latestAt) {
					latestAt = at;
					latest = record;
				}
			}
			const url = text(latest?.url);
			const status = text(latest?.status);
			const projectId = text(latest?.projectId) ?? text(options.id) ?? "project";
			const latestLabel = latest ? `; latest ${status ?? "unknown"}${url ? ` at ${url}` : ""}` : "";
			const details: OpenDesignDeployDetails = {
				kind: "deploy",
				projectId,
				...(url ? { url } : {}),
				...(status ? { status } : {}),
				summary: clampSummary(`${deployments.length} deployments${latestLabel}`),
			};
			return details;
		}

		case "designSystems": {
			const raw = asArray(asRecord(result)?.designSystems);
			const designSystems = collect(raw, minimalDesignSystem, MAX_LIST_ITEMS);
			const truncated = designSystems.length < raw.length ? ` (${designSystems.length} shown)` : "";
			return {
				kind: "designSystemList",
				designSystems,
				summary: clampSummary(`${raw.length} design systems${truncated}`),
			};
		}

		case "designSystem": {
			const record = asRecord(result);
			const raw = asRecord(record?.designSystem) ?? record;
			const designSystem = minimalDesignSystem(raw);
			if (!designSystem) {
				return fallbackArtifact(text(options.id), "Design system", "design system detail unavailable");
			}
			const previewResponse = await optionalRequest(
				client,
				"designSystemPreview",
				requestOptions(designSystem.id, signal),
			);
			const hint = previewResponse instanceof Response ? await previewHint(previewResponse, signal) : undefined;
			const fonts = designSystemFonts(raw);
			const details: OpenDesignDesignSystemDetails = {
				kind: "designSystem",
				designSystem,
				...(fonts.length > 0 ? { fonts } : {}),
				previewUrl: designSystemPreviewPath(designSystem.id),
				...(hint?.thumbnailDataUrl ? { thumbnailDataUrl: hint.thumbnailDataUrl } : {}),
				summary: clampSummary(`${designSystem.title}${designSystem.category ? ` (${designSystem.category})` : ""}`),
			};
			return details;
		}

		case "designSystemPreview": {
			const designSystemId = text(options.id) ?? "design-system";
			const previewUrl = designSystemPreviewPath(designSystemId);
			if (result instanceof Response) {
				return artifactFromResponse(result, designSystemId, `${designSystemId} preview`, previewUrl, signal);
			}
			return previewFallbackArtifact(designSystemId, `${designSystemId} preview`, previewUrl);
		}

		case "designSystemShowcase": {
			const designSystemId = text(options.id) ?? "design-system";
			const previewUrl = designSystemShowcasePath(designSystemId);
			if (result instanceof Response) {
				return artifactFromResponse(result, designSystemId, `${designSystemId} showcase`, previewUrl, signal);
			}
			return previewFallbackArtifact(designSystemId, `${designSystemId} showcase`, previewUrl);
		}

		case "importDesignSystem": {
			const record = asRecord(result);
			const raw = asRecord(record?.designSystem);
			const designSystem = minimalDesignSystem(raw);
			if (!designSystem) {
				return fallbackArtifact("design-system", "Design system", "design system imported");
			}
			const fonts = designSystemFonts(raw);
			const details: OpenDesignDesignSystemDetails = {
				kind: "designSystem",
				designSystem,
				...(fonts.length > 0 ? { fonts } : {}),
				previewUrl: designSystemPreviewPath(designSystem.id),
				summary: clampSummary(`imported ${designSystem.title}`),
			};
			return details;
		}

		case "skills": {
			const raw = asArray(asRecord(result)?.skills);
			const skills = collect(raw, minimalSkill, MAX_LIST_ITEMS);
			const truncated = skills.length < raw.length ? ` (${skills.length} shown)` : "";
			return {
				kind: "skillList",
				skills,
				summary: clampSummary(`${raw.length} skills${truncated}`),
			};
		}

		case "skill": {
			const skill = minimalSkill(result) ?? minimalSkill(asRecord(result)?.skill);
			if (!skill) return fallbackArtifact(text(options.id), "Skill", "skill detail unavailable");
			const example = await optionalRequest(client, "skillExample", requestOptions(skill.id, signal));
			const hint = example instanceof Response ? await previewHint(example, signal) : undefined;
			const details: OpenDesignToolDetails = {
				kind: "skillList",
				skills: [skill],
				...(example instanceof Response ? { previewUrl: skillExamplePath(skill.id) } : {}),
				...(hint?.thumbnailDataUrl ? { thumbnailDataUrl: hint.thumbnailDataUrl } : {}),
				summary: clampSummary(`${skill.name}: ${skill.description}`),
			};
			return details;
		}

		case "skillExample": {
			const skillId = text(options.id) ?? "skill";
			const previewUrl = skillExamplePath(skillId);
			if (result instanceof Response) {
				return artifactFromResponse(result, skillId, `${skillId} example`, previewUrl, signal);
			}
			return previewFallbackArtifact(skillId, `${skillId} example`, previewUrl);
		}

		case "plugins": {
			const raw = asArray(asRecord(result)?.plugins);
			const plugins = collect(raw, minimalPlugin, MAX_LIST_ITEMS);
			const truncated = plugins.length < raw.length ? ` (${plugins.length} shown)` : "";
			return {
				kind: "pluginList",
				plugins,
				summary: clampSummary(`${raw.length} plugins${truncated}`),
			};
		}

		case "plugin": {
			const plugin = minimalPlugin(result) ?? minimalPlugin(asRecord(result)?.plugin);
			if (!plugin) return fallbackArtifact(text(options.id), "Plugin", "plugin detail unavailable");
			return {
				kind: "pluginList",
				plugins: [plugin],
				summary: clampSummary(`${plugin.title} ${plugin.version}`),
			};
		}

		case "installPlugin": {
			// `readPluginInstall` resolves the SSE install stream to the installed plugin.
			if (result instanceof Response) {
				return fallbackArtifact("plugin-install", "Plugin install", "installation stream");
			}
			const plugin = minimalPlugin(result);
			if (!plugin) return fallbackArtifact("plugin-install", "Plugin install", "plugin installed");
			return {
				kind: "pluginList",
				plugins: [plugin],
				summary: clampSummary(`installed ${plugin.title} ${plugin.version}`),
			};
		}

		case "applyPlugin": {
			const record = asRecord(result);
			const applied = asRecord(record?.appliedPlugin);
			const pluginId = text(applied?.pluginId) ?? text(record?.pluginId) ?? text(options.id) ?? "plugin";
			const title = text(applied?.pluginTitle);
			const projectMetadata = asRecord(record?.projectMetadata);
			const projectName = text(projectMetadata?.name);
			const warnings = asArray(record?.warnings).length;
			const target = projectName ? ` to ${projectName}` : "";
			const warningLabel = warnings > 0 ? `; ${warnings} warnings` : "";
			return fallbackArtifact(pluginId, title ?? `Plugin ${pluginId}`, `applied${target}${warningLabel}`);
		}

		case "uninstallPlugin": {
			const record = asRecord(result);
			const pluginId = text(options.id) ?? "plugin";
			const summary = bool(record?.ok) === true ? "uninstalled" : "uninstall requested";
			return fallbackArtifact(pluginId, `Plugin ${pluginId}`, summary);
		}

		case "templates": {
			const templates = asArray(asRecord(result)?.templates);
			return fallbackArtifact("templates", "Project templates", `${templates.length} templates`);
		}

		case "designTemplates": {
			const raw = asArray(asRecord(result)?.designTemplates);
			const skills = collect(raw, minimalSkill, MAX_LIST_ITEMS);
			const truncated = skills.length < raw.length ? ` (${skills.length} shown)` : "";
			return {
				kind: "skillList",
				skills,
				summary: clampSummary(`${raw.length} design templates${truncated}`),
			};
		}

		case "promptTemplates": {
			const raw = asArray(asRecord(result)?.promptTemplates);
			const surfaces = new Set<string>();
			for (const entry of raw) {
				const surface = text(asRecord(entry)?.surface);
				if (surface) surfaces.add(surface);
			}
			const surfaceLabel = surfaces.size > 0 ? `: ${[...surfaces].slice(0, 6).join(", ")}` : "";
			return fallbackArtifact("prompt-templates", "Prompt templates", `${raw.length} templates${surfaceLabel}`);
		}

		case "promptTemplate": {
			const template = asRecord(asRecord(result)?.promptTemplate);
			const id = text(template?.id) ?? text(options.id) ?? "prompt-template";
			const title = text(template?.title) ?? "Prompt template";
			const surface = text(template?.surface) ?? text(options.surface);
			const category = text(template?.category);
			const qualifiers = [surface, category].filter((value): value is string => value !== undefined);
			const label = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			return fallbackArtifact(id, title, clampSummary(`prompt template ${title}${label}`));
		}

		case "brands": {
			const raw = asArray(asRecord(result)?.brands);
			const names: string[] = [];
			for (const entry of raw) {
				const summary = asRecord(entry);
				const name = text(asRecord(summary?.brand)?.name) ?? text(asRecord(summary?.meta)?.id);
				if (name && names.length < MAX_LIST_ITEMS) names.push(name);
			}
			const nameLabel = names.length > 0 ? `: ${names.slice(0, 6).join(", ")}` : "";
			return fallbackArtifact("brands", "Brand kits", `${raw.length} brands${nameLabel}`);
		}

		case "brand": {
			const record = asRecord(result);
			const brand = asRecord(record?.brand);
			const meta = asRecord(record?.meta);
			const brandId = text(meta?.id) ?? text(options.id) ?? "brand";
			const name = text(brand?.name) ?? brandId;
			const status = text(meta?.status);
			const tagline = text(brand?.tagline) ?? "brand kit";
			return fallbackArtifact(brandId, `Brand ${name}`, `${status ? `${status}; ` : ""}${tagline}`);
		}

		case "extractBrand": {
			const record = asRecord(result);
			const brand = asRecord(record?.brand);
			const brandId = text(record?.id) ?? text(options.id) ?? "brand";
			const name = text(record?.brandName) ?? text(brand?.name) ?? brandId;
			const status = text(record?.status) ?? (brand ? "ready" : undefined);
			return fallbackArtifact(brandId, `Brand ${name}`, status ? `brand ${status}` : "brand extraction");
		}

		case "liveArtifacts": {
			const raw = asArray(asRecord(result)?.artifacts);
			const titles: string[] = [];
			for (const entry of raw) {
				const title = text(asRecord(entry)?.title);
				if (title && titles.length < MAX_LIST_ITEMS) titles.push(title);
			}
			const titleLabel = titles.length > 0 ? `: ${titles.slice(0, 6).join(", ")}` : "";
			return fallbackArtifact("live-artifacts", "Live artifacts", `${raw.length} artifacts${titleLabel}`);
		}

		case "liveArtifactPreview": {
			const artifactId = text(options.id) ?? "artifact";
			const previewUrl = liveArtifactPreviewPath(artifactId, options.query);
			if (result instanceof Response) {
				return artifactFromResponse(result, artifactId, `Live artifact ${artifactId}`, previewUrl, signal);
			}
			return previewFallbackArtifact(artifactId, `Live artifact ${artifactId}`, previewUrl);
		}

		case "refreshLiveArtifact": {
			const record = asRecord(result);
			const artifact = asRecord(record?.artifact);
			const refresh = asRecord(record?.refresh);
			const artifactId = text(artifact?.id) ?? text(options.id) ?? "artifact";
			const title = text(artifact?.title) ?? artifactId;
			const sources = number(refresh?.refreshedSourceCount);
			const status = text(refresh?.status) ?? "refreshed";
			const sourceLabel = sources !== undefined ? ` ${sources} sources` : "";
			return fallbackArtifact(artifactId, title, `${status}${sourceLabel}`);
		}

		case "mediaModels": {
			const record = asRecord(result);
			const groups = { image: record?.image, video: record?.video, audio: record?.audio };
			const summary =
				record?.source === "account_workspace_catalogue" ? "Workspace media models" : "Static media models";
			const lines = [summary];
			for (const [kind, models] of Object.entries(groups)) {
				const subgroups: [string, unknown][] =
					kind === "audio" ? Object.entries(asRecord(models) ?? {}) : [[kind, models]];
				for (const [subkind, entries] of subgroups) {
					const ids = collect(asArray(entries), model => text(asRecord(model)?.id), MAX_LIST_ITEMS);
					if (ids.length)
						lines.push(`${kind === "audio" ? `audio ${subkind}` : kind}: ${clampText(ids.join(", "), 740)}`);
				}
			}
			return {
				kind: "artifact",
				id: "media-models",
				name: "Media models",
				summary: lines.length === 1 ? `${summary}: none` : lines.join("; "),
			};
		}

		case "mediaTasks": {
			const tasks = asArray(asRecord(result)?.tasks);
			const rows = collect(
				tasks,
				entry => {
					const task = asRecord(entry);
					const id = text(task?.taskId);
					const status = text(task?.status);
					const error = asRecord(task?.error);
					const reasons = [text(error?.nextStep), text(error?.billingReason)].filter(Boolean).join(", ");
					const file = asRecord(task?.file);
					const fileName = text(file?.name);
					// A stub is not a deliverable here either: this list is the documented reconciliation path
					// for an uncertain submission, so a row must never read as a generated file.
					const placeholder = bool(file?.intentionalStub) === true || bool(file?.usedStubFallback) === true;
					const fileLabel = fileName
						? ` ${fileName}${placeholder ? " (placeholder, not a generated deliverable)" : ""}`
						: "";
					return id && status ? `${id}: ${status}${reasons ? ` (${reasons})` : ""}${fileLabel}` : undefined;
				},
				8,
			);
			return fallbackArtifact(
				text(options.id),
				"Media tasks",
				`${tasks.length} tasks${rows.length ? `; ${rows.join("; ")}` : ""}`,
			);
		}

		case "generateMedia":
		case "waitMediaTask": {
			// The client validates and projects both media responses before they reach the tool.
			const task = result as OpenDesignMediaTaskDetails["task"];
			const summary = [`Media task ${task.taskId}: ${task.status}`];
			if (!("nextSince" in task)) {
				summary.push("accepted; call wait_media_task with this task id");
				return { kind: "mediaTask", projectId: options.id, task, summary: summary.join("; ") };
			}
			if (task.status === "running" || task.status === "queued") {
				summary.push(`wait_media_task with body.since=${task.nextSince}`);
				const latest = task.progress.at(-1);
				if (latest) summary.push(latest);
			}
			if (task.error?.nextStep) summary.push(`nextStep: ${task.error.nextStep}`);
			if (task.error?.message) summary.push(task.error.message);
			if (task.error?.billingReason) summary.push(`billing: ${task.error.billingReason}`);
			if (task.error?.rechargeUrl) summary.push(`recharge at ${task.error.rechargeUrl}`);
			if (task.status === "done" && !task.file) summary.push("no project file reported");
			if (task.file) {
				if (task.file.intentionalStub || task.file.usedStubFallback)
					summary.push("placeholder, not a generated deliverable");
				summary.push(`project file: ${task.file.name}`);
				if (task.file.mime) summary.push(task.file.mime);
				if (task.file.size !== undefined) summary.push(`${task.file.size} bytes`);
				if (task.file.warnings?.length) summary.push(...task.file.warnings);
			}
			return {
				kind: "mediaTask",
				task: task.progress.length > 8 ? { ...task, progress: task.progress.slice(-8) } : task,
				summary: summary.join("; "),
			};
		}

		case "importClaudeDesign": {
			const record = asRecord(result);
			const project = minimalProject(record?.project);
			if (!project) return fallbackArtifact("project", "Project", "Claude Design import finished");
			const files = asArray(record?.files).length;
			return {
				kind: "project",
				project,
				summary: clampSummary(`imported ${project.name}${files > 0 ? `; ${files} files` : ""}`),
			};
		}

		case "importFolder": {
			const record = asRecord(result);
			const project = minimalProject(record?.project);
			if (!project) return fallbackArtifact("project", "Project", "folder import finished");
			const entry = text(record?.entryFile);
			return {
				kind: "project",
				project,
				summary: clampSummary(`imported ${project.name}${entry ? `; entry ${entry}` : ""}`),
			};
		}

		case "critique": {
			const record = asRecord(result);
			const runId = text(record?.runId);
			if (!runId) return fallbackArtifact(text(options.id), "Critique run", "critique accepted");
			return runDetailsFor(client, runId, signal, "critique started");
		}

		case "conformance": {
			const record = asRecord(result);
			const decision = asRecord(record?.decision);
			const kind = text(decision?.kind) ?? "hold";
			const days = asArray(asRecord(record?.window)?.history).length;
			return fallbackArtifact(
				"critique-conformance",
				"Critique conformance",
				`ratchet ${kind}${days > 0 ? `; ${days} days` : ""}`,
			);
		}

		case "routines": {
			const routines = asArray(asRecord(result)?.routines);
			const names: string[] = [];
			for (const entry of routines) {
				const name = text(asRecord(entry)?.name);
				if (name && names.length < MAX_LIST_ITEMS) names.push(name);
			}
			const nameLabel = names.length > 0 ? `: ${names.slice(0, 6).join(", ")}` : "";
			return fallbackArtifact("routines", "Routines", `${routines.length} routines${nameLabel}`);
		}

		case "runRoutine": {
			const record = asRecord(result);
			const routine = asRecord(record?.routine);
			const run = asRecord(record?.run);
			// `GET /api/runs/:id` knows chat runs only, so `waitRun` takes the agent run's id, not the
			// routine-run record's.
			const agentRunId = text(record?.agentRunId);
			const runId = agentRunId ?? text(run?.id) ?? text(options.id) ?? "routine-run";
			const name = text(routine?.name) ?? runId;
			const status = text(run?.status) ?? "queued";
			const followUp = agentRunId === undefined ? "" : `; follow with waitRun ${agentRunId}`;
			return fallbackArtifact(runId, `Routine run: ${name}`, `status ${status}${followUp}`);
		}

		case "clip": {
			const record = asRecord(result);
			const project = minimalProject(record?.project);
			if (project) {
				return { kind: "project", project, summary: clampSummary(`clipped into ${project.name}`) };
			}
			const brand = asRecord(record?.brand);
			if (brand) {
				const name = text(brand.name) ?? "brand";
				return fallbackArtifact(
					text(options.id) ?? "clip",
					`Brand ${name}`,
					text(brand.tagline) ?? "brand captured",
				);
			}
			return fallbackArtifact(text(options.id) ?? "clip", "Clip", "captured");
		}

		default: {
			// exportProject is intentionally handled by the tool's streaming file writer, and runEvents is
			// replaced by waitRun at the tool boundary; neither reaches this DTO layer.
			const unhandled: "exportProject" | "runEvents" = action;
			throw new Error(`Unhandled Open Design details action: ${unhandled}`);
		}
	}
}

/**
 * The full prompt behind a `promptTemplate` result, when the daemon sent one.
 *
 * The details stay an artifact-shaped summary so the prompt never lands in `details.summary`; the tool
 * re-reads it here and truncates to its transcript bound.
 */
export function promptTemplateText(result: unknown): string | undefined {
	const prompt = text(asRecord(asRecord(result)?.promptTemplate)?.prompt);
	if (prompt === undefined) return undefined;
	const bounded = clampText(prompt, MAX_PROMPT_LENGTH);
	return bounded.length > 0 ? bounded : undefined;
}

// ── Preview handling ────────────────────────────────────────────────────────

/**
 * The response surface these helpers read. Both Bun's and undici's `Response` satisfy it, so the
 * details keep working regardless of which realm's fetch typed the response that reached the tool.
 */
interface PreviewBody {
	getReader(): PreviewReader;
	/** Cancels the stream; the promise may settle only once the response's other branch is cancelled too. */
	cancel(reason?: unknown): Promise<void>;
}

interface PreviewReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(): Promise<void>;
	releaseLock(): void;
}

interface PreviewResponse {
	readonly ok: boolean;
	readonly body: PreviewBody | null;
	readonly headers: { get(name: string): string | null } | Headers;
	clone(): PreviewResponse;
	arrayBuffer(): Promise<ArrayBuffer>;
}

/** Build details for a raw preview response, preserving inline HTML and a real thumbnail. */
async function artifactFromResponse(
	response: PreviewResponse,
	id: string,
	name: string,
	previewUrl: string | undefined,
	signal: AbortSignal | undefined,
	thumbnailCache?: LRUCache<string, string>,
	thumbnailCacheKey?: string,
): Promise<OpenDesignArtifactDetails> {
	const preview = response.ok ? await readResponsePreview(response, signal) : undefined;
	const thumbnailDataUrl = preview
		? await previewThumbnail(preview, signal, thumbnailCache, thumbnailCacheKey)
		: undefined;
	const content = preview?.content;
	const artifact: OpenDesignArtifactDetails = {
		kind: "artifact",
		id: clampIdentifier(id),
		name: clampLabel(name),
		...(previewUrl ? { previewUrl } : {}),
		...(content !== undefined ? { content } : {}),
		...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
		summary: clampSummary(preview?.summary ?? `${name} preview`),
	};
	return artifact;
}

/** Fallback for a preview action whose raw response was unavailable. */
function previewFallbackArtifact(id: string, name: string, previewUrl: string): OpenDesignArtifactDetails {
	return {
		kind: "artifact",
		id: clampIdentifier(id),
		name: clampLabel(name),
		previewUrl,
		summary: clampSummary("preview unavailable"),
	};
}

/** Read a preview response clone; the consumer keeps the original stream. */
async function readResponsePreview(
	response: PreviewResponse,
	signal: AbortSignal | undefined,
): Promise<PreviewSnapshot | undefined> {
	let clone: PreviewResponse | undefined;
	try {
		clone = response.clone();
		const mime = responseMime(clone);
		const declaredBytes = headerNumber(clone.headers.get("content-length"));
		if (
			declaredBytes !== undefined &&
			(mime === "text/html" || mime === SVG_MIME_TYPE
				? declaredBytes > MAX_DOCUMENT_BYTES
				: mime.startsWith("image/") && declaredBytes > MAX_PREVIEW_IMAGE_BYTES)
		) {
			return { mime };
		}
		if (mime === "text/html") {
			// The thumbnail renderer accepts a 2 MiB document while the inline `content` is capped at
			// 64 KiB, so the body is read once at the larger bound and only the copy that travels in the
			// details is clamped. Truncating first produced a blank thumbnail for any page whose body
			// starts past the cap.
			const bytes = await readBoundedBytes(clone, MAX_DOCUMENT_BYTES);
			const document = decodeText(bytes);
			const content = clampInlineHtml(document);
			if (content.trim().length === 0) return { mime };
			return {
				mime: "text/html",
				content,
				thumbnailContent: document,
				thumbnailMime: "text/html",
				summary: `HTML preview (${bytes.byteLength} bytes)`,
			};
		}
		if (mime === SVG_MIME_TYPE) {
			// SVG is markup: the thumbnail pipeline renders it, and it only takes a string.
			const bytes = await readBoundedBytes(clone, MAX_DOCUMENT_BYTES);
			const markup = decodeText(bytes);
			if (markup.trim().length === 0) return { mime };
			return {
				mime,
				thumbnailContent: markup,
				thumbnailMime: SVG_MIME_TYPE,
				summary: `SVG preview (${bytes.byteLength} bytes)`,
			};
		}
		if (mime.startsWith("image/")) {
			const bytes = await readBoundedBytes(clone, MAX_PREVIEW_IMAGE_BYTES);
			return { mime, thumbnailContent: bytes, thumbnailMime: mime };
		}
		if (mime === "application/json" || mime.endsWith("+json") || mime === "text/plain") {
			const bytes = await readBoundedBytes(clone, MAX_INLINE_HTML_BYTES);
			const summary = describeJsonPreview(parseJson(decodeText(bytes)));
			return { mime, ...(summary ? { summary } : {}) };
		}
		return { mime };
	} catch (error) {
		rethrowAbort(signal, error);
		// A preview that cannot be read is optional: details omit it instead of failing.
		return undefined;
	} finally {
		// A branch above that reads nothing (video, audio, any other type) leaves the clone as a second
		// unconsumed stream. Cancel it, but never await it: a clone's cancel settles only once the original
		// is cancelled too, and the original belongs to the caller.
		clone?.body?.cancel().catch(() => {});
	}
}

/** Build the thumbnail/entry hints of a preview response without leaking its body. */
async function previewHint(
	response: Response,
	signal: AbortSignal | undefined,
): Promise<OpenDesignToolDetailsBase | undefined> {
	try {
		if (!response.ok) return undefined;
		const preview = await readResponsePreview(response, signal);
		if (!preview) return undefined;
		const thumbnailDataUrl = await previewThumbnail(preview, signal);
		return thumbnailDataUrl ? { thumbnailDataUrl } : {};
	} finally {
		// This response was fetched for the details alone; its own stream is never consumed. The cancel
		// is issued, not awaited: its clone may still be cancelling, and the two settle together.
		response.body?.cancel().catch(() => {});
	}
}

/**
 * Content identity of one preview, folded into its cache key. Length and validator headers are not
 * identity: two different bodies of equal length (or without any validator) would collide, and the
 * MIME stays in the key because identical bytes render differently as HTML versus SVG.
 */
function thumbnailFingerprint(content: string | Uint8Array, mimeType: string): string {
	return `${mimeType}\0${new Bun.CryptoHasher("sha256").update(content).digest("hex")}`;
}

/** Render a thumbnail from real preview bytes; unknown or failing previews yield `undefined`. */
async function previewThumbnail(
	preview: PreviewSnapshot,
	signal: AbortSignal | undefined,
	cache?: LRUCache<string, string>,
	cacheKey?: string,
): Promise<string | undefined> {
	const { thumbnailContent, thumbnailMime } = preview;
	if (thumbnailContent === undefined || thumbnailMime === undefined) return undefined;
	const key = cache && cacheKey ? `${cacheKey}\0${thumbnailFingerprint(thumbnailContent, thumbnailMime)}` : undefined;
	const cached = key ? cache?.get(key) : undefined;
	if (cached) return cached;
	try {
		const thumbnail = await openDesignThumbnail(thumbnailContent, thumbnailMime, signal);
		if (thumbnail && key) cache?.set(key, thumbnail);
		return thumbnail;
	} catch (error) {
		rethrowAbort(signal, error);
		return undefined;
	}
}

function rethrowAbort(signal: AbortSignal | undefined, error: unknown): void {
	const name = typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
	if (signal?.aborted || name === "AbortError" || name === "ToolAbortError") throw signal?.reason ?? error;
}

/** Copy at most `limit` bytes of a response body (the clone, never the consumer's stream). */
async function readBoundedBytes(response: PreviewResponse, limit: number): Promise<Uint8Array> {
	const body = response.body;
	if (!body) {
		const buffer = new Uint8Array(await response.arrayBuffer());
		return buffer.byteLength <= limit ? buffer : buffer.subarray(0, limit);
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = limit - total;
			if (value.byteLength >= remaining) {
				chunks.push(value.subarray(0, remaining));
				total += remaining;
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		if (total >= limit) reader.cancel().catch(() => {});
		else reader.releaseLock();
	}
	if (chunks.length === 0) return new Uint8Array(0);
	if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0);
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * Keep inline markup within the 64 KiB contract cap even when a lossy UTF-8 cut
 * at the read boundary expands into replacement characters.
 */
function clampInlineHtml(content: string): string {
	if (Buffer.byteLength(content, "utf8") <= MAX_INLINE_HTML_BYTES) return content;
	const bytes = new TextEncoder().encode(content);
	let bounded = decodeText(bytes.subarray(0, MAX_INLINE_HTML_BYTES));
	while (Buffer.byteLength(bounded, "utf8") > MAX_INLINE_HTML_BYTES && bounded.length > 0) {
		bounded = bounded.slice(0, -1);
	}
	return bounded;
}

/**
 * Fetch the project's real first preview file through the proxy's file route and
 * render its thumbnail. HTML, SVG and raster files come back raw; document
 * formats answer with their JSON text preview and simply yield no thumbnail.
 */
async function projectPreviewHint(
	client: OpenDesignClient,
	projectId: string,
	fileName: string | undefined,
	signal: AbortSignal | undefined,
): Promise<{ thumbnailDataUrl?: string }> {
	if (!fileName) return {};
	const request = requestOptions(projectId, signal);
	request.name = fileName;
	const response = await optionalRequest(client, "filePreview", request);
	if (!(response instanceof Response)) return {};
	try {
		const snapshot = await readResponsePreview(response, signal);
		if (!snapshot) return {};
		const thumbnailDataUrl = await previewThumbnail(
			snapshot,
			signal,
			thumbnailCacheFor(client),
			`${projectId}\0${fileName}`,
		);
		return thumbnailDataUrl ? { thumbnailDataUrl } : {};
	} finally {
		// The preview fetch exists only for this hint; leaving its stream open would keep the socket busy.
		response.body?.cancel().catch(() => {});
	}
}

/** Fetch a project's files for details, tolerating an unavailable daemon read. */
async function fetchProjectFiles(
	client: OpenDesignClient,
	projectId: string,
	signal: AbortSignal | undefined,
): Promise<{ items: ProjectFileSummary[]; total: number } | undefined> {
	const response = await optionalRequest(client, "files", requestOptions(projectId, signal));
	if (!response) return undefined;
	return projectFileSummaries(response.files);
}

/** Fetch a project envelope for the `files` action, which only returns the inventory. */
async function fetchProject(
	client: OpenDesignClient,
	projectId: string,
	signal: AbortSignal | undefined,
): Promise<Project | undefined> {
	const response = await optionalRequest(client, "project", requestOptions(projectId, signal));
	if (!response) return undefined;
	return minimalProject(response.project) ?? minimalProject(response);
}

/** Resolve the created run for `startRun`/`critique`, falling back to an artifact. */
async function runDetailsFor(
	client: OpenDesignClient,
	runId: string,
	signal: AbortSignal | undefined,
	suffix: string,
): Promise<OpenDesignToolDetails> {
	const fetched = await optionalRequest(client, "run", requestOptions(runId, signal));
	const run = minimalRun(fetched);
	if (run) return runDetails(run, suffix);
	return fallbackArtifact(runId, `Run ${runId}`, suffix);
}

// ── DTO projections ─────────────────────────────────────────────────────────

function minimalProject(value: unknown): Project | undefined {
	const record = asRecord(value);
	const id = text(record?.id);
	if (!id) return undefined;
	const project: Project = {
		id,
		name: clampLabel(text(record?.name) ?? id),
		skillId: nullableText(record?.skillId),
		designSystemId: nullableText(record?.designSystemId),
		createdAt: number(record?.createdAt) ?? 0,
		updatedAt: number(record?.updatedAt) ?? 0,
	};
	const lastUserQueryAt = number(record?.lastUserQueryAt);
	if (lastUserQueryAt !== undefined) project.lastUserQueryAt = lastUserQueryAt;
	const workspaceId = text(record?.workspaceId);
	if (workspaceId) project.workspaceId = workspaceId;
	const visibility = text(record?.workspaceVisibility);
	if (visibility === "personal" || visibility === "team") project.workspaceVisibility = visibility;
	const status = asRecord(record?.status);
	const statusValue = pickEnum(status?.value, PROJECT_DISPLAY_STATUSES);
	if (statusValue) {
		const statusInfo: ProjectStatusInfo = { value: statusValue };
		const updatedAt = number(status?.updatedAt);
		if (updatedAt !== undefined) statusInfo.updatedAt = updatedAt;
		const runId = text(status?.runId);
		if (runId) statusInfo.runId = runId;
		project.status = statusInfo;
	}
	return project;
}

function minimalRun(value: unknown): Run | undefined {
	const record = asRecord(value);
	const id = text(record?.id);
	const status = pickEnum(record?.status, RUN_STATUSES);
	if (!id || !status) return undefined;
	const run: Run = {
		id,
		projectId: nullableText(record?.projectId),
		conversationId: nullableText(record?.conversationId),
		assistantMessageId: nullableText(record?.assistantMessageId),
		agentId: nullableText(record?.agentId),
		status,
		createdAt: number(record?.createdAt) ?? 0,
		updatedAt: number(record?.updatedAt) ?? 0,
	};
	const clientRequestId = text(record?.clientRequestId);
	if (clientRequestId) run.clientRequestId = clientRequestId;
	const designSystemId = nullableText(record?.designSystemId);
	if (designSystemId !== null) run.designSystemId = designSystemId;
	const startedAt = number(record?.startedAt);
	if (startedAt !== undefined) run.startedAt = startedAt;
	const terminalAt = number(record?.terminalAt);
	if (terminalAt !== undefined) run.terminalAt = terminalAt;
	const cancelRequested = bool(record?.cancelRequested);
	if (cancelRequested !== undefined) run.cancelRequested = cancelRequested;
	const exitCode = number(record?.exitCode);
	if (exitCode !== undefined) run.exitCode = exitCode;
	const signal = text(record?.signal);
	if (signal) run.signal = clampLabel(signal);
	const error = text(record?.error);
	if (error) run.error = clampText(redactSecretValues(redactPaths(error)), MAX_TEXT_LENGTH);
	const errorCode = text(record?.errorCode);
	if (errorCode) run.errorCode = clampLabel(errorCode);
	const failureCategory = text(record?.failureCategory);
	if (failureCategory) run.failureCategory = clampLabel(failureCategory);
	const failureAction = text(record?.failureAction);
	if (failureAction) run.failureAction = clampLabel(failureAction);
	const retryable = bool(record?.retryable);
	if (retryable !== undefined) run.retryable = retryable;
	const resumable = bool(record?.resumable);
	if (resumable !== undefined) run.resumable = resumable;
	const endedWithUnfinishedWork = bool(record?.endedWithUnfinishedWork);
	if (endedWithUnfinishedWork !== undefined) run.endedWithUnfinishedWork = endedWithUnfinishedWork;
	const artifactCount = number(record?.artifactCount);
	if (artifactCount !== undefined) run.artifactCount = artifactCount;
	const artifactPaths = stringList(record?.artifactPaths, MAX_ARTIFACT_PATHS, MAX_LABEL_LENGTH * 2);
	if (artifactPaths.length > 0) run.artifactPaths = artifactPaths;
	const deliverableValid = bool(record?.deliverableValid);
	if (deliverableValid !== undefined) run.deliverableValid = deliverableValid;
	const deliverableValidation = pickEnum(record?.deliverableValidation, DELIVERABLE_VALIDATIONS);
	if (deliverableValidation) run.deliverableValidation = deliverableValidation;
	const deliverableEntryFile = text(record?.deliverableEntryFile);
	if (deliverableEntryFile) run.deliverableEntryFile = clampLabel(deliverableEntryFile);
	const deliverableArtifactKind = text(record?.deliverableArtifactKind) as ProjectFileKind | undefined;
	if (deliverableArtifactKind) run.deliverableArtifactKind = deliverableArtifactKind;
	// Dropped on purpose: workspace, strategyTask, executionDiagnostics,
	// failureDetail, eventsLogPath — daemon-internal graphs and absolute paths.
	return run;
}

function minimalDesignSystem(value: unknown): DesignSystem | undefined {
	const record = asRecord(value);
	const id = text(record?.id);
	if (!id) return undefined;
	const designSystem: DesignSystem = {
		id,
		title: clampLabel(text(record?.title) ?? id),
		category: clampText(text(record?.category) ?? "", MAX_LABEL_LENGTH),
		summary: clampText(text(record?.summary) ?? "", MAX_TEXT_LENGTH),
	};
	const swatches = stringList(record?.swatches, 8, 32);
	if (swatches.length > 0) designSystem.swatches = swatches;
	const surface = text(record?.surface);
	if (surface) designSystem.surface = surface as NonNullable<DesignSystem["surface"]>;
	const source = text(record?.source);
	if (source) designSystem.source = source as NonNullable<DesignSystem["source"]>;
	const status = text(record?.status);
	if (status) designSystem.status = status as NonNullable<DesignSystem["status"]>;
	const isEditable = bool(record?.isEditable);
	if (isEditable !== undefined) designSystem.isEditable = isEditable;
	const createdAt = text(record?.createdAt);
	if (createdAt) designSystem.createdAt = createdAt;
	const updatedAt = text(record?.updatedAt);
	if (updatedAt) designSystem.updatedAt = updatedAt;
	const projectId = text(record?.projectId);
	if (projectId) designSystem.projectId = projectId;
	const canMutate = bool(record?.canMutate);
	if (canMutate !== undefined) designSystem.canMutate = canMutate;
	const teamSynced = bool(record?.teamSynced);
	if (teamSynced !== undefined) designSystem.teamSynced = teamSynced;
	const teamShared = bool(record?.teamShared);
	if (teamShared !== undefined) designSystem.teamShared = teamShared;
	// Dropped on purpose: body (DESIGN.md), packageInfo (manifests, paths),
	// provenance (source file evidence).
	return designSystem;
}

function minimalSkill(value: unknown): Skill | undefined {
	const record = asRecord(value);
	const id = text(record?.id);
	if (!id) return undefined;
	const skill: Skill = {
		id,
		name: text(record?.name) ?? id,
		description: clampText(text(record?.description) ?? "", MAX_TEXT_LENGTH),
		triggers: stringList(record?.triggers, 12, MAX_LABEL_LENGTH),
		mode: (text(record?.mode) as Skill["mode"] | undefined) ?? "utility",
		previewType: text(record?.previewType) ?? "html",
		designSystemRequired: bool(record?.designSystemRequired) ?? false,
		defaultFor: stringList(record?.defaultFor, 12, MAX_LABEL_LENGTH),
		upstream: nullableText(record?.upstream),
		examplePrompt: clampText(text(record?.examplePrompt) ?? "", MAX_PROMPT_LENGTH),
		aggregatesExamples: bool(record?.aggregatesExamples) ?? false,
	};
	const surface = text(record?.surface);
	if (surface) skill.surface = surface as NonNullable<Skill["surface"]>;
	const platform = text(record?.platform);
	if (platform === "desktop" || platform === "mobile") skill.platform = platform;
	const scenario = text(record?.scenario);
	if (scenario) skill.scenario = scenario;
	const category = text(record?.category);
	if (category) skill.category = category;
	const source = text(record?.source);
	if (source) skill.source = source as NonNullable<Skill["source"]>;
	const featured = number(record?.featured);
	if (featured !== undefined) skill.featured = featured;
	const fidelity = text(record?.fidelity);
	if (fidelity === "wireframe" || fidelity === "high-fidelity") skill.fidelity = fidelity;
	const speakerNotes = bool(record?.speakerNotes);
	if (speakerNotes !== undefined) skill.speakerNotes = speakerNotes;
	const animations = bool(record?.animations);
	if (animations !== undefined) skill.animations = animations;
	const craftRequires = stringList(record?.craftRequires, 12, MAX_LABEL_LENGTH);
	if (craftRequires.length > 0) skill.craftRequires = craftRequires;
	const critiquePolicy = text(record?.critiquePolicy);
	if (critiquePolicy === "required" || critiquePolicy === "opt-in" || critiquePolicy === "opt-out") {
		skill.critiquePolicy = critiquePolicy;
	}
	const hasBody = bool(record?.hasBody);
	if (hasBody !== undefined) skill.hasBody = hasBody;
	const teamSynced = bool(record?.teamSynced);
	if (teamSynced !== undefined) skill.teamSynced = teamSynced;
	// Dropped on purpose: body (SKILL.md) and the i18n maps, which can be large.
	return skill;
}

function minimalPlugin(value: unknown): Plugin | undefined {
	const record = asRecord(value);
	const id = text(record?.id);
	if (!id) return undefined;
	const rawManifest = asRecord(record?.manifest);
	const manifest: PluginManifest = {
		name: text(rawManifest?.name) ?? id,
		version: text(rawManifest?.version) ?? "unknown",
	};
	const title = text(rawManifest?.title);
	if (title) manifest.title = title;
	const description = text(rawManifest?.description);
	if (description) manifest.description = clampText(description, MAX_TEXT_LENGTH);
	const tags = stringList(rawManifest?.tags, 8, 40);
	if (tags.length > 0) manifest.tags = tags;
	const plugin = {
		id,
		title: clampLabel(text(record?.title) ?? title ?? id),
		version: text(record?.version) ?? manifest.version,
		sourceKind: (text(record?.sourceKind) as Plugin["sourceKind"] | undefined) ?? "bundled",
		source: displaySource(record?.source),
		trust: (text(record?.trust) as Plugin["trust"] | undefined) ?? "restricted",
		capabilitiesGranted: stringList(record?.capabilitiesGranted, 20, 80),
		manifest,
		installedAt: number(record?.installedAt) ?? 0,
		updatedAt: number(record?.updatedAt) ?? 0,
	} satisfies Omit<Plugin, "fsPath">;
	// `fsPath` and the resolved/digest fields are daemon filesystem internals and
	// stay out of details; the cast notes the deliberate runtime projection.
	return plugin as unknown as Plugin;
}

// ── Summaries and projections ───────────────────────────────────────────────

function projectSummary(project: Project, fileCount?: number | undefined): string {
	const parts = [project.name];
	if (project.status?.value) parts.push(project.status.value);
	if (fileCount !== undefined) parts.push(`${fileCount} files`);
	if (project.skillId) parts.push(`skill ${project.skillId}`);
	return clampSummary(parts.join(", "));
}

function projectFileSummaries(value: unknown): { items: ProjectFileSummary[]; total: number } {
	const raw = asArray(value);
	const items: ProjectFileSummary[] = [];
	let total = 0;
	for (const entry of raw) {
		const record = asRecord(entry);
		const name = text(record?.name);
		if (!name) continue;
		total += 1;
		if (items.length >= MAX_PROJECT_FILES) continue;
		const item: ProjectFileSummary = { name: clampLabel(name) };
		const kind = text(record?.kind);
		if (kind) item.kind = kind;
		const bytes = number(record?.size);
		if (bytes !== undefined) item.bytes = bytes;
		items.push(item);
	}
	return { items, total };
}

function preferredPreviewFile(files: ProjectFileSummary[]): string | undefined {
	for (const kind of ["html", "image"]) {
		for (const file of files) {
			if (file.kind === kind) return file.name;
		}
	}
	return undefined;
}

function runDetails(run: Run, suffix?: string): OpenDesignRunDetails {
	const outcome = runOutcome(run);
	const details: OpenDesignRunDetails = {
		kind: "run",
		run,
		summary: clampSummary(
			`run ${run.id} ${run.status}${run.agentId ? `, agent ${run.agentId}` : ""}${suffix ? `; ${suffix}` : ""}${outcome ? `; ${outcome}` : ""}`,
		),
	};
	return details;
}

/**
 * Why a run failed, or why its deliverable was rejected. Renderers and the model's text both read the
 * summary, so a reason that lived only in the fallback text never reached either.
 */
function runOutcome(run: Run): string | undefined {
	const parts: string[] = [];
	if (run.errorCode === PROVIDER_PAYMENT_REQUIRED) {
		// Lead with the billing explanation: the summary is clamped, and a bare code reads like a bad request.
		parts.push(`${PAYMENT_REQUIRED_HINT} (${PROVIDER_PAYMENT_REQUIRED})`);
		if (run.error) parts.push(`provider: ${run.error}`);
	} else {
		const failure = [run.errorCode, run.error]
			.filter((part): part is string => typeof part === "string" && part.length > 0)
			.join(": ");
		if (failure.length > 0) parts.push(failure);
	}
	if (typeof run.exitCode === "number" && run.exitCode !== 0) parts.push(`exit ${run.exitCode}`);
	if (run.deliverableValid === false) {
		parts.push(`deliverable invalid${run.deliverableValidation ? ` (${run.deliverableValidation})` : ""}`);
	}
	return parts.length > 0 ? parts.join("; ") : undefined;
}

/** Unique font families from a design-system package manifest, for the collab viewer. */
function designSystemFonts(value: unknown): string[] {
	const packageInfo = asRecord(asRecord(value)?.packageInfo);
	const manifest = asRecord(packageInfo?.manifest);
	const fonts = asArray(manifest?.fonts);
	const families: string[] = [];
	for (const entry of fonts) {
		const family = text(asRecord(entry)?.family);
		if (!family || families.includes(family)) continue;
		families.push(clampLabel(family));
		if (families.length >= MAX_FONTS) break;
	}
	return families;
}

// ── Paths ───────────────────────────────────────────────────────────────────

function designSystemPreviewPath(designSystemId: string): string {
	return `/design-systems/${encodeURIComponent(designSystemId)}/preview`;
}

function designSystemShowcasePath(designSystemId: string): string {
	return `/design-systems/${encodeURIComponent(designSystemId)}/showcase`;
}

function skillExamplePath(skillId: string): string {
	return `/skills/${encodeURIComponent(skillId)}/example`;
}

function projectFilePreviewPath(projectId: string, fileName: string): string {
	return `/projects/${encodeURIComponent(projectId)}/files/${encodePathSegments(fileName)}/preview`;
}

function liveArtifactPreviewPath(artifactId: string, query: Record<string, string> | undefined): string {
	const params = new URLSearchParams();
	const projectId = query?.projectId;
	if (projectId) params.set("projectId", projectId);
	const search = params.toString();
	return `/live-artifacts/${encodeURIComponent(artifactId)}/preview${search ? `?${search}` : ""}`;
}

function encodePathSegments(value: string): string {
	return value
		.split("/")
		.filter(segment => segment.length > 0)
		.map(segment => encodeURIComponent(segment))
		.join("/");
}

// ── Request and formatting helpers ──────────────────────────────────────────

function requestOptions(id: string | undefined, signal: AbortSignal | undefined): OpenDesignRequest {
	const options: OpenDesignRequest = {};
	if (id) options.id = id;
	if (signal) options.signal = signal;
	return options;
}

/** One optional daemon read; failures mean the details omit this information. */
async function optionalRequest<
	K extends Exclude<
		OpenDesignAction,
		// `promptTemplate` and the live-artifact routes require call arguments this helper never builds.
		| "generateMedia"
		| "waitMediaTask"
		| "mediaTasks"
		| "promptTemplate"
		| "liveArtifacts"
		| "liveArtifactPreview"
		| "refreshLiveArtifact"
	>,
>(client: OpenDesignClient, action: K, options: OpenDesignRequest): Promise<OpenDesignResponses[K] | undefined> {
	try {
		return await client.request(action, options);
	} catch (error) {
		rethrowAbort(options.signal, error);
		return undefined;
	}
}

function fallbackArtifact(id: string | undefined, name: string, summary: string): OpenDesignArtifactDetails {
	return {
		kind: "artifact",
		id: clampIdentifier(id ?? "open-design"),
		name: clampLabel(name),
		summary: clampSummary(summary),
	};
}

function collect<T>(values: unknown[], project: (value: unknown) => T | undefined, limit: number): T[] {
	const items: T[] = [];
	for (const value of values) {
		const item = project(value);
		if (!item) continue;
		items.push(item);
		if (items.length >= limit) break;
	}
	return items;
}

function describeJsonPreview(value: unknown): string | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const kind = text(record.kind);
	const title = text(record.title) ?? text(record.file);
	const sections = asArray(record.sections).length;
	if (kind) {
		const parts = [`${kind} preview`];
		if (title) parts.push(title);
		if (sections > 0) parts.push(`${sections} sections`);
		return parts.join(": ");
	}
	return title;
}

function sanitizeDaemonUrl(value: string): string {
	if (!value) return "";
	try {
		const url = new URL(value);
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	} catch {
		return "";
	}
}

function responseMime(response: PreviewResponse): string {
	return normalizeMime(response.headers.get("content-type"));
}

function normalizeMime(value: string | null): string {
	if (!value) return "";
	return (value.split(";")[0] ?? "").trim().toLowerCase();
}

function headerNumber(value: string | null): number | undefined {
	if (!value) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function decodeText(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function parseJson(value: string): unknown {
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return undefined;
	}
}

function displaySource(value: unknown): string {
	const source = text(value) ?? "";
	if (!source.startsWith("/")) return clampText(source, MAX_TEXT_LENGTH);
	const parts = source.split("/").filter(Boolean);
	return clampText(parts.at(-1) ?? "", MAX_LABEL_LENGTH);
}

function clampSummary(value: string): string {
	return clampText(value, MAX_SUMMARY_LENGTH);
}

function clampLabel(value: string): string {
	return clampText(value, MAX_LABEL_LENGTH);
}

function clampIdentifier(value: string): string {
	return clampText(value, MAX_LABEL_LENGTH);
}

function clampText(value: string, maxLength: number): string {
	const compact = value.replace(/\s+/g, " ").trim();
	if (compact.length <= maxLength) return compact;
	return `${compact.slice(0, Math.max(0, maxLength - 3))}...`;
}

function stringList(value: unknown, limit: number, maxChars: number): string[] {
	if (!Array.isArray(value)) return [];
	const items: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const item = clampText(entry, maxChars);
		if (item.length === 0) continue;
		items.push(item);
		if (items.length >= limit) break;
	}
	return items;
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	if (typeof value !== "string") return undefined;
	return (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function asRecord(value: unknown): UnknownRecord | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as UnknownRecord;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.length > 0 ? value : undefined;
}

function nullableText(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}
