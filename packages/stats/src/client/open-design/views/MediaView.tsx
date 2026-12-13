import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { ExternalLink, Sparkles, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, formatInteger } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	LabelCell,
	QueryView,
	SearchInput,
	Skeleton,
	Table,
	TableSkeleton,
} from "../../ui";
import {
	generateOdMedia,
	getOdCloudMediaModels,
	getOdMediaModels,
	getOdMediaTasks,
	getOdProjects,
	waitOdMediaTask,
} from "../api";
import { invalidateOdQueries, useOdGeneration } from "../invalidate";
import { applyMediaSnapshot, isMediaTaskTerminal, type MediaWatchState, runMediaWatch } from "../media-watch";
import {
	buildMediaGenerationBody,
	isPlaceholderMediaFile,
	MEDIA_NEXT_STEP_HINTS,
	MEDIA_NEXT_STEP_LABELS,
	matchesQuery,
	mediaModelChoices,
	mediaTaskRows,
	parseMediaReferencePaths,
	statusTone,
} from "../model";
import { ActionStatus, Field, type OdViewProps, useAction } from "../shared";
import type { AudioKind, GenerateMediaRequest, OdCloudMediaModels, OdMediaModel, OdMediaModels } from "../types";
import { MediaBilling, OD_MEDIA_TASK_COLUMNS } from "./media-tasks";
import "./media.css";

type Surface = GenerateMediaRequest["surface"];

const SURFACES: readonly { value: Surface; label: string }[] = [
	{ value: "image", label: "Image" },
	{ value: "video", label: "Video" },
	{ value: "audio", label: "Audio" },
];

const AUDIO_KINDS: readonly { value: AudioKind; label: string }[] = [
	{ value: "music", label: "Music" },
	{ value: "speech", label: "Speech" },
	{ value: "sfx", label: "Sound effect" },
];

type OdMediaProvider = NonNullable<OdMediaModels["providers"]>[number];

const PROVIDER_COLUMNS: readonly Column<OdMediaProvider>[] = [
	{
		key: "provider",
		header: "Provider",
		render: provider => <LabelCell primary={provider.label ?? provider.id} secondary={provider.id} />,
	},
	{
		key: "integrated",
		header: "Integrated",
		render: provider =>
			provider.integrated ? <Badge tone="ok">integrated</Badge> : <Badge tone="neutral">not integrated</Badge>,
	},
	{
		key: "hint",
		header: "Hint",
		wrap: true,
		render: provider => provider.hint ?? "—",
	},
];

const MODEL_COLUMNS: readonly Column<OdMediaModel>[] = [
	{
		key: "model",
		header: "Model",
		render: model => <LabelCell primary={model.label ?? model.id} secondary={model.id} />,
	},
	{
		key: "provider",
		header: "Provider",
		render: model => <span className="mono">{model.provider ?? "—"}</span>,
	},
	{
		key: "default",
		header: "Default",
		render: model => (model.default ? <Badge tone="accent">default</Badge> : "—"),
	},
	{
		key: "hint",
		header: "Hint",
		wrap: true,
		render: model => model.hint ?? "—",
	},
];

function totalModels(catalog: OdMediaModels): number {
	const image = catalog.image?.length ?? 0;
	const video = catalog.video?.length ?? 0;
	const audio = Object.values(catalog.audio ?? {}).reduce((sum, models) => sum + models.length, 0);
	return image + video + audio;
}

/** What one media catalogue query contributes to the generation form. */
export interface MediaCatalogueInputs {
	/** The daemon's own, project-independent catalogue. */
	loading: boolean;
	error: Error | null;
	/** The project-scoped Workspace Cloud catalogue. */
	cloudLoading: boolean;
	cloudStale: boolean;
	cloudError: Error | null;
}

/**
 * How a settled or failed catalogue decides the form's state. A failed cloud fetch must not keep the form pending:
 * the static catalogue is the daemon's own list and stays submit-able, and the failed rows are not shown as stale
 * data from the previous project.
 */
