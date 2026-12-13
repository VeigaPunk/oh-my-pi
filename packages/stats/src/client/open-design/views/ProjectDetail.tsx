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
	X,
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
	getOdFilePreview,
	getOdMediaTasks,
	getOdProject,
	getOdProjectFiles,
	odDeploy,
	odDeployPreflight,
	odExportSuggestedName,
	odFilePreviewUrl,
	openOdSaveTarget,
} from "../api";
import { useOdGeneration, useOdPreviewScopeEpoch } from "../invalidate";
import {
	DEPLOY_PROVIDERS,
	exportFormatAvailability,
	isDocumentPreviewFile,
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
const DEPLOY_TARGETS_PREVIEW_ONLY: readonly SegmentedOption<DeployTarget>[] = [DEPLOY_TARGETS[0]];
const PREVIEW_FILE_OPTION_LIMIT = 50;

/** Epoch seconds or milliseconds rendered as a relative time; `—` when absent. */
export function relativeTime(value: number | null | undefined): string {
	const ms = toMillis(value);
	return ms === null ? "—" : formatRelativeTime(ms);
}

export function projectStatus(project: OdProject): { text: string; tone: Tone } | null {
	const status = project.status;
	if (!status) return null;
	return { text: status.value, tone: statusTone(status.value) };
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
	const [preflight, setPreflight] = useState<{
		value: unknown;
		fileName: string;
		providerId: OdDeployProviderId;
		target: DeployTarget;
	} | null>(null);
	const preflightRequest = useRef(0);
	const provider = DEPLOY_PROVIDERS.find(entry => entry.id === providerId) ?? DEPLOY_PROVIDERS[0];
	// The daemon rejects an explicit production target for Vercel, so only the
	// chosen provider's targets are offered and anything else falls back.
	const deployTargets = provider.production ? DEPLOY_TARGETS : DEPLOY_TARGETS_PREVIEW_ONLY;
	const effectiveTarget: DeployTarget = deployTargets.some(option => option.value === target) ? target : "preview";

	const duplicate = useAction();
	const critique = useAction();
	const remove = useAction();
	const exportAction = useAction();
	const preflightAction = useAction();
	const deployAction = useAction();
	// One download at a time; Cancel and unmount abort it, which also cancels the proxy stream.
	const exportAbortRef = useRef<AbortController | null>(null);
	useEffect(() => () => exportAbortRef.current?.abort(), []);

	const previewableFiles = useMemo(() => (files.data ?? []).filter(isPreviewableFile), [files.data]);
	// Default to the project's entry file until the reader picks another one.
	const selectedFile = useMemo(() => {
		if (previewableFiles.length === 0) return null;
		return previewableFiles.find(file => file.name === selectedName) ?? pickEntryFile(previewableFiles);
	}, [previewableFiles, selectedName]);
	const htmlEntry =
		selectedFile && /\.html?$/i.test(selectedFile.name) ? (selectedFile.path ?? selectedFile.name) : null;
	const documentEntry = selectedFile && isDocumentPreviewFile(selectedFile) ? selectedFile : null;
	const documentPreview = useQuery(
		["od", "document-preview", generation, projectId, documentEntry?.name ?? null],
		({ signal }) => getOdFilePreview(projectId, documentEntry?.name ?? "", signal),
		{ enabled: active && documentEntry !== null },
	);
	const previewOptions = useMemo(() => {
		const first = previewableFiles.slice(0, PREVIEW_FILE_OPTION_LIMIT);
		if (selectedFile && !first.some(file => file.name === selectedFile.name)) first.push(selectedFile);
		return first;
	}, [previewableFiles, selectedFile]);
	// A stale write token proves another stats-server process answered; scopes it
	// did not mint are dead, so the epoch is part of a held scope's identity.
	const previewEpoch = useOdPreviewScopeEpoch();
	// Hold the minted scope and keep its iframe URL: periodic checks and live
	// data refetches must not re-mint (and reload) a scope that is still valid.
	const [preview, setPreview] = useState<{
		projectId: string;
		entry: string;
		epoch: number;
		scope: OpenDesignPreviewScope;
	} | null>(null);
	const previewRef = useRef(preview);
	previewRef.current = preview;
	const [pendingPreview, setPendingPreview] = useState<{
		projectId: string;
		entry: string;
		epoch: number;
		scope: OpenDesignPreviewScope;
	} | null>(null);
	const pendingPreviewRef = useRef(pendingPreview);
	pendingPreviewRef.current = pendingPreview;
	const [previewError, setPreviewError] = useState<{ projectId: string; entry: string; error: Error } | null>(null);
	const [previewRetry, setPreviewRetry] = useState(0);

	useEffect(() => {
		if (!active || htmlEntry === null) return;
		let cancelled = false;
		let minting = false;
		const controller = new AbortController();
		const mint = () => {
			if (cancelled || minting) return;
			const held = previewRef.current;
			const staged = pendingPreviewRef.current;
			// A scope minted by the previous server process cannot be shown at all.
			if (staged && staged.epoch !== previewEpoch) setPendingPreview(null);
			if (staged && staged.epoch === previewEpoch && staged.projectId === projectId && staged.entry === htmlEntry) {
				if (
					!held ||
					held.epoch !== previewEpoch ||
					held.projectId !== projectId ||
					held.entry !== htmlEntry ||
					held.scope.expiresAt <= Date.now()
				) {
					setPreview(staged);
					setPendingPreview(null);
					return;
				}
			}
			if (
				held &&
				held.epoch === previewEpoch &&
				held.projectId === projectId &&
				held.entry === htmlEntry &&
				!shouldRefreshPreviewScope(held.scope)
			)
				return;
			minting = true;
			createOdPreviewScope(projectId, htmlEntry, controller.signal)
				.then(scope => {
					if (cancelled) return;
					const latest = previewRef.current;
					if (
						latest &&
						latest.epoch === previewEpoch &&
						latest.projectId === projectId &&
						latest.entry === htmlEntry &&
						latest.scope.expiresAt > Date.now()
					) {
						setPendingPreview({ projectId, entry: htmlEntry, epoch: previewEpoch, scope });
					} else {
						setPreview({ projectId, entry: htmlEntry, epoch: previewEpoch, scope });
					}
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
			controller.abort();
			window.clearInterval(timer);
		};
	}, [active, projectId, htmlEntry, previewRetry, previewEpoch]);

	const previewUrl =
		preview &&
		preview.epoch === previewEpoch &&
		preview.projectId === projectId &&
		preview.entry === htmlEntry &&
		preview.scope.expiresAt > Date.now()
			? preview.scope.url
			: null;
	const projectName = project.data?.name ?? projectId;
	const status = project.data ? projectStatus(project.data) : null;

	const pickFile = (name: string) => {
		preflightRequest.current += 1;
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
		void critique.run(async ({ isMounted }) => {
			const result = await critiqueOdProject(projectId, { fileName: selectedFile.name });
			const runId = result.runId;
			if (!runId) throw new Error("The critique did not return a run id.");
			if (isMounted()) onNavigate({ tab: "runs", id: runId });
			return "Critique started";
		});
	};

	const runExport = (format: OdExportFormat) => {
		if (exportAction.pending) return;
		const fileName = selectedFile?.name;
		// The save picker needs the click's user activation, so it is requested
		// before the first await; without the API the download buffers instead.
		const target = openOdSaveTarget(odExportSuggestedName(projectId, format, fileName));
		exportAbortRef.current?.abort();
		const controller = new AbortController();
		exportAbortRef.current = controller;
		void exportAction.run(
			async () => {
				try {
					const name = await downloadOdExport(projectId, format, fileName, {
						signal: controller.signal,
						target,
					});
					return `Downloaded ${name}`;
				} catch (error) {
					// A cancelled picker and Cancel both end the download without an error line.
					if (controller.signal.aborted || (error as { name?: unknown } | null)?.name === "AbortError")
						return "Export cancelled";
					throw error;
				} finally {
					if (exportAbortRef.current === controller) exportAbortRef.current = null;
				}
			},
			{ invalidate: false },
		);
	};

	const runPreflight = () => {
		if (!selectedFile) return;
		const fileName = selectedFile.name;
		const targetAtStart = effectiveTarget;
		const request = ++preflightRequest.current;
		setPreflight(null);
		void preflightAction.run(
			async () => {
				const result = await odDeployPreflight(projectId, fileName, providerId);
				if (result.entry !== fileName) throw new Error(`The preflight covers ${result.entry}, not ${fileName}.`);
				if (request !== preflightRequest.current) return;
				setPreflight({ value: result, fileName, providerId, target: targetAtStart });
				return "Preflight passed";
			},
			{ invalidate: false },
		);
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
		void remove.run(async ({ isMounted }) => {
			await deleteOdProject(projectId);
			if (isMounted()) onBack();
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
							{previewOptions.map(file => (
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
					skeleton={<Skeleton height={560} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No files yet" hint="Generate files with a run, then preview them here." />}
				>
					{() =>
						selectedFile === null ? (
							<EmptyState
								title="No previewable files"
								hint="HTML, images, PDFs, documents and video files can be previewed."
							/>
						) : documentEntry !== null ? (
							documentPreview.stale ? (
								<Skeleton height={560} />
							) : (
								<QueryView query={documentPreview} skeleton={<Skeleton height={560} />}>
									{result =>
										result.kind === "document" ? (
											<DocumentPreviewView title={result.preview.title} sections={result.preview.sections} />
										) : (
											<SandboxFrame
												src={result.url}
												title={`Preview of ${selectedFile.name}`}
												height={560}
											/>
										)
									}
								</QueryView>
							)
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
							rowClickable={isPreviewableFile}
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
				description={
					selectedFile
						? `Downloads use ${selectedFile.name}; ZIP includes the whole project.`
						: "ZIP exports the whole project; other formats need a selected file."
				}
			>
				<div className="stack" style={{ gap: 12 }}>
					<div className="od-actions" aria-describedby="od-export-help">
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
						{exportAction.pending && (
							<button
								type="button"
								className="btn"
								data-size="sm"
								data-variant="ghost"
								onClick={() => exportAbortRef.current?.abort()}
							>
								<X size={13} /> Cancel download
							</button>
						)}
						<ActionStatus action={exportAction} />
					</div>
					<span id="od-export-help" className="micro muted">
						{selectedFile
							? OD_EXPORT_FORMATS.map(
									format =>
										`${EXPORT_LABELS[format]}: ${exportFormatAvailability(format, selectedFile).reason}`,
								).join(" · ")
							: "Choose a previewable file for HTML, PDF, PPTX, MP4 or image export."}
					</span>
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
								preflightRequest.current += 1;
								preflightAction.reset();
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
								preflightRequest.current += 1;
								preflightAction.reset();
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
					{preflight !== null &&
						preflight.fileName === selectedFile?.name &&
						preflight.providerId === providerId &&
						preflight.target === effectiveTarget && <JsonBlock data={preflight.value} title="Preflight result" />}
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

function DocumentPreviewView({
	title,
	sections,
}: {
	title: string;
	sections: readonly { title: string; lines: string[] }[];
}) {
	return (
		<div className="od-document-preview" tabIndex={0} role="region" aria-label={`Document preview: ${title}`}>
			<h3>{title}</h3>
			{sections.map((section, index) => (
				<section key={`${index}:${section.title}`}>
					<h4>{section.title}</h4>
					{section.lines.map((line, lineIndex) => (
						<p key={`${lineIndex}:${line}`}>{line}</p>
					))}
				</section>
			))}
		</div>
	);
}
