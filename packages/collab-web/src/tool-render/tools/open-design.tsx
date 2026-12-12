/**
 * `open_design` — read-only, offline-capable cards for the local Open Design daemon.
 *
 * Guests receive these details inside sealed tool results. This renderer never calls
 * the omp proxy or daemon: relative preview paths are host-only, while inline
 * thumbnails and srcDoc previews also work in static HTML session exports.
 */
import type { OpenDesignToolDetails } from "@oh-my-pi/open-design/contract";
import type { ReactNode } from "react";
import { useState } from "react";
import { Badge, Kv, KvGrid, Note, ResultText, Row, type Tone } from "../parts";
import type { ToolRenderer, ToolRenderProps, ToolResultLike } from "../types";
import { detailsRecord, isRecord, normalizeWs, num, str, truncate } from "../util";
import {
	formatByteSize,
	isMediaTaskSnapshot,
	mediaNextStep,
	mediaProgressLines,
	mediaStubLabels,
	mediaTaskState,
	safeExternalUrl,
	safeImageDataUrl,
	sandboxedPreviewDocument,
	stringList,
} from "./open-design-utils";

type DetailsKind = OpenDesignToolDetails["kind"];
type Details = Record<string, unknown> & { kind: DetailsKind };

const DETAILS_KINDS: readonly DetailsKind[] = [
	"status",
	"project",
	"projectList",
	"run",
	"mediaTask",
	"artifact",
	"export",
	"designSystem",
	"designSystemList",
	"skillList",
	"pluginList",
	"deploy",
	"error",
];

const KIND_LABELS: Record<DetailsKind, string> = {
	status: "daemon status",
	project: "project",
	projectList: "projects",
	run: "run",
	mediaTask: "media task",
	artifact: "artifact",
	export: "export",
	designSystem: "design system",
	designSystemList: "design systems",
	skillList: "skills",
	pluginList: "plugins",
	deploy: "deployment",
	error: "error",
};

function isDetailsKind(value: string | null): value is DetailsKind {
	return value !== null && (DETAILS_KINDS as readonly string[]).includes(value);
}

function detailsOf(result: ToolResultLike | undefined): Details | null {
	const details = detailsRecord(result);
	const kind = str(details?.kind);
	if (!details || !isDetailsKind(kind)) return null;
	return details as Details;
}

