/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Open Design (`open_design`): the action as the head target, the id/name and
 * the result's facts (`5 projects`, `3 files`, `html · 48.2KB`, `running`) as
 * meta. Lists (projects, design systems, skills, plugins) show their first
 * rows; a project shows its files and their sizes; a run shows its latest
 * events. Nothing raw reaches the transcript: inline HTML, base64 thumbnails
 * and unbounded result text stay in `details` and every shown note is one
 * sanitized, truncated line.
 *
 * Terminal look: `open-design` (`src/ui/styles/tools/open-design.ts`).
 */
import {
	OUTCOME_UNKNOWN_HINT,
	type OpenDesignAction,
	type OpenDesignToolDetails,
} from "@oh-my-pi/open-design/contract";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { formatBytes, formatCount, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { PREVIEW_LIMITS, shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import type { ToolHead, ToolPresenter, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Actions the tool schema accepts (the raw stream/media client actions are not tool actions). */
export type OpenDesignToolAction =
	| Exclude<OpenDesignAction, "runEvents" | "generateMedia" | "waitMediaTask">
	| "waitRun"
	| "generate_media"
	| "wait_media_task";

/** Args the `open_design` tool accepts. */
export interface OpenDesignArgs {
	readonly action?: OpenDesignToolAction;
	readonly id?: string;
	readonly name?: string;
	readonly query?: Readonly<Record<string, string>>;
	readonly body?: Readonly<Record<string, unknown>>;
	/** Claude design zip path (an import). */
	readonly input?: string;
	/** Export destination file. */
	readonly output?: string;
	/** `waitRun` timeout. */
	readonly timeoutMs?: number;
}

/** One compact row of the `open-design` look. */
export interface OpenDesignTermRow {
	readonly label: string;
	readonly value?: string;
	readonly tone?: TspTone;
}

/** Terminal facts of the `open-design` look. */
export type OpenDesignTerm = {
	/** Real body rows behind `rows`, when `rows` ends with a truncation marker. */
	readonly total?: number;
	readonly look: "open-design";
	readonly result?: boolean;
	/** `Open Design`. */
	readonly title: string;
	/** The action in words (`create project`, `wait run`). */
	readonly action?: string;
	/** The id, name or daemon URL the call is about. */
	readonly subject?: string;
	/** Counts and state facts (`5 projects`, `online`, `html · 48.2KB`). */
	readonly facts?: readonly string[];
	/** Compact body rows. */
	readonly rows?: readonly OpenDesignTermRow[];
	/** A bounded note under the head (the details summary, `partial`). */
	readonly note?: string;
	readonly empty?: string;
	readonly error?: string;
};

/** Rows the body carries at most (expanded included). */
const MAX_ROWS = PREVIEW_LIMITS.EXPANDED_LINES;
/** Head facts a block shows. */
const MAX_FACTS = 5;

const ROWS_ROLE = "omp.tool.open_design.rows";

/** Action names whose camel-case split reads wrong. */
const ACTION_LABELS: Readonly<Record<string, string>> = {
	previewUrl: "preview URL",
	importClaudeDesign: "import Claude design",
	exportProject: "export",
	generate_media: "generate media",
	wait_media_task: "wait media task",
};

/** The action as people read it (`createProject` → `create project`); unknown text is sanitized. */
export function openDesignActionLabel(action: string | undefined): string | undefined {
	const name = action?.trim();
	if (!name) return undefined;
	return ACTION_LABELS[name] ?? oneLine(name.replace(/([a-z\d])([A-Z])/g, "$1 $2"), TRUNCATE_LENGTHS.SHORT);
}

/** Text made safe for a row: no controls, tabs expanded, one line, truncated. */
function oneLine(value: unknown, max: number = TRUNCATE_LENGTHS.LONG): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = replaceTabs(sanitizeText(value)).replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	return truncate(text, max);
}

/** A file path as a call shows it: home shortened, one truncated line. */
function fileText(value: unknown): string | undefined {
	const text = oneLine(value, TRUNCATE_LENGTHS.LINE);
	return text ? shortenPath(text) : undefined;
}

function joinNotes(...notes: (string | undefined)[]): string | undefined {
	const all = notes.filter((note): note is string => Boolean(note));
	return all.length > 0 ? all.join(" · ") : undefined;
}

/** What every kind's presentation carries. */
interface Presentation {
	readonly subject?: string;
	readonly facts: readonly string[];
	readonly rows: readonly OpenDesignTermRow[];
	/** Real rows behind `rows`, when `rows` ends with a truncation marker. */
	readonly total?: number;
	readonly note?: string;
	readonly empty?: string;
	readonly error?: string;
	readonly tone?: TspTone;
}

function fileValue(file: { readonly kind?: string; readonly bytes?: number }): string | undefined {
	const parts: string[] = [];
	const kind = oneLine(file.kind, TRUNCATE_LENGTHS.SHORT);
	if (kind) parts.push(kind);
	if (typeof file.bytes === "number" && Number.isFinite(file.bytes)) parts.push(formatBytes(file.bytes));
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Rows for the first `MAX_ROWS` of `total` names, with `… N more`. */
function nameRows(total: number, names: readonly string[]): OpenDesignTermRow[] {
	const rows = names.slice(0, MAX_ROWS).map(name => ({ label: name, tone: "muted" as const }));
	const hidden = total - rows.length;
	if (hidden > 0) rows.push({ label: `… ${hidden} more`, tone: "muted" });
	return rows;
}

/** Media facts: a preview or thumbnail is referenced, never inlined. */
function mediaFacts(details: OpenDesignToolDetails): string[] {
	const facts: string[] = [];
	if (details.previewUrl) facts.push("preview");
	if (details.thumbnailDataUrl) facts.push("thumbnail");
	return facts;
}

/** The compact presentation of one details payload. */
function present(details: OpenDesignToolDetails, partial: boolean): Presentation {
	const summary = oneLine(details.summary, TRUNCATE_LENGTHS.LONG);
	const note = joinNotes(summary, partial ? "partial" : undefined);
	const media = mediaFacts(details);

	switch (details.kind) {
		case "status": {
			const status = details.status;
			const facts: string[] = [];
			if (typeof status?.reachable === "boolean") facts.push(status.reachable ? "online" : "offline");
			const version = oneLine(status?.version, TRUNCATE_LENGTHS.SHORT);
			if (version) facts.push(version);
			facts.push(...media);
			return {
				subject: oneLine(status?.daemonUrl, TRUNCATE_LENGTHS.LINE),
				facts,
				rows: [],
				note,
				...(typeof status?.reachable === "boolean" && !status.reachable ? { tone: "warning" as const } : {}),
				empty: facts.length === 0 && !note ? "no status" : undefined,
			};
		}
		case "project": {
			const files = details.files;
			// `fileCount` is the daemon's total; `files` is capped and must not become the headline count.
			const total = details.fileCount ?? files?.length ?? 0;
			const rows: OpenDesignTermRow[] = (files ?? []).slice(0, MAX_ROWS).map(file => ({
				label: oneLine(file.name, TRUNCATE_LENGTHS.CONTENT) ?? "file",
				value: fileValue(file),
			}));
			const hidden = total - rows.length;
			if (hidden > 0) rows.push({ label: `… ${hidden} more`, tone: "muted" });
			const facts: string[] = [];
			if (files !== undefined || details.fileCount !== undefined) facts.push(formatCount("file", total));
			facts.push(...media);
			return {
				subject:
					oneLine(details.project?.name, TRUNCATE_LENGTHS.CONTENT) ??
					oneLine(details.project?.id, TRUNCATE_LENGTHS.LINE),
				facts,
				rows,
				total,
				note,
				empty: total === 0 && !note ? "no files" : undefined,
			};
		}
		case "projectList": {
			const projects = details.projects ?? [];
			return {
				facts: [formatCount("project", projects.length), ...media],
				rows: nameRows(
					projects.length,
					projects
						.slice(0, MAX_ROWS)
						.map(
							project =>
								oneLine(project?.name, TRUNCATE_LENGTHS.CONTENT) ??
								oneLine(project?.id, TRUNCATE_LENGTHS.LINE) ??
								"project",
						),
				),
				total: projects.length,
				note,
				empty: projects.length === 0 ? "no projects" : undefined,
			};
		}
		case "run": {
			const run = details.run;
			const rows: OpenDesignTermRow[] = [];
			const runError = oneLine(run?.error, TRUNCATE_LENGTHS.LONG);
			if (runError) rows.push({ label: runError, tone: "error" });
			const events = details.events ?? [];
			// Runs progress toward their latest event; show newest first so the collapsed preview is the tail.
			for (const event of events.slice(-MAX_ROWS).reverse()) {
				const label = oneLine(event, TRUNCATE_LENGTHS.LONG);
				if (label) rows.push({ label, tone: "muted" });
			}
			const hiddenEvents = events.length - Math.min(events.length, MAX_ROWS);
			if (hiddenEvents > 0) rows.push({ label: `… ${hiddenEvents} earlier events`, tone: "muted" });
			const facts: string[] = [];
			const status = oneLine(run?.status, TRUNCATE_LENGTHS.SHORT);
			if (status) facts.push(status);
			if (typeof details.progress === "number" && Number.isFinite(details.progress)) {
				const percent = Math.round(Math.min(1, Math.max(0, details.progress)) * 100);
				facts.push(`${percent}%`);
			}
			if (typeof run?.artifactCount === "number" && Number.isFinite(run.artifactCount)) {
				facts.push(formatCount("artifact", run.artifactCount));
			}
			const eventCount = (details.events ?? []).length;
			if (eventCount > 0) facts.push(formatCount("event", eventCount));
			facts.push(...media);
			return {
				subject: oneLine(run?.id, TRUNCATE_LENGTHS.LINE),
				facts,
				rows,
				total: rows.length - (hiddenEvents > 0 ? 1 : 0) + hiddenEvents,
				note,
				empty: facts.length === 0 && rows.length === 0 ? "no run data" : undefined,
			};
		}
		case "mediaTask": {
			const { task } = details;
			const rows: OpenDesignTermRow[] = [];
			const facts: string[] = [task.status];
			const failed = task.status === "failed" || task.status === "interrupted";
			if ("nextSince" in task) {
				const nextStep = oneLine(task.error?.nextStep, TRUNCATE_LENGTHS.SHORT);
				if (nextStep) facts.push(nextStep);
				if (task.file) {
					if (task.file.intentionalStub || task.file.usedStubFallback) facts.push("placeholder");
					rows.push({
						label: oneLine(task.file.name, TRUNCATE_LENGTHS.CONTENT) ?? "project file",
						value: fileValue({ kind: task.file.mime ?? task.file.kind, bytes: task.file.size }),
					});
				}
				for (const event of task.progress.slice(-3)) {
					const label = oneLine(event);
					if (label) rows.push({ label, tone: "muted" });
				}
			} else {
				facts.push("accepted");
			}
			return {
				subject: oneLine(task.taskId, TRUNCATE_LENGTHS.LINE),
				facts,
				rows,
				note: rows.length === 0 ? note : undefined,
				...(failed ? { tone: "error", error: oneLine(task.error?.message) ?? summary } : {}),
			};
		}
		case "artifact": {
			const content = typeof details.content === "string" ? details.content : undefined;
			const facts: string[] = [];
			if (content !== undefined) {
				facts.push("HTML preview", formatCount("char", content.length));
			}
			facts.push(...media);
			return {
				subject: oneLine(details.name, TRUNCATE_LENGTHS.CONTENT) ?? oneLine(details.id, TRUNCATE_LENGTHS.LINE),
				facts,
				rows: [],
				note,
				empty: facts.length === 0 && !note ? "no artifact" : undefined,
			};
		}
		case "export": {
			const facts: string[] = [];
			const format = oneLine(details.format, TRUNCATE_LENGTHS.SHORT);
			if (format) facts.push(format.toUpperCase());
			if (typeof details.bytes === "number" && Number.isFinite(details.bytes))
				facts.push(formatBytes(details.bytes));
			facts.push(...media);
			return {
				subject: oneLine(details.fileName, TRUNCATE_LENGTHS.CONTENT),
				facts,
				rows: [],
				note,
			};
		}
		case "designSystem": {
			const system = details.designSystem;
			const systemSummary = oneLine(system?.summary, TRUNCATE_LENGTHS.LONG);
			const rows: OpenDesignTermRow[] = systemSummary && !summary ? [{ label: systemSummary, tone: "muted" }] : [];
			const facts: string[] = [];
			const category = oneLine(system?.category, TRUNCATE_LENGTHS.SHORT);
			if (category) facts.push(category);
			facts.push(...media);
			return {
				subject: oneLine(system?.title, TRUNCATE_LENGTHS.CONTENT) ?? oneLine(system?.id, TRUNCATE_LENGTHS.LINE),
				facts,
				rows,
				note,
				empty: !system && !note ? "no design system" : undefined,
			};
		}
		case "designSystemList": {
			const systems = details.designSystems ?? [];
			return {
				facts: [formatCount("design system", systems.length), ...media],
				rows: nameRows(
					systems.length,
					systems
						.slice(0, MAX_ROWS)
						.map(
							system =>
								oneLine(system?.title, TRUNCATE_LENGTHS.CONTENT) ??
								oneLine(system?.id, TRUNCATE_LENGTHS.LINE) ??
								"design system",
						),
				),
				total: systems.length,
				note,
				empty: systems.length === 0 ? "no design systems" : undefined,
			};
		}
		case "skillList": {
			const skills = details.skills ?? [];
			return {
				facts: [formatCount("skill", skills.length), ...media],
				rows: nameRows(
					skills.length,
					skills
						.slice(0, MAX_ROWS)
						.map(
							skill =>
								oneLine(skill.name, TRUNCATE_LENGTHS.CONTENT) ??
								oneLine(skill.id, TRUNCATE_LENGTHS.LINE) ??
								"skill",
						),
				),
				total: skills.length,
				note,
				empty: skills.length === 0 ? "no skills" : undefined,
			};
		}
		case "pluginList": {
			const plugins = details.plugins ?? [];
			const rows: OpenDesignTermRow[] = plugins.slice(0, MAX_ROWS).map(plugin => ({
				label:
					oneLine(plugin.title, TRUNCATE_LENGTHS.CONTENT) ?? oneLine(plugin.id, TRUNCATE_LENGTHS.LINE) ?? "plugin",
				value: oneLine(plugin.version, TRUNCATE_LENGTHS.SHORT),
			}));
			const hidden = plugins.length - rows.length;
			if (hidden > 0) rows.push({ label: `… ${hidden} more`, tone: "muted" });
			return {
				facts: [formatCount("plugin", plugins.length), ...media],
				rows,
				total: plugins.length,
				note,
				empty: plugins.length === 0 ? "no plugins" : undefined,
			};
		}
		case "deploy": {
			const facts: string[] = [];
			const status = oneLine(details.status, TRUNCATE_LENGTHS.SHORT);
			if (status) facts.push(status);
			facts.push(...media);
			const url = oneLine(details.url, TRUNCATE_LENGTHS.LONG);
			return {
				subject: oneLine(details.projectId, TRUNCATE_LENGTHS.LINE),
				facts,
				rows: url ? [{ label: "url", value: url }] : [],
				note,
			};
		}
		case "error": {
			const code = oneLine(details.code, TRUNCATE_LENGTHS.SHORT);
			const message = oneLine(details.message, TRUNCATE_LENGTHS.LONG) ?? "Open Design request failed";
			return {
				facts: code ? [code] : [],
				rows: [],
				tone: "error",
				error: details.outcomeUnknown === true ? `${message} ${OUTCOME_UNKNOWN_HINT}` : message,
			};
		}
		default:
			return { facts: [...media], rows: [], note };
	}
}

/** A result without details: its bounded text lines. */
function presentText(text: string, partial: boolean): Presentation {
	const rows: OpenDesignTermRow[] = [];
	let total = 0;
	for (const raw of replaceTabs(sanitizeText(text)).split("\n")) {
		const line = raw.trimEnd();
		if (line.trim().length === 0) continue;
		total++;
		if (rows.length < MAX_ROWS) rows.push({ label: truncate(line, TRUNCATE_LENGTHS.LONG), tone: "muted" });
	}
	const hidden = total - rows.length;
	if (hidden > 0) rows.push({ label: `… ${hidden} more lines`, tone: "muted" });
	return {
		facts: [],
		rows,
		total,
		note: partial ? "partial" : undefined,
		empty: total === 0 ? "no output" : undefined,
	};
}

/** The facts a call shows before its result: file paths, an export format, a timeout. */
function callFacts(args: OpenDesignArgs | undefined): string[] {
	const facts: string[] = [];
	const input = fileText(args?.input);
	if (input) facts.push(`in ${input}`);
	const output = fileText(args?.output);
	if (output) facts.push(`out ${output}`);
	const format = oneLine(args?.body?.format, TRUNCATE_LENGTHS.SHORT);
	if (format) facts.push(format.toUpperCase());
	const source = oneLine(args?.body?.source, TRUNCATE_LENGTHS.SHORT);
	if (source) facts.push(`source ${source}`);
	const params = args?.query ? Object.keys(args.query).length : 0;
	if (params > 0) facts.push(formatCount("query param", params));
	if (typeof args?.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) {
		facts.push(`timeout ${args.timeoutMs}ms`);
	}
	return facts;
}

function headFor(
	args: OpenDesignArgs | undefined,
	presentation: Presentation | undefined,
	partial: boolean,
	cancelled: boolean,
): ToolHead {
	const action = openDesignActionLabel(args?.action);
	const meta: string[] = [];
	if (presentation?.subject) meta.push(presentation.subject);
	for (const fact of presentation?.facts ?? []) meta.push(fact);
	const facts = [...new Set(meta.filter(fact => fact.length > 0))]
		.slice(0, MAX_FACTS)
		.map(fact => truncate(fact, TRUNCATE_LENGTHS.TITLE));
	return {
		title: "Open Design",
		...(action ? { target: action, targetKind: "text" as const } : {}),
		...(facts.length > 0 ? { meta: facts } : {}),
		...(partial ? { note: "partial" as const } : cancelled ? { note: "cancelled" as const } : {}),
	};
}

/** The view of one call or result. */
function viewOf(
	args: OpenDesignArgs | undefined,
	presentation: Presentation,
	state: ToolViewState,
	result: boolean,
): ToolView {
	// A pending call is waiting, not partial; only a streamed result can be partial.
	const partial = result && state.isPartial && state.cancelled !== true;
	const cancelled = state.cancelled === true;
	const action = openDesignActionLabel(args?.action);
	const rows = presentation.rows;
	const facts = presentation.facts.slice(0, MAX_FACTS);
	const body: JSXNode[] = [];
	if (rows.length > 0) {
		body.push(
			<list key="rows" role={ROWS_ROLE}>
				{rows.map((row, index) => (
					<item
						key={String(index)}
						label={row.label}
						{...(row.value !== undefined ? { value: row.value } : {})}
						{...(row.tone !== undefined ? { tone: row.tone } : {})}
					/>
				))}
			</list>,
		);
	}
	if (presentation.note) {
		body.push(<text key="note" role="omp.tool.notice" spans={[{ s: "dim", t: presentation.note }]} wrap="word" />);
	}
	if (presentation.empty && rows.length === 0) {
		body.push(<text key="empty" spans={[{ s: "muted", t: presentation.empty }]} wrap="word" />);
	}
	return {
		head: headFor(args, presentation, partial, cancelled),
		...(presentation.tone ? { tone: presentation.tone } : {}),
		...(body.length > 0 ? { body } : {}),
		preview: { lines: PREVIEW_LIMITS.COLLAPSED_ITEMS },
		term: {
			look: "open-design",
			result,
			title: "Open Design",
			...(action ? { action } : {}),
			...(presentation.subject ? { subject: presentation.subject } : {}),
			...(facts.length > 0 ? { facts } : {}),
			...(rows.length > 0 ? { rows } : {}),
			...(presentation.total !== undefined ? { total: presentation.total } : {}),
			...(presentation.note ? { note: presentation.note } : {}),
			...(presentation.empty ? { empty: presentation.empty } : {}),
			...(presentation.error ? { error: presentation.error } : {}),
		} satisfies OpenDesignTerm,
	};
}

export const openDesignPresenter: ToolPresenter<OpenDesignArgs, OpenDesignToolDetails> = {
	merge: true,
	call(args, state): ToolView {
		const action = openDesignActionLabel(args?.action);
		const note = state.cancelled === true ? "cancelled" : action ? "waiting for the daemon…" : "…";
		const subject =
			oneLine(args?.id, TRUNCATE_LENGTHS.LINE) ??
			oneLine(args?.name, TRUNCATE_LENGTHS.CONTENT) ??
			oneLine(args?.body?.url, TRUNCATE_LENGTHS.LINE);
		return viewOf(args, { facts: callFacts(args), rows: [], note, subject }, state, false);
	},
	result(result, state, args): ToolView {
		const details = result.details;
		const text = resultText(result);
		const partial = state.isPartial && state.cancelled !== true;
		const presentation = details ? present(details, partial) : presentText(text, partial);
		const failed = result.isError === true || details?.kind === "error";
		if (!failed) return viewOf(args, presentation, state, true);
		const error = presentation.error ?? oneLine(text, TRUNCATE_LENGTHS.LONG) ?? "Open Design request failed";
		return viewOf(args, { ...presentation, error, tone: "error" }, state, true);
	},
};

registerToolPresenter("open_design", openDesignPresenter);
