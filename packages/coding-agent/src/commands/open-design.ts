/**
 * `omp open-design` — drive a local Open Design daemon from the terminal.
 *
 * The CLI is an explicit user surface: it works regardless of `openDesign.enabled`
 * (that setting only gates the model-facing `open_design` tool). The daemon URL is
 * read from the operator's authority view of `openDesign.daemonUrl`, so a project
 * settings file can never redirect the CLI; an empty value lets the client fall
 * back to `OD_DAEMON_URL`, then the default local daemon.
 *
 * Every proxy action is available under its kebab-case name. `run` (alias of
 * `startRun`), `get-run` (alias of `run`) and `export` (alias of `exportProject`)
 * are the three convenience spellings.
 */

import * as path from "node:path";
import { readPluginInstall } from "@oh-my-pi/open-design";
import { isRawResponse } from "@oh-my-pi/open-design/browser";
import { OpenDesignClient, OpenDesignError, type OpenDesignRequest } from "@oh-my-pi/open-design/client";
import { OPEN_DESIGN_ROUTES, type OpenDesignAction } from "@oh-my-pi/open-design/contract";
import { isRecord } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { openDesignHelp as commandHelp } from "../cli/command-help";
import { Settings } from "../config/settings";
import { resolveOpenDesignConnection } from "../tools/open-design-config";

/**
 * CLI verbs by action. Canonical kebab-case names first; the trailing aliases
 * override and extend them so `run` starts a run, `get-run` reads one, and
 * `export` downloads an export.
 */
