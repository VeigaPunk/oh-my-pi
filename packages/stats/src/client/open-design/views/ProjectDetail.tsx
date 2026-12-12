import {
	ArrowLeft,
	Copy,
	Download,
	ExternalLink,
	FileJson,
	Play,
	Rocket,
	ShieldCheck,
	Sparkles,
	Trash2,
} from "lucide-react";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, formatInteger, formatRelativeTime } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	JsonBlock,
	KeyValues,
	Modal,
	QueryView,
	Segmented,
	type SegmentedOption,
	ErrorState,
	Skeleton,
	Table,
	TableSkeleton,
	type Tone,
} from "../../ui";
import {
	createOdPreviewScope,
	critiqueOdProject,
	deleteOdProject,
	downloadOdExport,
	duplicateOdProject,
	getOdConversations,
	getOdDeployments,
	getOdExportManifest,
	getOdMediaTasks,
	getOdProject,
	getOdProjectFiles,
	odDeploy,
	odDeployPreflight,
	odFilePreviewUrl,
} from "../api";
import { useOdGeneration } from "../invalidate";
import {
	DEPLOY_PROVIDERS,
	exportFormatAvailability,
	isPreviewableFile,
	mediaTaskRows,
	type OdLocation,
	pickEntryFile,
	runStatusTone,
	shouldRefreshPreviewScope,
	statusTone,
	toMillis,
} from "../model";
import { ActionStatus, SandboxFrame, useAction } from "../shared";
import {
	OD_EXPORT_FORMATS,
	type OdConversation,
	type OdDeployProviderId,
	type OdDeployment,
	type OdExportFormat,
	type OdProject,
	type OdProjectFile,
	type OpenDesignPreviewScope,
} from "../types";
import { OD_MEDIA_TASK_COLUMNS } from "./media-tasks";
import "./projects.css";

/** How often the page checks whether the held preview scope is near expiry. */
const PREVIEW_SCOPE_CHECK_MS = 60_000;

export interface ProjectDetailProps {
	projectId: string;
	active: boolean;
	/** Leave the detail view and return to the project list. */
	onBack: () => void;
	onNavigate: (location: OdLocation) => void;
}

type DeployTarget = "preview" | "production";

const EXPORT_LABELS: Record<OdExportFormat, string> = {
	html: "HTML",
	pdf: "PDF",
	pptx: "PPTX",
	mp4: "MP4",
	zip: "ZIP",
	image: "Image",
};

const DEPLOY_TARGETS: readonly SegmentedOption<DeployTarget>[] = [
	{ value: "preview", label: "Preview" },
	{ value: "production", label: "Production" },
];

/** Epoch seconds or milliseconds rendered as a relative time; `—` when absent. */
export function relativeTime(value: number | null | undefined): string {
	const ms = toMillis(value);
	return ms === null ? "—" : formatRelativeTime(ms);
}

/** `status` is either a word or `{ value, label }`; both narrow to display text. */
export function projectStatus(project: OdProject): { text: string; tone: Tone } | null {
	const status = project.status;
	if (typeof status === "string") return status ? { text: status, tone: statusTone(status) } : null;
	if (!status) return null;
	const text = status.label ?? status.value;
	if (!text) return null;
	return { text, tone: statusTone(status.value ?? text) };
}

function runIdOf(value: unknown): string | null {
	if (typeof value !== "object" || value === null || !("runId" in value)) return null;
	return typeof value.runId === "string" && value.runId.length > 0 ? value.runId : null;
}