function records(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string | null {
	for (const key of keys) {
		const value = str(record[key]);
		if (value?.trim()) return value;
	}
	return null;
}

function statusText(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (isRecord(value)) return firstText(value, ["value", "status", "state"]);
	return null;
}

function statusTone(value: string | null): Tone | undefined {
	const status = value?.toLowerCase() ?? "";
	if (["succeeded", "success", "ready", "published", "reachable", "deployed", "completed"].includes(status)) {
		return "ok";
	}
	if (["failed", "failure", "error", "unreachable", "canceled", "cancelled"].includes(status)) return "err";
	if (["running", "queued", "pending", "in_progress", "deploying", "building"].includes(status)) return "warn";
	return status ? "accent" : undefined;
}

function countLabel(count: number, singular: string): string {
	return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function displaySummary(details: Details | null): string | null {
	if (!details) return null;
	switch (details.kind) {
		case "status": {
			const status = isRecord(details.status) ? details.status : {};
			const reachable = status.reachable === true ? "reachable" : status.reachable === false ? "unreachable" : null;
			return [reachable, str(status.version)].filter(Boolean).join(" · ") || null;
		}
		case "project": {
			const project = isRecord(details.project) ? details.project : {};
			return firstText(project, ["name", "title", "id"]);
		}
		case "projectList":
			return countLabel(records(details.projects).length, "project");
		case "run": {
			const run = isRecord(details.run) ? details.run : {};
			return [firstText(run, ["id"]), statusText(run.status)].filter(Boolean).join(" · ") || null;
		}
		case "mediaTask": {
			const task = isRecord(details.task) ? details.task : {};
			const file = isRecord(task.file) ? task.file : {};
			return (
				[str(task.taskId), str(file.surface), str(file.model), statusText(task.status)]
					.filter(Boolean)
					.join(" · ") || null
			);
		}
		case "artifact":
			return firstText(details, ["name", "id"]);
		case "export":
			return [str(details.format), firstText(details, ["fileName", "filename"])].filter(Boolean).join(" · ") || null;
		case "designSystem": {
			const designSystem = isRecord(details.designSystem) ? details.designSystem : {};
			return firstText(designSystem, ["title", "name", "id"]);
		}
		case "designSystemList":
			return countLabel(records(details.designSystems).length, "design system");
		case "skillList":
			return countLabel(records(details.skills).length, "skill");
		case "pluginList":
			return countLabel(records(details.plugins).length, "plugin");
		case "deploy":
			return (
				[statusText(details.status), str(details.url) ?? str(details.projectId)].filter(Boolean).join(" · ") || null
			);
		case "error":
			return [str(details.code), str(details.message)].filter(Boolean).join(" · ") || null;
	}
}

function Summary({ args, result }: ToolRenderProps): ReactNode {
	const details = detailsOf(result);
	const action = str(args.action);
	const summary = displaySummary(details) ?? str(details?.summary);
	return (
		<>
			<span className="tv-pattern">{details ? KIND_LABELS[details.kind] : (action ?? "Open Design")}</span>
			{action && details && <Badge>{action}</Badge>}
			{summary && <span className="tv-muted"> · {truncate(normalizeWs(summary), 100)}</span>}
		</>
	);
}

function DetailSummary({ details }: { details: Details }): ReactNode {
	const summary = str(details.summary)?.trim();
	return summary ? <div className="tv-od-summary">{summary}</div> : null;
}

function Thumbnail({ details, name }: { details: Details; name: string }): ReactNode {
	const src = safeImageDataUrl(details.thumbnailDataUrl);
	if (!src) return null;
	return <img className="tv-od-thumbnail" src={src} alt={`${name} thumbnail`} loading="lazy" />;
}

function ExternalPreviewLink({ value }: { value: unknown }): ReactNode {
	const url = safeExternalUrl(value);
	if (url) {
		return (
			<a className="tv-od-link" href={url} target="_blank" rel="noopener noreferrer">
				Open preview <span aria-hidden="true">↗</span>
			</a>
		);
	}
	if (typeof value === "string" && value.trim()) {
		return (
			<span className="tv-od-host-only">
				Preview is available from the host; guests never call the daemon proxy.
			</span>
		);
	}
	return null;
}

function FileTable({ files, total }: { files: Record<string, unknown>[]; total: number | null }): ReactNode {
	const [expanded, setExpanded] = useState(false);
	if (files.length === 0) {
		return total !== null && total > 0 ? (
			<div className="tv-od-host-only">{countLabel(total, "file")}; file names are available on the host.</div>
		) : null;
	}
	const shown = expanded ? files : files.slice(0, 8);
	// A host that knows the real total may list only part of it; never promise more rows than exist.
	const expandLabel =
		total !== null && total > files.length
			? `show all ${files.length} of ${total} files`
			: `show all ${files.length} files`;
	return (
		<div className="tv-od-section">
			<div className="tv-od-section-title">Files · {total ?? files.length}</div>
			<div className="tv-od-table" role="table" aria-label="Project files">
				{shown.map((file, index) => {
					const name = firstText(file, ["name", "fileName", "path"]) ?? `file ${index + 1}`;
					const kind = firstText(file, ["kind", "type"]);
					const size = formatByteSize(file.bytes ?? file.size ?? file.sizeBytes);
					return (
						<div className="tv-od-file-row" role="row" key={`${name}-${index}`}>
							<span className="tv-od-file-name" role="cell" title={name}>
								{name}
							</span>
							<span className="tv-od-file-meta" role="cell">
								{[kind, size].filter(Boolean).join(" · ")}
							</span>
						</div>
					);
				})}
			</div>
			{files.length > 8 && (
				<button type="button" className="tv-expand" onClick={() => setExpanded(value => !value)}>
					{expanded ? "show fewer files" : expandLabel}
				</button>
			)}
		</div>
	);
}

function ProjectBody({ details }: { details: Details }): ReactNode {
	const project = isRecord(details.project) ? details.project : {};
	const name = firstText(project, ["name", "title", "id"]) ?? "Untitled project";
	const id = str(project.id);
	const designSystemId = str(project.designSystemId);
	const status = statusText(project.status) ?? statusText(details.status);
	const detailFiles = records(details.files);
	const files = detailFiles.length > 0 ? detailFiles : records(project.files);
	// The producer caps the embedded list at 50 and reports the real total in `fileCount`.
	const embeddedFileCount = Array.isArray(details.files) || Array.isArray(project.files) ? files.length : null;
	const reportedFileCount = num(details.fileCount);
	// A total below the rows it describes is impossible: keep the rows' own count.
	const fileCount =
		reportedFileCount !== null && Number.isInteger(reportedFileCount) && reportedFileCount >= files.length
			? reportedFileCount
			: embeddedFileCount;
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{name}</strong>
				{status && <Badge tone={statusTone(status)}>{status}</Badge>}
			</div>
			<KvGrid>
				{id && <Kv k="project">{id}</Kv>}
				{designSystemId && <Kv k="design system">{designSystemId}</Kv>}
				{fileCount !== null && <Kv k="files">{fileCount}</Kv>}
			</KvGrid>
			<Thumbnail details={details} name={name} />
			<ExternalPreviewLink value={details.previewUrl} />
			<FileTable files={files} total={fileCount} />
		</>
	);
}

function runProgress(run: Record<string, unknown>, details: Details): number | null {
	const raw = details.progress ?? run.progress;
	if (isRecord(raw)) {
		const completed = num(raw.completed) ?? num(raw.current);
		const total = num(raw.total);
		if (completed !== null && total !== null && total > 0)
			return Math.max(0, Math.min(100, (completed / total) * 100));
	}
	const value = num(raw);
	if (value === null || value < 0) return null;
	return Math.max(0, Math.min(100, value <= 1 ? value * 100 : value));
}

interface EventView {
	label: string;
	message: string | null;
}

function runEvents(run: Record<string, unknown>, details: Details): EventView[] {
	const source = Array.isArray(details.events) ? details.events : run.events;
	if (!Array.isArray(source)) return [];
	const events: EventView[] = [];
	for (const item of source) {
		if (typeof item === "string" && item.trim()) events.push({ label: "event", message: item });
		if (!isRecord(item)) continue;
		const label = firstText(item, ["type", "kind", "event", "name"]) ?? "event";
		const message = firstText(item, ["message", "summary", "text", "detail"]);
		events.push({ label, message });
	}
	return events.slice(-6);
}

function RunBody({ details }: { details: Details }): ReactNode {
	const run = isRecord(details.run) ? details.run : {};
	const id = firstText(run, ["id", "runId"]) ?? "Run";
	const status = statusText(run.status) ?? statusText(details.status);
	const progress = runProgress(run, details);
	const events = runEvents(run, details);
	const artifactCount = num(run.artifactCount) ?? num(details.artifactCount);
	const projectId = str(run.projectId);
	const error = firstText(run, ["error", "errorCode"]) ?? str(details.error);
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{id}</strong>
				{status && <Badge tone={statusTone(status)}>{status}</Badge>}
			</div>
			<KvGrid>
				{projectId && <Kv k="project">{projectId}</Kv>}
				{artifactCount !== null && <Kv k="artifacts">{artifactCount}</Kv>}
			</KvGrid>
			{progress !== null && (
				<div className="tv-od-progress-wrap">
					<div className="tv-od-progress-label">
						<span>Progress</span>
						<span>{Math.round(progress)}%</span>
					</div>
					<div
						className="tv-od-progress"
						role="progressbar"
						aria-label="Open Design run progress"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={Math.round(progress)}
					>
						<span style={{ width: `${progress}%` }} />
					</div>
				</div>
			)}
			{events.length > 0 && (
				<div className="tv-od-section">
					<div className="tv-od-section-title">Recent events</div>
					<div className="tv-list">
						{events.map((event, index) => (
							<div className="tv-row" key={`${event.label}-${index}`}>
								<span className="tv-row-key">{event.label}</span>
								<span className="tv-row-val">{event.message ?? "—"}</span>
							</div>
						))}
					</div>
				</div>
			)}
			{error && <Note tone="err">{error}</Note>}
		</>
	);
}

