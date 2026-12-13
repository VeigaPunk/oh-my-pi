/**
 * `open_design` — read-only, offline-capable cards for the local Open Design daemon.
 *
 * Guests receive these details inside sealed tool results. This renderer never calls
 * the omp proxy or daemon: relative preview paths are host-only, while inline
 * thumbnails and srcDoc previews also work in static HTML session exports.
 */
import { OUTCOME_UNKNOWN_HINT, type OpenDesignToolDetails } from "@oh-my-pi/open-design/contract";
import type { ReactNode } from "react";
import { useId, useMemo, useState } from "react";
import { Badge, Kv, KvGrid, Note, ResultText, Row, type Tone } from "../parts";
import type { ToolRenderer, ToolRenderProps, ToolResultLike } from "../types";
import { detailsRecord, isRecord, normalizeWs, num, str, stripAnsi, truncate } from "../util";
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
	return value !== null && Object.hasOwn(KIND_LABELS, value);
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
	if (
		["succeeded", "success", "ready", "live", "published", "reachable", "deployed", "completed", "done"].includes(
			status,
		)
	) {
		return "ok";
	}
	if (["failed", "failure", "error", "unreachable"].includes(status)) return "err";
	if (["running", "queued", "pending", "in_progress", "deploying", "building"].includes(status)) return "accent";
	if (["canceled", "cancelled", "interrupted", "paused", "awaiting_input", "incomplete"].includes(status))
		return "warn";
	return undefined;
}

function displayStatus(value: string): string {
	return value.replaceAll("_", " ");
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
			return firstText(project, ["name", "id"]);
		}
		case "projectList":
			return `${countLabel(records(details.projects).length, "project")} shown`;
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
			return [str(details.format), str(details.fileName)].filter(Boolean).join(" · ") || null;
		case "designSystem": {
			const designSystem = isRecord(details.designSystem) ? details.designSystem : {};
			return firstText(designSystem, ["title", "id"]);
		}
		case "designSystemList":
			return `${countLabel(records(details.designSystems).length, "design system")} shown`;
		case "skillList":
			return `${countLabel(records(details.skills).length, "skill")} shown`;
		case "pluginList":
			return `${countLabel(records(details.plugins).length, "plugin")} shown`;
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
	const src = useMemo(() => safeImageDataUrl(details.thumbnailDataUrl), [details.thumbnailDataUrl]);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	if (!src || failedSrc === src) return null;
	return (
		<img
			className="tv-od-thumbnail"
			src={src}
			alt={`${name} thumbnail`}
			loading="lazy"
			width={480}
			height={270}
			onError={() => setFailedSrc(src)}
		/>
	);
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
	if (typeof value !== "string" || !value.trim()) return null;
	const text = value.trim();
	let absolute = text.startsWith("//");
	try {
		new URL(text);
		absolute = true;
	} catch {
		// Relative daemon proxy paths are deliberately host-only.
	}
	return absolute ? (
		<Note tone="warn">The preview URL is not a safe absolute HTTP(S) link.</Note>
	) : (
		<span className="tv-od-host-only">Preview is available from the host; guests never call the daemon proxy.</span>
	);
}