export function mediaCatalogueState(inputs: MediaCatalogueInputs): {
	pending: boolean;
	failed: boolean;
	showCloud: boolean;
} {
	const cloudFailed = inputs.cloudError !== null;
	return {
		pending: inputs.loading || (inputs.cloudLoading && !cloudFailed),
		failed: inputs.error !== null || cloudFailed,
		showCloud: !inputs.cloudStale && !cloudFailed,
	};
}

export function MediaView(props: OdViewProps) {
	const generation = useOdGeneration();
	const projects = useQuery(["od", "projects", generation], ({ signal }) => getOdProjects(signal), {
		enabled: props.active,
	});
	const [defaultProjectId, setDefaultProjectId] = useState<string | null>(null);
	useEffect(() => {
		if (props.id === null && defaultProjectId === null && projects.data?.[0]) {
			setDefaultProjectId(projects.data[0].id);
		}
	}, [defaultProjectId, projects.data, props.id]);
	// Once chosen, the implicit project stays fixed even if updated-at ordering changes.
	const projectId = props.id ?? defaultProjectId ?? projects.data?.[0]?.id ?? null;
	const catalog = useQuery(["od", "media-models", generation], ({ signal }) => getOdMediaModels(signal), {
		enabled: props.active,
	});
	const cloud = useQuery(
		["od", "media-cloud-models", generation, projectId],
		({ signal }) => getOdCloudMediaModels(projectId ?? "", signal),
		{ enabled: props.active && projectId !== null },
	);
	const tasks = useQuery(
		["od", "project-media-tasks", generation, projectId],
		({ signal }) => getOdMediaTasks(projectId ?? "", signal),
		{ enabled: props.active && projectId !== null },
	);
	const taskRows = useMemo(() => mediaTaskRows(tasks.data ?? []), [tasks.data]);
	const project = projects.data?.find(entry => entry.id === projectId) ?? null;
	const currentTasks = tasks.stale ? { ...tasks, data: null } : tasks;
	// A failed cloud catalogue leaves the previous project's rows as `stale` data forever (the hook keeps the last
	// key's entry when the new fetch fails), so it must count as "no cloud rows" and must never keep the form
	// pending: the static catalogue is the daemon's own list and stays submit-able.
	const catalogState = mediaCatalogueState({
		loading: catalog.loading,
		error: catalog.error,
		cloudLoading: cloud.loading,
		cloudStale: cloud.stale,
		cloudError: cloud.error,
	});
	const currentCloud = catalogState.showCloud ? cloud : { ...cloud, data: null };

	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card
				index={0}
				title="Project"
				description="Media generation and task history are scoped to one Open Design project."
			>
				<QueryView
					query={projects}
					skeleton={<Skeleton height={34} />}
					isEmpty={data => data.length === 0}
					empty={
						<EmptyState
							title="No projects"
							hint="Create an Open Design project before generating media for it."
						/>
					}
				>
					{data => {
						const known = data.some(entry => entry.id === projectId);
						return (
							<div className="od-form-row">
								<Field
									label="Project"
									hint={
										projectId !== null && !known
											? `“${projectId}” is not in the current project list; it may have been deleted.`
											: undefined
									}
								>
									<select
										className="input"
										aria-label="Open Design project"
										value={projectId ?? ""}
										onChange={event => props.navigate({ tab: "media", id: event.target.value || null })}
									>
										{projectId !== null && !known && <option value={projectId}>{projectId}</option>}
										{data.map(entry => (
											<option key={entry.id} value={entry.id}>
												{entry.name}
											</option>
										))}
									</select>
								</Field>
								{projectId !== null && (
									<div className="od-actions od-media-project-link">
										<button
											type="button"
											className="btn"
											data-size="sm"
											onClick={() => props.navigate({ tab: "projects", id: projectId })}
										>
											<ExternalLink size={13} /> Open project
										</button>
									</div>
								)}
							</div>
						);
					}}
				</QueryView>
			</Card>

			<Card
				index={1}
				title="Generate"
				description="Uses an Open Design media provider and may incur charges. Every submission needs a fresh confirmation."
			>
				{projectId === null ? (
					<EmptyState title="Pick a project" hint="Generation and its task history are project-scoped." />
				) : (
					<MediaGenerationForm
						key={projectId}
						active={props.active}
						projectId={projectId}
						projectName={project?.name ?? projectId}
						staticCatalog={catalog.data}
						cloudCatalog={catalogState.showCloud ? cloud.data : null}
						catalogPending={catalogState.pending}
						catalogFailed={catalogState.failed}
					/>
				)}
			</Card>

			<Card
				index={2}
				title="Project media tasks"
				description={
					projectId === null
						? "Pick a project to see its image, video and audio tasks."
						: `Image, video and audio tasks for ${project?.name ?? projectId}.`
				}
				actions={
					projectId !== null ? (
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							onClick={() => props.navigate({ tab: "projects", id: projectId })}
						>
							<ExternalLink size={13} /> Open project
						</button>
					) : undefined
				}
				flush
				stale={tasks.stale}
			>
				{projectId === null ? (
					<EmptyState title="No project selected" hint="Select a project above to load its media tasks." />
				) : (
					<QueryView
						query={currentTasks}
						skeleton={<TableSkeleton rows={3} />}
						isEmpty={data => data.length === 0}
						empty={
							<EmptyState title="No media tasks" hint="Generate an image, video or audio file to see it here." />
						}
					>
						{() => (
							<Table columns={OD_MEDIA_TASK_COLUMNS} rows={taskRows} rowKey={row => row.key} limit={50} dense />
						)}
					</QueryView>
				)}
			</Card>

			<Card
				index={3}
				title="Workspace Cloud catalog"
				description="Media models available to this project's workspace account. These rows come from the workspace catalogue, not the static list."
				flush
				stale={cloud.stale}
			>
				{projectId === null ? (
					<EmptyState title="No project selected" hint="The workspace catalogue is read through a project." />
				) : (
					<QueryView
						query={currentCloud}
						skeleton={<TableSkeleton rows={4} />}
						isEmpty={data => (data.image?.length ?? 0) === 0 && data.video.length === 0}
						empty={
							<EmptyState
								title="No Workspace Cloud models"
								hint="The workspace catalogue reported no image or video models."
							/>
						}
					>
						{data => <CloudCatalog catalog={data} />}
					</QueryView>
				)}
			</Card>

			<Card
				index={4}
				title="Static catalog"
				description="The daemon's fixed provider and model list. A row here is not a statement about this workspace's availability."
				flush
			>
				<QueryView
					query={catalog}
					skeleton={<TableSkeleton rows={8} />}
					isEmpty={data => totalModels(data) === 0 && !data.providers?.length && !data.aspects?.length}
					empty={
						<EmptyState
							title="No media catalogue"
							hint="The daemon reported no providers, models or aspect ratios."
						/>
					}
				>
					{data => <MediaCatalog catalog={data} />}
				</QueryView>
			</Card>
		</div>
	);
}