const MEDIA_PROGRESS_LINE_LIMIT = 12;

/** Offline card for a media submission receipt or wait snapshot. Never calls the daemon. */
function MediaTaskBody({ details, isError }: { details: Details; isError: boolean }): ReactNode {
	const task = isRecord(details.task) ? details.task : {};
	const file = isRecord(task.file) ? task.file : null;
	const error = isRecord(task.error) ? task.error : null;
	const taskId = str(task.taskId) ?? "Media task";
	const status = statusText(task.status);
	const state = mediaTaskState(status, isError);
	const snapshot = isMediaTaskSnapshot(task);
	const projectId = str(details.projectId) ?? str(task.projectId);
	const surface = (file && str(file.surface)) ?? str(task.surface);
	const model = (file && str(file.model)) ?? str(task.model);
	const providerId = file ? str(file.providerId) : null;
	const progress = mediaProgressLines(task.progress);
	const shownProgress = progress.slice(-MEDIA_PROGRESS_LINE_LIMIT);
	const stubLabels = mediaStubLabels(file);
	const fileName = file ? firstText(file, ["name", "fileName"]) : null;
	const fileSize = file ? formatByteSize(file.size ?? file.bytes) : null;
	const fileMime = file ? str(file.mime) : null;
	const errorMessage = error ? firstText(error, ["message"]) : null;
	const errorCode = error ? firstText(error, ["code"]) : null;
	const errorStatus = error ? num(error.status) : null;
	const retryable = error && typeof error.retryable === "boolean" ? error.retryable : null;
	const nextStep = error ? mediaNextStep(error.nextStep) : null;
	const tone = state === "done" ? "ok" : state === "pending" ? "warn" : "err";
	const badgeStatus = state === "failed" ? "failed" : state === "interrupted" ? "interrupted" : status;
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{taskId}</strong>
				{badgeStatus && <Badge tone={tone}>{badgeStatus}</Badge>}
				{stubLabels.length > 0 && <Badge tone="warn">placeholder</Badge>}
			</div>
			<KvGrid>
				{projectId && <Kv k="project">{projectId}</Kv>}
				{surface && <Kv k="surface">{surface}</Kv>}
				{model && <Kv k="model">{model}</Kv>}
				{providerId && <Kv k="provider">{providerId}</Kv>}
				{state === "done" && fileName && <Kv k="file">{fileName}</Kv>}
				{state === "done" && fileSize && <Kv k="size">{fileSize}</Kv>}
				{state === "done" && fileMime && <Kv k="mime">{fileMime}</Kv>}
			</KvGrid>
			{state === "pending" && (
				<Note tone="warn">
					{snapshot
						? "The task is still queued or running; no output file exists yet."
						: "The submission was accepted; the task is queued or running and no output file exists yet."}
				</Note>
			)}
			{state === "done" && !file && <Note tone="warn">The task finished without a recorded output file.</Note>}
			{state === "done" && stubLabels.length > 0 && (
				<Note tone="warn">
					{`Placeholder output (${stubLabels.join(" · ")}): this file is not a generated deliverable.`}
				</Note>
			)}
			{(state === "failed" || state === "interrupted") && (
				<>
					<Note tone="err">
						{errorMessage ??
							(state === "interrupted"
								? "The media task was interrupted without an error message."
								: "The media task failed without an error message.")}
					</Note>
					{(errorCode || errorStatus !== null || retryable !== null) && (
						<KvGrid>
							{errorCode && <Kv k="error code">{errorCode}</Kv>}
							{errorStatus !== null && <Kv k="http status">{errorStatus}</Kv>}
							{retryable !== null && <Kv k="retryable">{retryable ? "yes" : "no"}</Kv>}
						</KvGrid>
					)}
					{nextStep ? (
						<div className="tv-od-section">
							<div className="tv-od-section-title">Next step · {nextStep.id}</div>
							<div>
								<strong>{nextStep.label}</strong>
								<span className="tv-muted"> — {nextStep.guidance}</span>
							</div>
						</div>
					) : (
						<div className="tv-od-host-only">No next-step guidance was recorded.</div>
					)}
				</>
			)}
			{progress.length > 0 && (
				<div className="tv-od-section">
					<div className="tv-od-section-title">Progress · {countLabel(progress.length, "line")}</div>
					<div className="tv-list">
						{shownProgress.map((line, index) => (
							<Row key={`${index}-${line}`}>{line}</Row>
						))}
					</div>
					{progress.length > shownProgress.length && (
						<div className="tv-od-host-only">
							Showing the last {shownProgress.length} of {progress.length} progress lines.
						</div>
					)}
				</div>
			)}
		</>
	);
}