export function FileTable({
	files,
	total,
	initialExpanded = false,
}: {
	files: Record<string, unknown>[];
	total: number | null;
	initialExpanded?: boolean;
}): ReactNode {
	const [expanded, setExpanded] = useState(initialExpanded);
	const tableId = useId();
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
			<div className="tv-od-table-wrap">
				<table id={tableId} className="tv-od-data-table tv-od-file-table" aria-label="Project files">
					<thead>
						<tr>
							<th scope="col">Name</th>
							<th scope="col">Type / size</th>
						</tr>
					</thead>
					<tbody>
						{shown.map((file, index) => {
							const name = str(file.name) ?? `file ${index + 1}`;
							const kind = str(file.kind);
							const size = formatByteSize(file.bytes);
							return (
								<tr className="tv-od-file-row" key={`${name}-${index}`}>
									<td className="tv-od-file-name" title={name}>
										{name}
									</td>
									<td className="tv-od-file-meta">{[kind, size].filter(Boolean).join(" · ")}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
			{files.length > 8 && (
				<button
					type="button"
					className="tv-expand"
					aria-expanded={expanded}
					aria-controls={tableId}
					onClick={() => setExpanded(value => !value)}
				>
					{expanded ? "show fewer files" : expandLabel}
				</button>
			)}
		</div>
	);
}

function ProjectBody({ details }: { details: Details }): ReactNode {
	const project = isRecord(details.project) ? details.project : {};
	const name = firstText(project, ["name", "id"]) ?? "Untitled project";
	const id = str(project.id);
	const designSystemId = str(project.designSystemId);
	const status = statusText(project.status);
	const files = records(details.files);
	// The producer caps the embedded list at 50 and reports the real total in `fileCount`.
	const embeddedFileCount = Array.isArray(details.files) ? files.length : null;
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
				{status && <Badge tone={statusTone(status)}>{displayStatus(status)}</Badge>}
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

function runProgress(details: Details): number | null {
	const value = num(details.progress);
	if (value === null || value < 0) return null;
	return Math.max(0, Math.min(100, value <= 1 ? value * 100 : value));
}

interface EventView {
	label: string;
	message: string | null;
}

function runEvents(details: Details): EventView[] {
	if (!Array.isArray(details.events)) return [];
	return details.events
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.slice(-6)
		.map(item => ({ label: "event", message: truncate(normalizeWs(stripAnsi(item)), 300) }));
}

function RunBody({ details }: { details: Details }): ReactNode {
	const run = isRecord(details.run) ? details.run : {};
	const id = str(run.id) ?? "Run";
	const status = statusText(run.status);
	const progress = runProgress(details);
	const events = runEvents(details);
	const artifactCount = num(run.artifactCount);
	const projectId = str(run.projectId);
	const error = firstText(run, ["error", "errorCode"]);
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{id}</strong>
				{status && <Badge tone={statusTone(status)}>{displayStatus(status)}</Badge>}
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
			{error && <Note tone="err">{truncate(normalizeWs(stripAnsi(error)), 300)}</Note>}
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
	// wait_media_task snapshots do not carry a project id; details.projectId on a receipt does.
	const projectId = snapshot ? null : str(details.projectId);
	const surface = file && str(file.surface);
	const model = file && str(file.model);
	const providerId = file ? str(file.providerId) : null;
	const progress = mediaProgressLines(task.progress);
	const shownProgress = progress.slice(-MEDIA_PROGRESS_LINE_LIMIT);
	const stubLabels = mediaStubLabels(file);
	const fileName = file ? str(file.name) : null;
	const fileSize = file ? formatByteSize(file.size) : null;
	const fileWarnings = file ? stringList(file.warnings, 8) : [];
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
					{fileWarnings.length > 0 && ` ${fileWarnings.join(" ")}`}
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
						<div className="tv-od-hint">No next-step guidance was recorded.</div>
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
						<div className="tv-od-hint">
							Showing the last {shownProgress.length} of {progress.length} progress lines.
						</div>
					)}
				</div>
			)}
		</>
	);
}

export function ArtifactBody({
	details,
	initialPreviewOpen = false,
}: {
	details: Details;
	initialPreviewOpen?: boolean;
}): ReactNode {
	const [previewOpen, setPreviewOpen] = useState(initialPreviewOpen);
	const previewId = useId();
	const name = firstText(details, ["name", "id"]) ?? "Artifact";
	const id = str(details.id);
	const source = details.content;
	const preview = useMemo(() => sandboxedPreviewDocument(source), [source]);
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
					<button
						type="button"
						className="tv-od-preview-toggle"
						aria-expanded={previewOpen}
						aria-controls={previewId}
						onClick={() => setPreviewOpen(value => !value)}
					>
						{previewOpen ? "Hide inline preview" : "Show inline preview"}
					</button>
					<span className="tv-od-host-only">
						Scripts run in an opaque origin; subresource requests are blocked.
					</span>
					{previewOpen && (
						<iframe
							id={previewId}
							className="tv-od-frame"
							title={`${name} inline preview`}
							srcDoc={preview}
							sandbox="allow-scripts"
							referrerPolicy="no-referrer"
							loading="lazy"
						/>
					)}
				</div>
			) : (
				<div className="tv-od-hint">No inline preview was captured. Open this artifact from the host.</div>
			)}
		</>
	);
}

function ExportBody({ details }: { details: Details }): ReactNode {
	const format = str(details.format) ?? "unknown";
	const fileName = str(details.fileName) ?? "export";
	const bytes = formatByteSize(details.bytes);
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
	if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) return color;
	if (
		/^(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[-0-9.%\s,/a-z]*\)$/i.test(color) &&
		!/url|var|expression/i.test(color)
	) {
		return color;
	}
	return /^[a-z]{3,20}$/i.test(color) ? color : null;
}