interface MediaGenerationFormProps {
	active?: boolean;
	projectId: string;
	projectName: string;
	staticCatalog: OdMediaModels | null;
	cloudCatalog: OdCloudMediaModels | null;
	catalogPending?: boolean;
	catalogFailed?: boolean;
}

interface MediaWatchView extends MediaWatchState {
	notice: string | null;
	/** Paused because the page was hidden: showing it again resumes from `nextSince`. */
	pausedByHide: boolean;
}

/**
 * One generation submission plus the long-poll that follows it. The confirm
 * box is never pre-checked, no body is built until it is checked, and a failed
 * submission or poll is shown, never resent.
 */
export function MediaGenerationForm({
	active = true,
	projectId,
	projectName,
	staticCatalog,
	cloudCatalog,
	catalogPending = false,
	catalogFailed = false,
}: MediaGenerationFormProps) {
	const generation = useAction();
	const [surface, setSurface] = useState<Surface>("image");
	const [audioKind, setAudioKind] = useState<AudioKind>("music");
	const [modelId, setModelId] = useState("");
	const [prompt, setPrompt] = useState("");
	const [references, setReferences] = useState("");
	const [aspect, setAspect] = useState("");
	const [quality, setQuality] = useState("");
	const [resolution, setResolution] = useState("");
	const [duration, setDuration] = useState("");
	const [voice, setVoice] = useState("");
	const [language, setLanguage] = useState("");
	const [loop, setLoop] = useState(false);
	const [promptInfluence, setPromptInfluence] = useState("");
	const [output, setOutput] = useState("");
	const [confirmed, setConfirmed] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [watchTaskId, setWatchTaskId] = useState<string | null>(null);
	const mounted = useRef(true);

	const choices = useMemo(
		() => mediaModelChoices(staticCatalog, cloudCatalog, surface, audioKind),
		[staticCatalog, cloudCatalog, surface, audioKind],
	);
	const cloudChoices = choices.filter(choice => choice.source === "cloud");
	const staticChoices = choices.filter(choice => choice.source === "static");
	const referencesCheck = parseMediaReferencePaths(references);

	// A surface or catalogue change can drop the chosen model; honor the provider default first.
	useEffect(() => {
		setModelId(previous =>
			choices.some(choice => choice.id === previous)
				? previous
				: ((choices.find(choice => choice.default) ?? choices[0])?.id ?? ""),
		);
	}, [choices]);

	useEffect(
		() => () => {
			mounted.current = false;
		},
		[],
	);

	const submit = () => {
		if (generation.pending) return;
		const built = buildMediaGenerationBody(
			{
				surface,
				model: modelId,
				prompt,
				output,
				aspect,
				quality,
				resolution,
				duration,
				voice,
				language,
				audioKind,
				loop,
				promptInfluence,
				references,
			},
			confirmed,
		);
		if (built.body === undefined) {
			setFormError(built.error ?? "This generation cannot be submitted.");
			return;
		}
		setFormError(null);
		const body = built.body;
		// One confirmation covers one submission: clear it before the request goes
		// out, so a failed submission cannot be resent on the same tick.
		setConfirmed(false);
		void generation.run(async () => {
			const receipt = await generateOdMedia(projectId, body);
			if (mounted.current) setWatchTaskId(receipt.taskId);
			// The watch panel below carries the live status; a status frozen at submit time would contradict it.
			return `Submitted ${receipt.taskId}`;
		});
	};

	const noModels = choices.length === 0;
	const submitTitle = !confirmed
		? "Confirm provider usage and possible charges first"
		: catalogPending
			? "Media models are still loading"
			: noModels
				? "No model is available for this surface"
				: `Submit a confirmed ${surface} generation`;

	return (
		<div className="od-form">
			<div className="od-form-row">
				<Field label="Surface">
					<select
						className="input"
						aria-label="Media surface"
						value={surface}
						onChange={event => setSurface(event.target.value as Surface)}
					>
						{SURFACES.map(entry => (
							<option key={entry.value} value={entry.value}>
								{entry.label}
							</option>
						))}
					</select>
				</Field>
				<Field
					label="Model"
					hint={
						catalogPending
							? "Loading this project's media catalogues…"
							: catalogFailed
								? "A media catalogue could not be loaded. Retry below; static catalog models can still be submitted."
								: cloudCatalog
									? "Workspace Cloud rows come from this project's workspace catalogue. Static rows are the daemon's fixed list and do not imply workspace availability."
									: "Workspace Cloud models were not loaded for this project; only static catalogue rows are shown."
					}
				>
					<select
						className="input"
						aria-label="Media model"
						value={modelId}
						disabled={noModels}
						onChange={event => setModelId(event.target.value)}
					>
						{noModels && <option value="">No models in the catalogue</option>}
						{cloudChoices.length > 0 && (
							<optgroup label="Workspace Cloud">
								{cloudChoices.map(choice => (
									<option key={`cloud:${choice.id}`} value={choice.id}>
										{choice.label} · {choice.provider}
									</option>
								))}
							</optgroup>
						)}
						{staticChoices.length > 0 && (
							<optgroup label="Static catalogue">
								{staticChoices.map(choice => (
									<option key={`static:${choice.id}`} value={choice.id}>
										{choice.label} · {choice.provider}
									</option>
								))}
							</optgroup>
						)}
					</select>
				</Field>
				{surface === "audio" && (
					<Field label="Audio kind">
						<select
							className="input"
							aria-label="Audio kind"
							value={audioKind}
							onChange={event => setAudioKind(event.target.value as AudioKind)}
						>
							{AUDIO_KINDS.map(entry => (
								<option key={entry.value} value={entry.value}>
									{entry.label}
								</option>
							))}
						</select>
					</Field>
				)}
			</div>

			<Field label="Prompt" hint="Optional. Describe the media to generate.">
				<textarea className="input" rows={3} value={prompt} onChange={event => setPrompt(event.target.value)} />
			</Field>

			<div className="od-form-row">
				<Field
					label="Reference images"
					hint={
						referencesCheck.error ? (
							<span className="tone-bad">{referencesCheck.error}</span>
						) : (
							"Project-relative PNG, JPEG, WebP or GIF paths (up to 16, one per line or comma-separated)."
						)
					}
				>
					<textarea
						className="input"
						rows={2}
						aria-label="Reference image paths"
						placeholder={"image/hero.png\nimages/logo.png"}
						value={references}
						onChange={event => setReferences(event.target.value)}
					/>
				</Field>
				<Field label="Output path" hint="Optional project-relative path; the daemon picks one otherwise.">
					<input
						className="input"
						aria-label="Output path"
						placeholder="image/generated.png"
						value={output}
						onChange={event => setOutput(event.target.value)}
					/>
				</Field>
			</div>

			<div className="od-form-row">
				{surface !== "audio" && (
					<Field
						label="Aspect"
						hint={staticCatalog?.aspects?.length ? "From the daemon's reported ratios." : "Optional."}
					>
						<input
							className="input"
							aria-label="Aspect ratio"
							placeholder="16:9"
							list={staticCatalog?.aspects?.length ? "od-media-aspects" : undefined}
							value={aspect}
							onChange={event => setAspect(event.target.value)}
						/>
					</Field>
				)}
				{surface === "image" && (
					<Field label="Resolution" hint="Optional provider resolution.">
						<input
							className="input"
							aria-label="Resolution"
							value={resolution}
							onChange={event => setResolution(event.target.value)}
						/>
					</Field>
				)}
				{surface === "image" && (
					<Field label="Quality" hint="Optional provider quality.">
						<input
							className="input"
							aria-label="Quality"
							value={quality}
							onChange={event => setQuality(event.target.value)}
						/>
					</Field>
				)}
				{surface !== "image" && (
					<Field label="Duration (s)" hint="Optional length in seconds.">
						<input
							className="input"
							type="number"
							min={0}
							aria-label="Duration seconds"
							value={duration}
							onChange={event => setDuration(event.target.value)}
						/>
					</Field>
				)}
				{surface === "audio" && (
					<Field label="Voice" hint="Optional provider voice.">
						<input
							className="input"
							aria-label="Voice"
							value={voice}
							onChange={event => setVoice(event.target.value)}
						/>
					</Field>
				)}
				{surface === "audio" && (
					<Field label="Language" hint="Optional language hint.">
						<input
							className="input"
							aria-label="Language"
							value={language}
							onChange={event => setLanguage(event.target.value)}
						/>
					</Field>
				)}
				{surface === "audio" && (
					<Field label="Prompt influence" hint="Optional guidance strength.">
						<input
							className="input"
							type="number"
							min={0}
							aria-label="Prompt influence"
							value={promptInfluence}
							onChange={event => setPromptInfluence(event.target.value)}
						/>
					</Field>
				)}
			</div>

			{surface === "audio" && (
				<label className="od-media-check">
					<input type="checkbox" checked={loop} onChange={event => setLoop(event.target.checked)} />
					<span>Loop the audio</span>
				</label>
			)}

			{staticCatalog?.aspects?.length ? (
				<datalist id="od-media-aspects">
					{staticCatalog.aspects.map(value => (
						<option key={value} value={value} />
					))}
				</datalist>
			) : null}

			<div className="od-actions">
				<label className="od-media-confirm">
					<input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
					<span>
						I confirm that generating in <strong>{projectName}</strong> uses a media provider and may incur
						charges.
					</span>
				</label>
				<button
					type="button"
					className="btn"
					data-variant="primary"
					data-size="sm"
					disabled={
						!confirmed || noModels || catalogPending || generation.pending || referencesCheck.error !== undefined
					}
					title={submitTitle}
					onClick={submit}
				>
					<Sparkles size={13} /> Generate
				</button>
				<ActionStatus action={generation} />
			</div>
			{formError && (
				<span className="od-action-status tone-bad" role="alert">
					{formError}
				</span>
			)}

			{watchTaskId && <MediaWatchPanel key={watchTaskId} taskId={watchTaskId} active={active} />}
		</div>
	);
}