function ArtifactBody({ details }: { details: Details }): ReactNode {
	const [previewOpen, setPreviewOpen] = useState(false);
	const name = firstText(details, ["name", "id"]) ?? "Artifact";
	const id = str(details.id);
	const source = details.content ?? details.inlineContent;
	const preview = sandboxedPreviewDocument(source);
	return (
		<>
			<DetailSummary details={details} />
			<KvGrid>
				<Kv k="artifact">{name}</Kv>
				{id && id !== name && <Kv k="id">{id}</Kv>}
			</KvGrid>
			<Thumbnail details={details} name={name} />
			{preview ? (
				<div className="tv-od-preview">
					<button type="button" className="tv-od-preview-toggle" onClick={() => setPreviewOpen(value => !value)}>
						{previewOpen ? "Hide inline preview" : "Show inline preview"}
					</button>
					<span className="tv-od-host-only">Scripts are isolated; network access is blocked.</span>
					{previewOpen && (
						<iframe
							className="tv-od-frame"
							title={`${name} inline preview`}
							srcDoc={preview}
							sandbox="allow-scripts"
						/>
					)}
				</div>
			) : (
				<div className="tv-od-host-only">No inline preview was captured. Open this artifact from the host.</div>
			)}
		</>
	);
}

function ExportBody({ details }: { details: Details }): ReactNode {
	const format = str(details.format) ?? "unknown";
	const fileName = firstText(details, ["fileName", "filename"]) ?? "export";
	const bytes = formatByteSize(details.bytes ?? details.size ?? details.sizeBytes);
	return (
		<>
			<DetailSummary details={details} />
			<KvGrid>
				<Kv k="file">{fileName}</Kv>
				<Kv k="format">
					<Badge tone="accent">{format}</Badge>
				</Kv>
				{bytes && <Kv k="size">{bytes}</Kv>}
			</KvGrid>
		</>
	);
}