const ACTION_NAMES: ReadonlyMap<string, OpenDesignAction> = (() => {
	const names = new Map<string, OpenDesignAction>();
	for (const action of Object.keys(OPEN_DESIGN_ROUTES) as OpenDesignAction[]) {
		names.set(
			action.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`),
			action,
		);
	}
	names.set("run", "startRun");
	names.set("get-run", "run");
	names.set("export", "exportProject");
	return names;
})();

const ACTION_OPTIONS = [...ACTION_NAMES.keys()];

/** Actions whose response body is an event stream consumed here, never written raw. */
const STREAM_ACTIONS: Readonly<Partial<Record<OpenDesignAction, true>>> = {
	installPlugin: true,
	runEvents: true,
};

/** Daemon live-artifact routes reject a request without a `projectId` query parameter. */
const LIVE_ARTIFACT_ACTIONS: Readonly<Partial<Record<OpenDesignAction, true>>> = {
	liveArtifacts: true,
	liveArtifactPreview: true,
	refreshLiveArtifact: true,
};

export default class OpenDesign extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: `Open Design action (default: status). Canonical actions are the kebab-case proxy routes; aliases: run, get-run, export`,
			required: false,
			options: ACTION_OPTIONS,
		}),
	};

	static flags = {
		id: Flags.string({
			description: "Route identifier (:id): project, run, design system, skill, plugin, brand, or routine id",
		}),
		name: Flags.string({ description: "File name for file-preview (:name)" }),
		query: Flags.string({
			description: 'Query parameters as a JSON object of strings, e.g. \'{"projectId":"prj_123"}\'',
		}),
		body: Flags.string({
			description: 'JSON request body for POST actions, e.g. \'{"format":"pdf"}\'',
		}),
		input: Flags.string({
			description: "Zip file to import (import-claude-design); sends it as the upload body",
		}),
		output: Flags.string({
			description: "Write the response body to a file ('-' for stdout); required for export",
		}),
		json: Flags.boolean({ description: "Print the full JSON response instead of a summary" }),
	};

	static examples = [
		"omp open-design status",
		"omp open-design projects --json",
		"omp open-design project --id prj_123",
		'omp open-design design-systems --query \'{"surface":"web"}\'',
		'omp open-design run --body \'{"projectId":"prj_123","prompt":"Make a landing page"}\'',
		"omp open-design get-run --id run_123",
		"omp open-design run-events --id run_123",
		"omp open-design file-preview --id prj_123 --name index.html",
		`omp open-design export --id prj_123 --body '{"format":"pdf"}' --output deck.pdf`,
		"omp open-design import-claude-design --input ./design.zip",
		'omp open-design live-artifacts --query \'{"projectId":"prj_123"}\'',
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(OpenDesign);
		const requested = args.action ?? "status";
		const action = ACTION_NAMES.get(requested);
		if (action === undefined) {
			throw new CliUsageError(`Unknown action "${requested}"; expected one of: ${ACTION_OPTIONS.join(", ")}`);
		}

		const route = OPEN_DESIGN_ROUTES[action];
		const needsId = route.path.includes(":id");
		const needsName = route.path.includes(":name");

		if (needsId && (flags.id === undefined || flags.id.length === 0)) {
			throw new CliUsageError(`action "${requested}" requires --id`);
		}
		if (!needsId && flags.id !== undefined) {
			throw new CliUsageError(`action "${requested}" does not take --id`);
		}
		if (needsName && (flags.name === undefined || flags.name.length === 0)) {
			throw new CliUsageError(`action "${requested}" requires --name`);
		}
		if (!needsName && flags.name !== undefined) {
			throw new CliUsageError(`action "${requested}" does not take --name`);
		}
		if (flags.body !== undefined && route.method !== "POST") {
			throw new CliUsageError(`action "${requested}" is ${route.method} and takes no --body`);
		}
		if (flags.input !== undefined && action !== "importClaudeDesign") {
			throw new CliUsageError("--input is only supported by import-claude-design");
		}
		if (flags.input !== undefined && flags.input.length === 0) {
			throw new CliUsageError("--input must name a zip file");
		}
		if (flags.input !== undefined && flags.body !== undefined) {
			throw new CliUsageError("--input and --body are mutually exclusive");
		}
		if (action === "importClaudeDesign" && flags.input === undefined) {
			throw new CliUsageError(`action "${requested}" requires --input <design.zip>`);
		}
		if (action === "importClaudeDesign" && flags.body !== undefined) {
			throw new CliUsageError(`action "${requested}" takes --input <design.zip>, not --body`);
		}
		if (flags.output !== undefined && flags.output.length === 0) {
			throw new CliUsageError("--output must name a file or '-'");
		}
		if (flags.output !== undefined && (!isRawResponse(action) || STREAM_ACTIONS[action] === true)) {
			const hint = isRawResponse(action)
				? "event streams always go to stdout"
				: "only export and preview actions return a file body";
			throw new CliUsageError(`action "${requested}" does not support --output (${hint})`);
		}
		if (action === "exportProject" && flags.output === undefined) {
			throw new CliUsageError(
				"export streams a binary file; pass --output <file> (or --output - to write it to stdout)",
			);
		}

		try {
			const query = parseQuery(flags.query);
			if (LIVE_ARTIFACT_ACTIONS[action] === true && query?.projectId === undefined) {
				throw new CliUsageError(`action "${requested}" requires --query '{"projectId":"<project id>"}'`);
			}
			const body = flags.input !== undefined ? await readImportZip(flags.input) : parseBody(flags.body);
			const request: OpenDesignRequest = {};
			if (flags.id !== undefined) request.id = flags.id;
			if (flags.name !== undefined) request.name = flags.name;
			if (query !== undefined) request.query = query;
			if (body !== undefined) request.body = body;

			const cwd = process.cwd();
			const settings = await Settings.loadReadOnly({ cwd });
			// Operator-trusted URL and token only; a checkout's `.env` must not choose the daemon.
			const client = new OpenDesignClient(resolveOpenDesignConnection(settings, { cwd }));

			if (action === "installPlugin") {
				const response = await client.request(action, request);
				if (!(response instanceof Response)) {
					throw new OpenDesignError("INVALID_RESPONSE", "plugin install did not return an event stream", 502);
				}
				const plugin = await readPluginInstall(response);
				const summary = flags.json ? JSON.stringify(plugin, null, 2) : `installed ${describeItem(plugin)}`;
				process.stdout.write(`${summary}\n`);
				return;
			}
			if (action === "runEvents") {
				const response = await client.request(action, request);
				if (!(response instanceof Response)) {
					throw new OpenDesignError("INVALID_RESPONSE", "run events did not return a stream", 502);
				}
				await writeStdout(response);
				return;
			}

			const result = await client.request(action, request);
			if (result instanceof Response) {
				await writeRawResponse(result, flags.output);
				return;
			}
			process.stdout.write(`${flags.json ? JSON.stringify(result, null, 2) : formatResult(action, result)}\n`);
		} catch (error) {
			if (error instanceof CliUsageError) throw error;
			if (error instanceof OpenDesignError) {
				const status = error.status > 0 ? ` (HTTP ${error.status})` : "";
				process.stderr.write(`open-design: ${error.code}${status}: ${error.message}\n`);
				process.exitCode = 1;
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			process.stderr.write(`open-design: ${message}\n`);
			process.exitCode = 1;
		}
	}
}

/** Parse `--query` as a JSON object whose every value is a string. */
function parseQuery(raw: string | undefined): Record<string, string> | undefined {
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new CliUsageError(`--query is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed)) throw new CliUsageError("--query must be a JSON object of string values");
	const query: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") throw new CliUsageError(`--query value for "${key}" must be a string`);
		query[key] = value;
	}
	return query;
}