function MediaWatchPanel({ taskId, active }: { taskId: string; active: boolean }) {
	const [watch, setWatch] = useState<MediaWatchView | null>(null);
	const controllerRef = useRef<AbortController | null>(null);
	const progressRef = useRef<HTMLPreElement>(null);
	const viewRef = useRef<MediaWatchView | null>(null);
	viewRef.current = watch;

	useEffect(() => {
		let disposed = false;
		if (!active) {
			controllerRef.current?.abort();
			controllerRef.current = null;
			setWatch(previous =>
				previous
					? {
							...previous,
							watching: false,
							pausedByHide: true,
							notice: "Watching paused while this page is hidden.",
						}
					: previous,
			);
			return;
		}
		const held = viewRef.current;
		// A finished task has nothing left to poll: showing the page again keeps
		// its final progress and result instead of restarting the delta cursor.
		if (held !== null && held.taskId === taskId && isMediaTaskTerminal(held.status)) {
			setWatch({ ...held, watching: false, pausedByHide: true, notice: null });
			return;
		}
		const controller = new AbortController();
		controllerRef.current = controller;
		// Resume the paused loop from its cursor; a task that was stopped by the
		// reader or failed starts over instead.
		const resume =
			held !== null && held.taskId === taskId && held.pausedByHide && !isMediaTaskTerminal(held.status)
				? held
				: null;
		setWatch(
			resume
				? { ...resume, watching: true, pausedByHide: false, notice: null }
				: {
						taskId,
						status: "queued",
						progress: [],
						nextSince: 0,
						file: null,
						error: null,
						watching: true,
						pausedByHide: false,
						notice: null,
					},
		);
		void runMediaWatch({
			taskId,
			signal: controller.signal,
			initialSince: resume?.nextSince,
			wait: (id, body, signal) => waitOdMediaTask(id, body, signal),
			onSnapshot: snapshot => {
				if (disposed || controllerRef.current !== controller) return;
				setWatch(previous =>
					previous && previous.taskId === taskId
						? { ...applyMediaSnapshot(previous, snapshot), pausedByHide: false }
						: previous,
				);
			},
		})
			.then(snapshot => {
				if (disposed || controllerRef.current !== controller) return;
				controllerRef.current = null;
				if (snapshot !== null) invalidateOdQueries();
			})
			.catch(error => {
				if (disposed || controllerRef.current !== controller) return;
				controllerRef.current = null;
				if (controller.signal.aborted) return;
				setWatch(previous =>
					previous && previous.taskId === taskId
						? {
								...previous,
								watching: false,
								pausedByHide: false,
								notice: `Watching stopped: ${toError(error).message}. The provider may still be working.`,
							}
						: previous,
				);
			});
		return () => {
			disposed = true;
			if (controllerRef.current === controller) controllerRef.current = null;
			controller.abort();
		};
	}, [active, taskId]);

	useEffect(() => {
		const element = progressRef.current;
		if (element) element.scrollTop = element.scrollHeight;
	}, [watch?.progress]);

	if (!watch) return null;
	const file = watch.file;
	const placeholder = isPlaceholderMediaFile(file);
	const failed = watch.status === "failed" || watch.status === "interrupted";
	const progress = watch.progress.join("\n");
	const stopWatching = () => {
		controllerRef.current?.abort();
		controllerRef.current = null;
		setWatch(previous =>
			previous
				? {
						...previous,
						watching: false,
						pausedByHide: false,
						notice:
							"Stopped watching. Provider work continues: stopping polling does not cancel this generation.",
					}
				: previous,
		);
	};
	return (
		<div className="od-media-watch">
			<div className="od-actions">
				<span className="micro muted">Task</span>
				<span className="mono micro">{watch.taskId}</span>
				<Badge tone={statusTone(watch.status)}>{watch.status}</Badge>
				{watch.watching ? (
					<>
						<span className="micro muted">Watching for progress…</span>
						<button type="button" className="btn" data-size="sm" data-variant="ghost" onClick={stopWatching}>
							<Square size={12} /> Stop watching
						</button>
					</>
				) : (
					<span className="micro muted">Not polling.</span>
				)}
			</div>
			{watch.watching ? (
				<p className="od-media-note micro">
					Stop watching stops this page's polling only; it does not cancel the provider's work.
				</p>
			) : watch.notice ? (
				<p className="od-media-note micro" role="status">
					{watch.notice}
				</p>
			) : null}
			<pre
				ref={progressRef}
				className="od-media-progress"
				tabIndex={0}
				role="region"
				aria-label="Media generation progress"
			>
				{progress ||
					(failed || watch.status === "done" ? "No progress events were reported." : "Waiting for progress…")}
			</pre>
			{file && watch.status === "done" && (
				<div className="od-media-result">
					<dl className="od-media-file">
						<dt>File</dt>
						<dd className="mono">{file.name}</dd>
						<dt>Size</dt>
						<dd>{file.size === undefined ? "—" : formatBytes(file.size)}</dd>
						<dt>MIME</dt>
						<dd className="mono">{file.mime ?? "—"}</dd>
						{file.model && (
							<>
								<dt>Model</dt>
								<dd className="mono">{file.model}</dd>
							</>
						)}
						{file.providerId && (
							<>
								<dt>Provider</dt>
								<dd className="mono">{file.providerId}</dd>
							</>
						)}
					</dl>
					<div className="od-media-note" role="note">
						Synthetic media: this file was generated by an AI media provider. Disclose that it is AI-generated
						before publishing it externally.
					</div>
					{placeholder && (
						<div className="od-error" role="alert">
							<strong>Placeholder output — not a deliverable.</strong>{" "}
							{file.intentionalStub
								? "This task intentionally produced a stub file."
								: "The provider failed and this stub stands in for the result."}
							{file.warnings?.length ? ` ${file.warnings.join(" ")}` : ""}
						</div>
					)}
				</div>
			)}
			{failed && (
				<div className="od-error" role="alert">
					<strong>{watch.status === "interrupted" ? "Generation interrupted." : "Generation failed."}</strong>{" "}
					{watch.error?.message ?? "The provider reported no details."}
					{watch.error?.nextStep && (
						<div className="micro">
							<strong>{MEDIA_NEXT_STEP_LABELS[watch.error.nextStep]}:</strong>{" "}
							{MEDIA_NEXT_STEP_HINTS[watch.error.nextStep]}
						</div>
					)}
					<MediaBilling billingReason={watch.error?.billingReason} rechargeUrl={watch.error?.rechargeUrl} />
					<div className="micro muted">This dashboard never retries a generation automatically.</div>
				</div>
			)}
		</div>
	);
}