function safeSwatch(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const color = value.trim();
	return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color) ? color : null;
}

function Swatches({ value }: { value: unknown }): ReactNode {
	const colors = Array.isArray(value) ? value.filter(item => typeof item === "string").slice(0, 12) : [];
	if (colors.length === 0) return null;
	return (
		<span className="tv-od-swatches" aria-label="Design system palette">
			{colors.map((item, index) => {
				const raw = str(item) ?? "";
				const color = safeSwatch(item);
				return (
					<span
						className="tv-od-swatch"
						key={`${raw}-${index}`}
						title={raw}
						aria-label={`Palette color ${raw}`}
						style={color ? { backgroundColor: color } : undefined}
					/>
				);
			})}
		</span>
	);
}

function fontNames(designSystem: Record<string, unknown>): string[] {
	const typography = isRecord(designSystem.typography) ? designSystem.typography : null;
	const packageInfo = isRecord(designSystem.packageInfo) ? designSystem.packageInfo : null;
	const manifest = packageInfo && isRecord(packageInfo.manifest) ? packageInfo.manifest : null;
	const raw = designSystem.fonts ?? typography?.fonts ?? manifest?.fonts;
	const direct = stringList(raw, 8);
	if (direct.length > 0 || !Array.isArray(raw)) return direct;
	const names: string[] = [];
	for (const font of raw) {
		if (!isRecord(font)) continue;
		const name = firstText(font, ["family", "name", "fontFamily"]);
		if (name && !names.includes(name)) names.push(name);
		if (names.length === 8) break;
	}
	return names;
}

function DesignSystemBody({ details }: { details: Details }): ReactNode {
	const designSystem = isRecord(details.designSystem) ? details.designSystem : {};
	const name = firstText(designSystem, ["title", "name", "id"]) ?? "Design system";
	const summary = firstText(designSystem, ["summary", "description"]);
	const category = str(designSystem.category);
	const surface = str(designSystem.surface);
	const source = str(designSystem.source);
	const status = statusText(designSystem.status);
	const detailFonts = stringList(details.fonts, 8);
	const fonts = detailFonts.length > 0 ? detailFonts : fontNames(designSystem);
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{name}</strong>
				{status && <Badge tone={statusTone(status)}>{status}</Badge>}
			</div>
			{(category || surface || source) && (
				<KvGrid>
					{category && <Kv k="category">{category}</Kv>}
					{surface && <Kv k="surface">{surface}</Kv>}
					{source && <Kv k="source">{source}</Kv>}
				</KvGrid>
			)}
			{summary && <div className="tv-od-summary">{summary}</div>}
			<Thumbnail details={details} name={name} />
			<ExternalPreviewLink value={details.previewUrl} />
			<div className="tv-od-palette-row">
				<span className="tv-od-section-title">Palette</span>
				<Swatches value={designSystem.swatches ?? designSystem.palette} />
			</div>
			{fonts.length > 0 && (
				<div className="tv-od-palette-row">
					<span className="tv-od-section-title">Fonts</span>
					<span>{fonts.join(" · ")}</span>
				</div>
			)}
		</>
	);
}