function Swatches({ value }: { value: unknown }): ReactNode {
	const colors = stringList(value, 12);
	if (colors.length === 0) return null;
	return (
		<span className="tv-od-swatches" role="list" aria-label="Design system palette">
			{colors.map(raw => {
				const color = safeSwatch(raw);
				return (
					<span className="tv-od-swatch-item" role="listitem" key={raw} title={raw}>
						<span
							className="tv-od-swatch"
							role="img"
							aria-label={`Palette color ${raw}`}
							style={color ? { backgroundColor: color } : undefined}
						/>
						<span className="tv-od-swatch-value">{raw}</span>
					</span>
				);
			})}
		</span>
	);
}

function DesignSystemBody({ details }: { details: Details }): ReactNode {
	const designSystem = isRecord(details.designSystem) ? details.designSystem : {};
	const name = firstText(designSystem, ["title", "id"]) ?? "Design system";
	const summary = str(designSystem.summary);
	const category = str(designSystem.category);
	const surface = str(designSystem.surface);
	const source = str(designSystem.source);
	const status = statusText(designSystem.status);
	const fonts = stringList(details.fonts, 8);
	const colors = stringList(designSystem.swatches, 12);
	return (
		<>
			<DetailSummary details={details} />
			<div className="tv-od-project-heading">
				<strong>{name}</strong>
				{status && <Badge tone={statusTone(status)}>{displayStatus(status)}</Badge>}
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
			{colors.length > 0 && (
				<div className="tv-od-palette-row">
					<span className="tv-od-section-title">Palette</span>
					<Swatches value={colors} />
				</div>
			)}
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
	initialExpanded?: boolean;
	rowKey(item: T, index: number): string;
	row(item: T, index: number): ReactNode[];
}

export function CompactTable<T>({
	label,
	columns,
	items,
	initialExpanded = false,
	rowKey,
	row,
}: CompactTableProps<T>): ReactNode {
	const [expanded, setExpanded] = useState(initialExpanded);
	const tableId = useId();
	if (items.length === 0) return <Note>No {label}s available.</Note>;
	const limit = expanded ? items.length : 8;
	const shown = items.slice(0, limit);
	return (
		<div className="tv-od-section">
			<div className="tv-od-table-wrap">
				<table id={tableId} className="tv-od-data-table">
					<caption>{countLabel(items.length, label)} shown</caption>
					<thead>
						<tr>
							{columns.map(column => (
								<th scope="col" key={column}>
									{column}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{shown.map((item, index) => (
							<tr key={rowKey(item, index)}>
								{row(item, index).map((cell, cellIndex) => (
									<td
										key={cellIndex}
										title={typeof cell === "string" || typeof cell === "number" ? String(cell) : undefined}
									>
										{cell}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{items.length > 8 && (
				<button
					type="button"
					className="tv-expand"
					aria-expanded={expanded}
					aria-controls={tableId}
					onClick={() => setExpanded(value => !value)}
				>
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
				row={project => {
					const status = statusText(project.status);
					return [
						str(project.name) ?? "Untitled",
						str(project.id) ?? "—",
						status ? displayStatus(status) : "—",
						str(project.designSystemId) ?? "—",
					];
				}}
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
					firstText(designSystem, ["title", "id"]) ?? "Untitled",
					str(designSystem.category) ?? "—",
					<Swatches value={designSystem.swatches} />,
					str(designSystem.source) ?? "—",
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
					const description = str(skill.description);
					return [
						firstText(skill, ["name", "id"]) ?? "Unnamed skill",
						str(skill.category) ?? "—",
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
					const description = manifest ? str(manifest.description) : null;
					return [
						firstText(plugin, ["title", "id"]) ?? "Unnamed plugin",
						str(plugin.version) ?? "—",
						str(plugin.trust) ?? str(plugin.sourceKind) ?? "—",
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
				{status && <Badge tone={statusTone(status)}>{displayStatus(status)}</Badge>}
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
	const version = str(status.version);
	const daemonUrl = endpointLabel(status.daemonUrl);
	const auth = typeof status.auth === "boolean" ? (status.auth ? "token" : "none") : null;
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
				{auth && <Kv k="auth">{auth}</Kv>}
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
			{details.outcomeUnknown === true && <Note tone="warn">{OUTCOME_UNKNOWN_HINT}</Note>}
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