/** Parse `--body` as arbitrary JSON. */
function parseBody(raw: string | undefined): unknown {
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw);
	} catch (error) {
		throw new CliUsageError(`--body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Load the Claude Design export zip as the multipart upload file. */
async function readImportZip(input: string): Promise<File> {
	const filePath = path.resolve(input);
	const file = Bun.file(filePath);
	if (!(await file.exists())) throw new CliUsageError(`--input not found: ${filePath}`);
	return new File([file], path.basename(filePath), { type: "application/zip" });
}

/** Stream a raw response body to `--output`, or to stdout for previews. */
async function writeRawResponse(response: Response, output: string | undefined): Promise<void> {
	if (output === undefined || output === "-") {
		await writeStdout(response);
		return;
	}
	const target = path.resolve(output);
	const bytes = await Bun.write(target, response);
	process.stderr.write(`open-design: wrote ${target} (${bytes} bytes)\n`);
}

/** Copy a response body to stdout chunk by chunk so SSE events appear as they arrive. */
async function writeStdout(response: Response): Promise<void> {
	const body = response.body;
	if (body === null) return;
	const reader = body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			if (value !== undefined) process.stdout.write(value);
		}
	} finally {
		reader.releaseLock();
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** One line for a list entry: id/name/title plus a few useful facets. */
function describeItem(entry: unknown): string {
	if (!isRecord(entry)) return String(entry);
	const id = text(entry.id);
	const name = text(entry.name) ?? text(entry.title) ?? text(entry.slug);
	const primary =
		id !== undefined && name !== undefined && name !== id ? `${id}  ${name}` : (id ?? name ?? "(unnamed)");
	const facets: string[] = [];
	const kind = text(entry.kind) ?? text(entry.type);
	if (kind !== undefined) facets.push(kind);
	const status = isRecord(entry.status) ? text(entry.status.value) : text(entry.status);
	if (status !== undefined) facets.push(status);
	if (typeof entry.size === "number") facets.push(`${entry.size} bytes`);
	if (entry.available === false) facets.push("unavailable");
	return facets.length > 0 ? `${primary}  [${facets.join(", ")}]` : primary;
}

const LIST_LABELS: ReadonlyArray<readonly [key: string, label: string]> = [
	["projects", "Projects"],
	["runs", "Runs"],
	["files", "Files"],
	["conversations", "Conversations"],
	["agents", "Agents"],
	["designSystems", "Design systems"],
	["skills", "Skills"],
	["plugins", "Plugins"],
	["templates", "Templates"],
	["designTemplates", "Design templates"],
	["promptTemplates", "Prompt templates"],
	["brands", "Brands"],
	["artifacts", "Live artifacts"],
	["routines", "Routines"],
	["deployments", "Deployments"],
];

function formatList(label: string, entries: readonly unknown[]): string {
	if (entries.length === 0) return `No ${label.toLowerCase()}.`;
	return [`${label} (${entries.length})`, ...entries.map(entry => `  ${describeItem(entry)}`)].join("\n");
}

function formatProject(project: Record<string, unknown>): string {
	const id = text(project.id) ?? "(unknown id)";
	const name = text(project.name);
	const status = isRecord(project.status) ? text(project.status.value) : undefined;
	const facets = status === undefined ? "" : `  [${status}]`;
	return name === undefined ? `${id}${facets}` : `${id}  ${name}${facets}`;
}

/** Human-readable summary; unrecognized bodies fall back to pretty JSON. */
export function formatResult(action: OpenDesignAction, result: unknown): string {
	if (!isRecord(result)) return JSON.stringify(result, null, 2);

	if (action === "status") {
		return [
			`daemon: ${text(result.daemonUrl) ?? "(unknown)"}`,
			`reachable: ${result.reachable === true ? "yes" : "no"}`,
			`version: ${text(result.version) ?? "(unknown)"}`,
			`auth: ${result.auth === true ? "token configured" : "no token configured"}`,
		].join("\n");
	}

	if (typeof result.schema === "string" && result.schema.startsWith("open-design.project-export-manifest")) {
		const lines = [
			`project: ${text(result.projectId) ?? "(unknown)"}`,
			`entry: ${text(result.entryFile) ?? "(none)"}`,
		];
		if (Array.isArray(result.files)) {
			lines.push(...result.files.map(file => `  ${describeItem(file)}`));
		}
		return lines.join("\n");
	}

	const project = result.project;
	if (isRecord(project)) {
		const lines = [`project: ${formatProject(project)}`];
		const conversationId = text(result.conversationId);
		if (conversationId !== undefined) lines.push(`conversation: ${conversationId}`);
		const entryFile = text(result.entryFile);
		if (entryFile !== undefined) lines.push(`entry: ${entryFile}`);
		const resolvedDir = text(result.resolvedDir);
		if (resolvedDir !== undefined) lines.push(`directory: ${resolvedDir}`);
		if (Array.isArray(result.copiedFiles)) lines.push(`copied files: ${result.copiedFiles.length}`);
		if (Array.isArray(result.files)) lines.push(`files: ${result.files.length}`);
		return lines.join("\n");
	}

	const brand = result.brand;
	if (isRecord(brand)) {
		const name = text(brand.name) ?? "(unnamed)";
		const id = text(result.id) ?? text(brand.id);
		return id === undefined ? `brand: ${name}` : `brand: ${id}  ${name}`;
	}

	const runId = text(result.runId);
	if (runId !== undefined) {
		const lines = [`run: ${runId}`];
		const conversationId = text(result.conversationId);
		if (conversationId !== undefined) lines.push(`conversation: ${conversationId}`);
		if (result.reused === true) lines.push("reused: yes");
		if (result.resumed === true) lines.push("resumed: yes");
		return lines.join("\n");
	}

	const run = result.run;
	if (isRecord(run)) return formatRun(run);

	// A deployment carries `id`/`projectId`/`status` exactly like a run, so it is matched first; without
	// this a deploy prints `run: <deployment id> [status]` and never shows the URL.
	if (text(result.url) !== undefined && text(result.status) !== undefined && text(result.projectId) !== undefined) {
		return `deployment: ${text(result.url)}  [${text(result.status)}]`;
	}
	if (text(result.projectId) !== undefined && text(result.status) !== undefined && text(result.id) !== undefined) {
		return formatRun(result);
	}

	if (text(result.url) !== undefined && text(result.file) !== undefined && text(result.csp) !== undefined) {
		return [`url: ${text(result.url)}`, `file: ${text(result.file)}`].join("\n");
	}

	for (const [key, label] of LIST_LABELS) {
		const entries = result[key];
		if (Array.isArray(entries)) return formatList(label, entries);
	}

	if (result.ok === true) return "ok";
	return JSON.stringify(result, null, 2);
}

function formatRun(run: Record<string, unknown>): string {
	const id = text(run.id) ?? "(unknown id)";
	const status = text(run.status) ?? "unknown";
	const projectId = text(run.projectId);
	const suffix = projectId === undefined ? "" : `  project ${projectId}`;
	return `run: ${id}  [${status}]${suffix}`;
}