interface CompactTableProps<T> {
	label: string;
	columns: readonly string[];
	items: readonly T[];
	rowKey(item: T, index: number): string;
	row(item: T, index: number): ReactNode[];
}

function CompactTable<T>({ label, columns, items, rowKey, row }: CompactTableProps<T>): ReactNode {
	const [expanded, setExpanded] = useState(false);
	const limit = expanded ? items.length : 8;
	const shown = items.slice(0, limit);
	return (
		<div className="tv-od-section">
			<div className="tv-od-table-wrap">
				<table className="tv-od-data-table">
					<caption>{countLabel(items.length, label)}</caption>
					<thead>
						<tr>
							{columns.map(column => (
								<th key={column}>{column}</th>
							))}
						</tr>
					</thead>
					<tbody>
						{shown.map((item, index) => (
							<tr key={rowKey(item, index)}>
								{row(item, index).map((cell, cellIndex) => (
									<td key={cellIndex}>{cell}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{items.length > 8 && (
				<button type="button" className="tv-expand" onClick={() => setExpanded(value => !value)}>
					{expanded ? "show fewer" : `show all ${items.length}`}
				</button>
			)}
		</div>
	);
}

function ProjectListBody({ details }: { details: Details }): ReactNode {
	const projects = records(details.projects);
	return (
		<>
			<DetailSummary details={details} />
			<CompactTable
				label="project"
				columns={["Name", "ID", "Status", "Design system"]}
				items={projects}
				rowKey={(project, index) => str(project.id) ?? `project-${index}`}
				row={project => [
					firstText(project, ["name", "title"]) ?? "Untitled",
					str(project.id) ?? "—",
					statusText(project.status) ?? "—",
					str(project.designSystemId) ?? "—",
				]}
			/>
		</>
	);
}

function DesignSystemListBody({ details }: { details: Details }): ReactNode {
	const designSystems = records(details.designSystems);
	return (
		<>
			<DetailSummary details={details} />
			<CompactTable
				label="design system"
				columns={["Name", "Category", "Palette", "Source"]}
				items={designSystems}
				rowKey={(designSystem, index) => str(designSystem.id) ?? `design-system-${index}`}
				row={designSystem => [
					firstText(designSystem, ["title", "name", "id"]) ?? "Untitled",
					str(designSystem.category) ?? "—",
					<Swatches value={designSystem.swatches ?? designSystem.palette} />,
					str(designSystem.source) ?? statusText(designSystem.status) ?? "—",
				]}
			/>
		</>
	);
}

function SkillListBody({ details }: { details: Details }): ReactNode {
	const skills = records(details.skills);
	return (
		<>
			<DetailSummary details={details} />
			<CompactTable
				label="skill"
				columns={["Skill", "Category", "Mode", "Description"]}
				items={skills}
				rowKey={(skill, index) => str(skill.id) ?? `skill-${index}`}
				row={skill => {
					const description = firstText(skill, ["description", "summary"]);
					return [
						firstText(skill, ["name", "title", "id"]) ?? "Unnamed skill",
						str(skill.category) ?? str(skill.scenario) ?? "—",
						str(skill.mode) ?? "—",
						description ? (
							<span className="tv-od-description" title={description}>
								{description}
							</span>
						) : (
							"—"
						),
					];
				}}
			/>
		</>
	);
}

function PluginListBody({ details }: { details: Details }): ReactNode {
	const plugins = records(details.plugins);
	return (
		<>
			<DetailSummary details={details} />
			<CompactTable
				label="plugin"
				columns={["Plugin", "Version", "Trust", "Description"]}
				items={plugins}
				rowKey={(plugin, index) => str(plugin.id) ?? `plugin-${index}`}
				row={plugin => {
					const manifest = isRecord(plugin.manifest) ? plugin.manifest : null;
					const description =
						firstText(plugin, ["description", "summary"]) ??
						(manifest ? firstText(manifest, ["description", "summary"]) : null);
					return [
						firstText(plugin, ["title", "name", "id"]) ?? "Unnamed plugin",
						str(plugin.version) ?? str(plugin.sourceMarketplaceEntryVersion) ?? "—",
						str(plugin.trust) ?? str(plugin.marketplaceTrust) ?? str(plugin.sourceKind) ?? "—",
						description ? (
							<span className="tv-od-description" title={description}>
								{description}
							</span>
						) : (
							"—"
						),
					];
				}}
			/>
		</>
	);
}

function DeployBody({ details }: { details: Details }): ReactNode {
	const projectId = str(details.projectId);
	const status = statusText(details.status);
	const url = safeExternalUrl(details.url);
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{projectId ?? "Deployment"}</strong>
				{status && <Badge tone={statusTone(status)}>{status}</Badge>}
			</div>
			{url ? (
				<a className="tv-od-link" href={url} target="_blank" rel="noopener noreferrer">
					{url} <span aria-hidden="true">↗</span>
				</a>
			) : typeof details.url === "string" && details.url.trim() ? (
				<Note tone="warn">The deployment URL is not a safe absolute HTTP(S) link.</Note>
			) : null}
		</>
	);
}

function endpointLabel(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return null;
	}
}

function StatusBody({ details }: { details: Details }): ReactNode {
	const status = isRecord(details.status) ? details.status : {};
	const reachable = status.reachable === true ? "reachable" : status.reachable === false ? "unreachable" : null;
	const version = str(status.version) ?? (isRecord(status.version) ? str(status.version.version) : null);
	const daemonUrl = endpointLabel(status.daemonUrl);
	const auth = isRecord(status.auth) ? status.auth : null;
	const authParts: string[] = [];
	if (typeof status.auth === "boolean") authParts.push(`configured=${status.auth ? "yes" : "no"}`);
	if (auth) {
		for (const key of ["required", "configured", "enabled"] as const) {
			if (typeof auth[key] === "boolean") authParts.push(`${key}=${auth[key] ? "yes" : "no"}`);
		}
		const method = str(auth.method);
		if (method) authParts.push(method);
	}
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>Open Design daemon</strong>
				{reachable && <Badge tone={statusTone(reachable)}>{reachable}</Badge>}
			</div>
			<KvGrid>
				{version && <Kv k="version">{version}</Kv>}
				{daemonUrl && <Kv k="endpoint">{daemonUrl}</Kv>}
				{authParts.length > 0 && <Kv k="auth">{authParts.join(" · ")}</Kv>}
			</KvGrid>
		</>
	);
}

function ErrorBody({ details }: { details: Details }): ReactNode {
	const code = str(details.code) ?? "DAEMON_ERROR";
	const message = str(details.message) ?? "Open Design request failed.";
	return (
		<>
			<Badge tone="err">{code}</Badge>
			<Note tone="err">{message}</Note>
		</>
	);
}

function Body({ result, running }: ToolRenderProps): ReactNode {
	const details = detailsOf(result);
	if (!details) {
		return running && !result ? <Note>Open Design is running…</Note> : <ResultText result={result} maxLines={12} />;
	}
	switch (details.kind) {
		case "status":
			return <StatusBody details={details} />;
		case "project":
			return <ProjectBody details={details} />;
		case "projectList":
			return <ProjectListBody details={details} />;
		case "run":
			return <RunBody details={details} />;
		case "mediaTask":
			return <MediaTaskBody details={details} isError={result?.isError === true} />;
		case "artifact":
			return <ArtifactBody details={details} />;
		case "export":
			return <ExportBody details={details} />;
		case "designSystem":
			return <DesignSystemBody details={details} />;
		case "designSystemList":
			return <DesignSystemListBody details={details} />;
		case "skillList":
			return <SkillListBody details={details} />;
		case "pluginList":
			return <PluginListBody details={details} />;
		case "deploy":
			return <DeployBody details={details} />;
		case "error":
			return <ErrorBody details={details} />;
	}
}

export const openDesignRenderer: ToolRenderer = { Summary, Body };