function ExternalUrl({ url }: { url: string }) {
	if (!url) return <span className="dim">—</span>;
	if (!/^https?:\/\//i.test(url)) return <span className="micro dim truncate">{url}</span>;
	return (
		<a className="od-external-link" href={url} target="_blank" rel="noreferrer">
			<ExternalLink size={12} />
			<span className="truncate">{url}</span>
		</a>
	);
}

const FILE_COLUMNS: readonly Column<OdProjectFile>[] = [
	{
		key: "name",
		header: "Name",
		render: file => <span className="mono truncate">{file.name}</span>,
	},
	{
		key: "kind",
		header: "Kind",
		render: file => <span className="micro">{file.artifactKind ?? file.kind}</span>,
	},
	{
		key: "mime",
		header: "MIME",
		render: file => <span className="micro dim">{file.mime}</span>,
	},
	{
		key: "size",
		header: "Size",
		align: "right",
		sort: file => file.size,
		render: file => formatBytes(file.size),
	},
	{
		key: "modified",
		header: "Modified",
		sort: file => toMillis(file.mtime) ?? 0,
		render: file => relativeTime(file.mtime),
	},
];

const DEPLOYMENT_COLUMNS: readonly Column<OdDeployment>[] = [
	{
		key: "file",
		header: "File",
		render: deployment => <span className="mono truncate">{deployment.fileName}</span>,
	},
	{
		key: "provider",
		header: "Provider",
		render: deployment => <span className="micro">{deployment.providerId}</span>,
	},
	{
		key: "target",
		header: "Target",
		render: deployment => <span className="micro">{deployment.target}</span>,
	},
	{
		key: "status",
		header: "Status",
		render: deployment => <Badge tone={statusTone(deployment.status)}>{deployment.status || "unknown"}</Badge>,
	},
	{
		key: "url",
		header: "URL",
		render: deployment => <ExternalUrl url={deployment.url} />,
	},
	{
		key: "updated",
		header: "Updated",
		sort: deployment => toMillis(deployment.updatedAt) ?? 0,
		render: deployment => relativeTime(deployment.updatedAt),
	},
];

const CONVERSATION_COLUMNS: readonly Column<OdConversation>[] = [
	{
		key: "title",
		header: "Title",
		render: conversation => <span className="truncate">{conversation.title ?? "Untitled"}</span>,
	},
	{
		key: "messages",
		header: "Messages",
		align: "right",
		render: conversation => formatInteger(conversation.messageCount ?? 0),
	},
	{
		key: "latest-run",
		header: "Latest run",
		render: conversation =>
			conversation.latestRun ? (
				<Badge tone={runStatusTone(conversation.latestRun.status)}>{conversation.latestRun.status}</Badge>
			) : (
				<span className="dim">—</span>
			),
	},
	{
		key: "updated",
		header: "Updated",
		sort: conversation => toMillis(conversation.updatedAt) ?? 0,
		render: conversation => relativeTime(conversation.updatedAt),
	},
];

/**
 * Project workspace: metadata, file preview, exports, deployments and the
 * conversations and media tasks that belong to one Open Design project.
 */
export function ProjectDetail({ projectId, active, onBack, onNavigate }: ProjectDetailProps) {
	const generation = useOdGeneration();

	const project = useQuery(["od", "project", generation, projectId], ({ signal }) => getOdProject(projectId, signal), {
		enabled: active,
	});
	const files = useQuery(
		["od", "project-files", generation, projectId],
		({ signal }) => getOdProjectFiles(projectId, signal),
		{ enabled: active },
	);
	const conversations = useQuery(
		["od", "project-conversations", generation, projectId],
		({ signal }) => getOdConversations(projectId, signal),
		{ enabled: active },
	);
	const deployments = useQuery(
		["od", "project-deployments", generation, projectId],
		({ signal }) => getOdDeployments(projectId, signal),
		{ enabled: active },
	);
	const mediaTasks = useQuery(
		["od", "project-media-tasks", generation, projectId],
		({ signal }) => getOdMediaTasks(projectId, signal),
		{ enabled: active },
	);
	const [showManifest, setShowManifest] = useState(false);
	const manifest = useQuery(
		["od", "export-manifest", generation, projectId],
		({ signal }) => getOdExportManifest(projectId, signal),
		{ enabled: active && showManifest },
	);

	const [selectedName, setSelectedName] = useState<string | null>(null);
	const [duplicated, setDuplicated] = useState<OdProject | null>(null);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [deployOpen, setDeployOpen] = useState(false);
	const [providerId, setProviderId] = useState<OdDeployProviderId>("vercel-self");
	const [target, setTarget] = useState<DeployTarget>("preview");
	const [preflight, setPreflight] = useState<{ value: unknown; fileName: string } | null>(null);
	const provider = DEPLOY_PROVIDERS.find(entry => entry.id === providerId) ?? DEPLOY_PROVIDERS[0];
	// The daemon rejects an explicit production target for Vercel, so only the
	// chosen provider's targets are offered and anything else falls back.
	const deployTargets = provider.production
		? DEPLOY_TARGETS
		: DEPLOY_TARGETS.filter(option => option.value !== "production");
	const effectiveTarget: DeployTarget = deployTargets.some(option => option.value === target) ? target : "preview";

	const duplicate = useAction();
	const critique = useAction();
	const remove = useAction();
	const exportAction = useAction();
	const preflightAction = useAction();
	const deployAction = useAction();

	const previewableFiles = useMemo(() => (files.data ?? []).filter(isPreviewableFile), [files.data]);
	// Default to the project's entry file until the reader picks another one.
	const selectedFile = useMemo(() => {
		if (previewableFiles.length === 0) return null;
		return previewableFiles.find(file => file.name === selectedName) ?? pickEntryFile(previewableFiles);
	}, [previewableFiles, selectedName]);
	const htmlEntry =
		selectedFile && /\.html?$/i.test(selectedFile.name) ? (selectedFile.path ?? selectedFile.name) : null;
	// Hold the minted scope and keep its iframe URL: periodic checks and live
	// data refetches must not re-mint (and reload) a scope that is still valid.
	const [preview, setPreview] = useState<{
		projectId: string;
		entry: string;
		scope: OpenDesignPreviewScope;
	} | null>(null);
	const previewRef = useRef(preview);
	previewRef.current = preview;
	const [previewError, setPreviewError] = useState<{ projectId: string; entry: string; error: Error } | null>(null);
	const [previewRetry, setPreviewRetry] = useState(0);

	useEffect(() => {
		if (!active || htmlEntry === null) return;
		let cancelled = false;
		let minting = false;
		const mint = () => {
			if (cancelled || minting) return;
			const held = previewRef.current;
			if (held && held.projectId === projectId && held.entry === htmlEntry && !shouldRefreshPreviewScope(held.scope))
				return;
			minting = true;
			createOdPreviewScope(projectId, htmlEntry)
				.then(scope => {
					if (cancelled) return;
					setPreview({ projectId, entry: htmlEntry, scope });
					setPreviewError(null);
				})
				.catch((error: unknown) => {
					// A failed mint belongs to the file it was for, not to whatever is selected now.
					if (!cancelled) setPreviewError({ projectId, entry: htmlEntry, error: toError(error) });
				})
				.finally(() => {
					minting = false;
				});
		};
		mint();
		const timer = window.setInterval(mint, PREVIEW_SCOPE_CHECK_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [active, projectId, htmlEntry, previewRetry]);

	const previewUrl =
		preview && preview.projectId === projectId && preview.entry === htmlEntry && preview.scope.expiresAt > Date.now()
			? preview.scope.url
			: null;
	const projectName = project.data?.name ?? projectId;
	const status = project.data ? projectStatus(project.data) : null;

	const pickFile = (name: string) => {
		setSelectedName(name);
		setPreflight(null);
	};

	const runDuplicate = () => {
		void duplicate.run(async () => {
			const copy = await duplicateOdProject(projectId);
			setDuplicated(copy);
			return `Duplicated as ${copy.name}`;
		});
	};

	const runCritique = () => {
		if (!selectedFile) return;
		void critique.run(async () => {
			const result = await critiqueOdProject(projectId, { fileName: selectedFile.name });
			const runId = runIdOf(result);
			if (!runId) throw new Error("The critique did not return a run id.");
			onNavigate({ tab: "runs", id: runId });
			return "Critique started";
		});
	};

	const runExport = (format: OdExportFormat) => {
		if (!selectedFile) return;
		const fileName = selectedFile.name;
		void exportAction.run(async () => {
			const name = await downloadOdExport(projectId, format, fileName);
			return `Downloaded ${name}`;
		});
	};

	const runPreflight = () => {
		if (!selectedFile) return;
		const fileName = selectedFile.name;
		setPreflight(null);
		void preflightAction.run(async () => {
			const result = await odDeployPreflight(projectId, fileName, providerId);
			// The plan echoes the entry it covers: a plan for another file is not
			// stored, and the render below hides a plan the reader has moved off.
			const record = result !== null && typeof result === "object" ? (result as Record<string, unknown>) : {};
			const planned =
				typeof record.entry === "string"
					? record.entry
					: typeof record.fileName === "string"
						? record.fileName
						: null;
			if (planned !== null && planned !== fileName) return;
			setPreflight({ value: result, fileName });
			return "Preflight passed";
		});
	};

	const confirmDeploy = () => {
		if (!selectedFile) return;
		const fileName = selectedFile.name;
		setDeployOpen(false);
		void deployAction.run(async () => {
			const deployment = await odDeploy(projectId, { fileName, target: effectiveTarget, providerId });
			return deployment.url ? `Deployed to ${deployment.url}` : "Deployment started";
		});
	};

	const confirmDelete = () => {
		setDeleteOpen(false);
		void remove.run(async () => {
			await deleteOdProject(projectId);
			onBack();
			return "Project deleted";
		});
	};

	return (
		<div className="stack" style={{ gap: 16 }}>
			<Card index={0}>
				<div className="stack" style={{ gap: 12 }}>
					<button type="button" className="btn od-back" data-variant="ghost" data-size="sm" onClick={onBack}>
						<ArrowLeft size={13} /> Back
					</button>
					<QueryView query={project} skeleton={<Skeleton height={72} />}>
						{data => (
							<div className="stack" style={{ gap: 12 }}>
								<div className="od-project-heading">
									<h2 className="od-project-title">{data.name}</h2>
									<span className="od-project-id mono">{data.id}</span>
									{status && <Badge tone={status.tone}>{status.text}</Badge>}
								</div>
								<KeyValues
									items={[
										{
											key: "skill",
											label: "Skill",
											value: data.skillId ? (
												<span className="mono">{data.skillId}</span>
											) : (
												<span className="dim">—</span>
											),
										},
										{
											key: "design-system",
											label: "Design system",
											value: data.designSystemId ? (
												<span className="mono">{data.designSystemId}</span>
											) : (
												<span className="dim">—</span>
											),
										},
										{ key: "created", label: "Created", value: relativeTime(data.createdAt) },
										{ key: "updated", label: "Updated", value: relativeTime(data.updatedAt) },
										...(data.pendingPrompt
											? [
													{
														key: "pending-prompt",
														label: "Pending prompt",
														value: <span className="od-project-prompt">{data.pendingPrompt}</span>,
													},
												]
											: []),
									]}
								/>
							</div>
						)}
					</QueryView>
				</div>
			</Card>

			<Card index={1} title="Actions" description="Duplicate, critique, run or delete this project.">
				<div className="od-actions">
					<button type="button" className="btn" data-size="sm" onClick={runDuplicate} disabled={duplicate.pending}>
						<Copy size={13} /> Duplicate
					</button>
					{duplicated && (
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							onClick={() => onNavigate({ tab: "projects", id: duplicated.id })}
						>
							Open {duplicated.name}
						</button>
					)}
					<ActionStatus action={duplicate} />
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={runCritique}
						disabled={!selectedFile || critique.pending}
						title={selectedFile ? `Critique ${selectedFile.name}` : "Select a previewable file first"}
					>
						<Sparkles size={13} /> Critique
					</button>
					<ActionStatus action={critique} />
					<button
						type="button"
						className="btn"
						data-size="sm"
						onClick={() => onNavigate({ tab: "runs", id: `new:${projectId}` })}
					>
						<Play size={13} /> Start run
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						onClick={() => setDeleteOpen(true)}
						disabled={remove.pending}
					>
						<Trash2 size={13} /> Delete
					</button>
					<ActionStatus action={remove} />
				</div>
			</Card>

			<Card
				index={2}
				title="Preview"
				actions={
					previewableFiles.length > 0 ? (
						<select
							className="input od-preview-picker"
							aria-label="Preview file"
							value={selectedFile?.name ?? ""}
							onChange={event => pickFile(event.target.value)}
						>
							{previewableFiles.map(file => (
								<option key={file.name} value={file.name}>
									{file.name}
								</option>
							))}
						</select>
					) : undefined
				}
			>
				<QueryView
					query={files}
					skeleton={<Skeleton height={240} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No files yet" hint="Generate files with a run, then preview them here." />}
				>
					{() =>
						selectedFile === null ? (
							<EmptyState
								title="No previewable files"
								hint="HTML, images, PDFs and video files can be previewed."
							/>
						) : htmlEntry === null ? (
							<SandboxFrame
								src={odFilePreviewUrl(projectId, selectedFile.name)}
								title={`Preview of ${selectedFile.name}`}
								height={560}
							/>
						) : previewUrl !== null ? (
							<SandboxFrame src={previewUrl} title={`Preview of ${selectedFile.name}`} height={560} />
						) : previewError && previewError.projectId === projectId && previewError.entry === htmlEntry ? (
							<ErrorState
								error={previewError.error}
								onRetry={() => {
									setPreviewError(null);
									setPreviewRetry(retry => retry + 1);
								}}
							/>
						) : (
							<Skeleton height={560} />
						)
					}
				</QueryView>
			</Card>

			<Card
				index={3}
				title="Files"
				description={
					files.data
						? files.data.length === 1
							? "1 file"
							: `${formatInteger(files.data.length)} files`
						: undefined
				}
				flush
			>
				<QueryView
					query={files}
					skeleton={<TableSkeleton rows={5} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No files yet" hint="Generate files with a run to see them here." />}
				>
					{data => (
						<Table
							columns={FILE_COLUMNS}
							rows={data}
							rowKey={file => file.name}
							selectedKey={selectedFile?.name ?? null}
							onRowClick={file => {
								if (isPreviewableFile(file)) pickFile(file.name);
							}}
							initialSort={{ key: "modified", dir: "desc" }}
							limit={120}
							dense
						/>
					)}
				</QueryView>
			</Card>

			<Card
				index={4}
				title="Export"
				description={selectedFile ? `Downloads use ${selectedFile.name}.` : "Pick a file to export."}
			>
				<div className="stack" style={{ gap: 12 }}>
					<div className="od-actions">
						{OD_EXPORT_FORMATS.map(format => {
							const availability = exportFormatAvailability(format, selectedFile);
							return (
								<button
									key={format}
									type="button"
									className="btn"
									data-size="sm"
									data-variant="ghost"
									disabled={!availability.enabled || exportAction.pending}
									onClick={() => runExport(format)}
									title={availability.reason}
								>
									<Download size={13} /> {EXPORT_LABELS[format]}
								</button>
							);
						})}
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							aria-expanded={showManifest}
							onClick={() => setShowManifest(open => !open)}
						>
							<FileJson size={13} /> {showManifest ? "Hide manifest" : "Show manifest"}
						</button>
						<ActionStatus action={exportAction} />
					</div>
					{showManifest && (
						<QueryView query={manifest} skeleton={<Skeleton height={120} />}>
							{data => <JsonBlock data={data} title="Export manifest" />}
						</QueryView>
					)}
				</div>
			</Card>

			<Card
				index={5}
				title="Deploy"
				description={selectedFile ? `Deploying ${selectedFile.name}` : "Select a previewable file above to deploy."}
				actions={
					<div className="row">
						<select
							className="input od-deploy-provider"
							aria-label="Deploy provider"
							value={providerId}
							onChange={event => {
								const next = DEPLOY_PROVIDERS.find(entry => entry.id === event.target.value);
								if (next) setProviderId(next.id);
								setPreflight(null);
							}}
						>
							{DEPLOY_PROVIDERS.map(entry => (
								<option key={entry.id} value={entry.id}>
									{entry.label}
								</option>
							))}
						</select>
						<Segmented
							size="sm"
							aria-label="Deploy target"
							options={deployTargets}
							value={effectiveTarget}
							onChange={value => {
								setTarget(value);
								setPreflight(null);
							}}
						/>
					</div>
				}
				flush
			>
				<div className="od-deploy-controls">
					<div className="od-actions">
						<button
							type="button"
							className="btn"
							data-size="sm"
							onClick={runPreflight}
							disabled={!selectedFile || preflightAction.pending}
						>
							<ShieldCheck size={13} /> Preflight
						</button>
						<button
							type="button"
							className="btn"
							data-variant="primary"
							data-size="sm"
							onClick={() => setDeployOpen(true)}
							disabled={!selectedFile || deployAction.pending}
						>
							<Rocket size={13} /> Deploy
						</button>
						<ActionStatus action={preflightAction} />
						<ActionStatus action={deployAction} />
					</div>
					{preflight !== null && preflight.fileName === selectedFile?.name && (
						<JsonBlock data={preflight.value} title="Preflight result" />
					)}
				</div>
				<div className="section-label od-deploy-history-label">History</div>
				<QueryView
					query={deployments}
					skeleton={<TableSkeleton rows={3} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No deployments yet" hint="Deploy a file to preview or production." />}
				>
					{data => (
						<Table
							columns={DEPLOYMENT_COLUMNS}
							rows={data}
							rowKey={deployment => deployment.id}
							initialSort={{ key: "updated", dir: "desc" }}
							limit={50}
							dense
						/>
					)}
				</QueryView>
			</Card>

			<Card
				index={6}
				title="Conversations"
				description={
					conversations.data
						? conversations.data.length === 1
							? "1 conversation"
							: `${formatInteger(conversations.data.length)} conversations`
						: undefined
				}
				flush
			>
				<QueryView
					query={conversations}
					skeleton={<TableSkeleton rows={4} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No conversations yet" hint="Start a run to open a conversation." />}
				>
					{data => (
						<Table
							columns={CONVERSATION_COLUMNS}
							rows={data}
							rowKey={conversation => conversation.id}
							initialSort={{ key: "updated", dir: "desc" }}
							limit={50}
							dense
						/>
					)}
				</QueryView>
			</Card>

			<Card
				index={7}
				title="Media tasks"
				description="Image, video and audio tasks for this project."
				actions={
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="ghost"
						onClick={() => onNavigate({ tab: "media", id: projectId })}
					>
						<ExternalLink size={13} /> Generate media
					</button>
				}
				flush
			>
				<QueryView
					query={mediaTasks}
					skeleton={<TableSkeleton rows={3} />}
					isEmpty={data => data.length === 0}
					empty={
						<EmptyState
							title="No media tasks"
							hint="Generate an image, video or audio file from the Media tab to see it here."
						/>
					}
				>
					{data => (
						<Table
							columns={OD_MEDIA_TASK_COLUMNS}
							rows={mediaTaskRows(data)}
							rowKey={row => row.key}
							limit={50}
							dense
						/>
					)}
				</QueryView>
			</Card>

			<Modal
				open={deployOpen}
				title="Deploy project"
				onClose={() => setDeployOpen(false)}
				primaryAction={{ label: "Deploy", onClick: confirmDeploy, disabled: deployAction.pending }}
			>
				<p>
					Deploy {selectedFile?.name ?? "the project"} to {effectiveTarget} on {provider.label}?
				</p>
			</Modal>

			<Modal
				open={deleteOpen}
				title="Delete project"
				onClose={() => setDeleteOpen(false)}
				primaryAction={{
					label: remove.pending ? "Deleting…" : "Delete project",
					onClick: confirmDelete,
					disabled: remove.pending,
				}}
			>
				<p>Delete project {projectName}? This removes it from Open Design.</p>
			</Modal>
		</div>
	);
}