function CloudCatalog({ catalog }: { catalog: OdCloudMediaModels }) {
	return (
		<div className="stack" style={{ gap: 8 }}>
			<div className="od-media-source micro muted">
				<span className="od-chip">Workspace Cloud</span>
				<span className="mono">{catalog.source}</span>
			</div>
			<Card title="Image models" description="Workspace image models." flush>
				<Table
					columns={MODEL_COLUMNS}
					rows={catalog.image ?? []}
					rowKey={model => model.id}
					empty={<EmptyState title="No workspace image models" />}
				/>
			</Card>
			<Card title="Video models" description="Workspace video models." flush>
				<Table
					columns={MODEL_COLUMNS}
					rows={catalog.video}
					rowKey={model => model.id}
					empty={<EmptyState title="No workspace video models" />}
				/>
			</Card>
		</div>
	);
}

function MediaCatalog({ catalog }: { catalog: OdMediaModels }) {
	const [search, setSearch] = useState("");
	const query = search.trim();
	const filtered = useMemo(() => {
		const normalized = query.toLowerCase();
		const matches = (model: OdMediaModel) => matchesQuery(normalized, model.label, model.id, model.provider);
		const image = (catalog.image ?? []).filter(matches);
		const video = (catalog.video ?? []).filter(matches);
		const audio = Object.entries(catalog.audio ?? {})
			.map(([kind, models]) => ({ kind, models: models.filter(matches) }))
			.filter(group => group.models.length > 0);
		return { image, video, audio };
	}, [catalog, query]);
	const { image, video, audio } = filtered;
	const total = totalModels(catalog);
	const shown = image.length + video.length + audio.reduce((sum, group) => sum + group.models.length, 0);
	const emptyModels = (kind: string) => (
		<EmptyState
			title={query ? `No matching ${kind} models` : `No ${kind} models`}
			hint={query ? "Clear the filter to see every model." : undefined}
		/>
	);

	return (
		<>
			<div className="od-toolbar od-media-toolbar">
				<SearchInput value={search} onChange={setSearch} placeholder="Filter models…" label="Filter media models" />
				{total > 0 && (
					<span className="micro muted">
						{formatInteger(shown)} of {formatInteger(total)} models
					</span>
				)}
			</div>

			<Card title="Providers" description="Media backends the daemon can generate through." flush>
				<Table
					columns={PROVIDER_COLUMNS}
					rows={catalog.providers ?? []}
					rowKey={provider => provider.id}
					empty={<EmptyState title="No providers reported" />}
				/>
			</Card>

			<Card title="Image models" description="Text-to-image and image editing models." flush>
				<Table columns={MODEL_COLUMNS} rows={image} rowKey={model => model.id} empty={emptyModels("image")} />
			</Card>

			<Card title="Video models" description="Text-to-video and image-to-video models." flush>
				<Table columns={MODEL_COLUMNS} rows={video} rowKey={model => model.id} empty={emptyModels("video")} />
			</Card>

			<Card title="Audio models" description="Music, speech and sound generation, grouped by kind.">
				{audio.length === 0 ? (
					<EmptyState
						title={query ? "No matching audio models" : "No audio models"}
						hint={query ? "Clear the filter to see every model." : undefined}
					/>
				) : (
					audio.map(group => (
						<div key={group.kind}>
							<h3 className="section-label">{group.kind}</h3>
							<Table
								columns={MODEL_COLUMNS}
								rows={group.models}
								rowKey={model => model.id}
								empty={emptyModels("audio")}
							/>
						</div>
					))
				)}
			</Card>

			<Card title="Aspects" description="Aspect ratios accepted by the media tools.">
				{catalog.aspects?.length ? (
					<div className="od-chips">
						{catalog.aspects.map(aspect => (
							<span key={aspect} className="od-chip">
								{aspect}
							</span>
						))}
					</div>
				) : (
					<EmptyState title="No aspect ratios reported" />
				)}
			</Card>
		</>
	);
}
