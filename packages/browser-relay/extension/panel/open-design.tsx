/** The Open Design view of the side panel: clip the page, run designs, browse projects and the library. */
import "./open-design.css";
import { OpenDesignBrowserError } from "@oh-my-pi/open-design/browser";
import { OUTCOME_UNKNOWN_HINT } from "@oh-my-pi/open-design/contract";
import { AlertTriangle, ArrowLeft, Copy, Download, Play, RefreshCw, Search, Square, Trash2, Wand2 } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import type { RelayStatus, TabContext } from "../messages";
import type {
	OpenDesignAgent,
	OpenDesignClipTarget,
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
import { previewRemintDelayMs } from "./open-design-preview";
import {
	appendRunLine,
	describeRunEvent,
	RUN_EVENT_RAW_DATA_LIMIT,
	type RunEventLine,
} from "./open-design-run-events";
import type { WorkerClient } from "./worker-client";

type Section = "create" | "projects" | "library";
type LibraryTab = "systems" | "skills" | "plugins";
type RunPhase = "idle" | "starting" | "streaming" | "reconnecting";
type Tone = "ok" | "err" | "busy";

const SECTIONS: readonly { value: Section; label: string }[] = [
	{ value: "create", label: "Create" },
	{ value: "projects", label: "Projects" },
	{ value: "library", label: "Library" },
];

const LIBRARY_TABS: readonly { value: LibraryTab; label: string }[] = [
	{ value: "systems", label: "Design systems" },
	{ value: "skills", label: "Skills" },
	{ value: "plugins", label: "Plugins" },
];

const EXPORTS: readonly { format: OpenDesignExportFormat; label: string }[] = [
	{ format: "html", label: "HTML" },
	{ format: "pdf", label: "PDF" },
	{ format: "pptx", label: "PPTX" },
	{ format: "mp4", label: "MP4" },
	{ format: "zip", label: "ZIP" },
	{ format: "image", label: "Image" },
];

const RUN_LOG_LIMIT = 500;
const OBJECT_URL_TTL_MS = 60 * 60_000;
const RUN_RECONNECT_DELAY_MS = 1_000;
const DAEMON_STATUS_POLL_MS = 60_000;
const TERMINAL_RUNS: Readonly<Record<string, true>> = { succeeded: true, failed: true, canceled: true };
/** Only plain CSS colors reach a swatch's `background`; names, functions and hex are enough. */
const COLOR =
	/^(?:#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})|(?:rgb|hsl)a?\([^)]*\)|[a-z]+)$/i;

interface LogEntry {
	key: number;
	event: OpenDesignRunEvent;
}

function errorText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	// A non-idempotent write whose answer was lost may have committed: never present it as a clean refusal.
	if (!(error instanceof OpenDesignBrowserError) || error.outcomeUnknown !== true) return message;
	return message.endsWith(OUTCOME_UNKNOWN_HINT) ? message : `${message} ${OUTCOME_UNKNOWN_HINT}`;
}

function colorSwatches(values: readonly string[]): string[] {
	const seen = new Set<string>();
	for (const value of values) {
		const color = value.trim();
		if (COLOR.test(color) && (typeof CSS === "undefined" || CSS.supports("color", color))) seen.add(color);
	}
	return [...seen];
}

const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function updatedAtLabel(value: string | number | undefined): string | null {
	if (value === undefined) return null;
	const numeric = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	if (typeof numeric === "number" && numeric <= 0) return null;
	const at = typeof numeric === "number" ? new Date(numeric < 1e11 ? numeric * 1000 : numeric) : new Date(numeric);
	if (Number.isNaN(at.getTime())) return null;
	return SHORT_DATE.format(at);
}

function Notice(props: { tone: "error" | "ok" | "info"; children: ReactNode }): ReactNode {
	return (
		<p className={`od-notice od-notice--${props.tone}`} role={props.tone === "error" ? "alert" : "status"}>
			{props.children}
		</p>
	);
}

function EmptyState(props: { title: string; hint?: string }): ReactNode {
	return (
		<div className="od-empty">
			<span className="od-empty-title">{props.title}</span>
			{props.hint !== undefined && <span className="od-empty-hint">{props.hint}</span>}
		</div>
	);
}

function Loading(props: { label: string }): ReactNode {
	return (
		<p className="od-loading" role="status">
			<span className="od-spinner" aria-hidden="true" />
			{props.label}
		</p>
	);
}

function ErrorBanner(props: { title: string; detail: string; onRetry(): void }): ReactNode {
	return (
		<div className="od-banner od-banner--error" role="alert">
			<AlertTriangle size={14} className="od-banner-icon" aria-hidden="true" />
			<div className="od-banner-copy">
				<strong>{props.title}</strong>
				<span className="od-banner-detail">{props.detail}</span>
			</div>
			<button type="button" className="sh-btn pn-btn pn-btn--small od-banner-btn" onClick={props.onRetry}>
				Retry
			</button>
		</div>
	);
}

/**
 * Open Design's complete panel mode. The gateway factory is re-run whenever the worker redials or the relay
 * reconnects; every async result and run stream from an earlier gateway is dropped.
 */
export function OpenDesignPanel(props: {
	worker: WorkerClient;
	tab: TabContext | null;
	relay: RelayStatus | null;
	/** Hidden surfaces stay mounted so drafts and daemon runs survive a switch. */
	active?: boolean;
	onClose(): void;
	createGateway: OpenDesignGatewayFactory;
}): ReactNode {
	const base = useId().replaceAll(":", "");
	const relayConnected = props.relay?.connected === true;

	const [section, setSection] = useState<Section>("create");
	const [libraryTab, setLibraryTab] = useState<LibraryTab>("systems");
	const [attempt, setAttempt] = useState(0);
	const [workerGeneration, setWorkerGeneration] = useState(0);

	const [gateway, setGateway] = useState<OpenDesignGateway | null>(null);
	const [connecting, setConnecting] = useState(true);
	const [connectionError, setConnectionError] = useState<string | null>(null);
	const [status, setStatus] = useState<OpenDesignStatus | null>(null);
	const [statusError, setStatusError] = useState<string | null>(null);

	const [projects, setProjects] = useState<readonly OpenDesignProject[]>([]);
	const [designSystems, setDesignSystems] = useState<readonly OpenDesignSystem[]>([]);
	const [skills, setSkills] = useState<readonly OpenDesignSkill[]>([]);
	const [agents, setAgents] = useState<readonly OpenDesignAgent[]>([]);
	const [plugins, setPlugins] = useState<readonly OpenDesignPlugin[]>([]);
	const [catalogLoading, setCatalogLoading] = useState(false);
	const [catalogError, setCatalogError] = useState<string | null>(null);

	const [includeSelection, setIncludeSelection] = useState(false);
	const [includeScreenshot, setIncludeScreenshot] = useState(false);
	const [targetKind, setTargetKind] = useState<"new" | "existing" | "brand">("new");
	const [newProjectName, setNewProjectName] = useState("");
	const [existingProjectId, setExistingProjectId] = useState("");
	const [brandName, setBrandName] = useState("");
	const [clipBusy, setClipBusy] = useState(false);
	const [clipError, setClipError] = useState<string | null>(null);
	const [clipNotice, setClipNotice] = useState<string | null>(null);

	const [runProjectId, setRunProjectId] = useState("");
	const [runSkillId, setRunSkillId] = useState("");
	const [runSystemId, setRunSystemId] = useState("");
	const [runAgentId, setRunAgentId] = useState("");
	const [prompt, setPrompt] = useState("");
	const [runPhase, setRunPhase] = useState<RunPhase>("idle");
	const [run, setRun] = useState<OpenDesignRun | null>(null);
	const [runEvents, setRunEvents] = useState<readonly LogEntry[]>([]);
	const [runLines, setRunLines] = useState<readonly RunEventLine[]>([]);
	const [runRaw, setRunRaw] = useState(false);
	const [runError, setRunError] = useState<string | null>(null);
	const [runNotice, setRunNotice] = useState<string | null>(null);
	const [runCancelling, setRunCancelling] = useState(false);

	const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
	const [preview, setPreview] = useState<OpenDesignPreview | null>(null);
	const [previewUrl, setPreviewUrl] = useState<{ url: string; blob: Blob } | null>(null);
	const [previewBusy, setPreviewBusy] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [projectAction, setProjectAction] = useState<string | null>(null);
	const [projectError, setProjectError] = useState<string | null>(null);
	const [projectNotice, setProjectNotice] = useState<string | null>(null);
	const [exportingFormat, setExportingFormat] = useState<OpenDesignExportFormat | null>(null);

	const [systemQuery, setSystemQuery] = useState("");
	const [skillQuery, setSkillQuery] = useState("");
	const [pluginQuery, setPluginQuery] = useState("");
	const [pluginTargets, setPluginTargets] = useState<Record<string, string>>({});
	const [pluginBusy, setPluginBusy] = useState<string | null>(null);
	const [pluginError, setPluginError] = useState<string | null>(null);
	const [pluginNotice, setPluginNotice] = useState<string | null>(null);

	const generationRef = useRef(0);
	const gatewayAbortRef = useRef<AbortController | null>(null);
	const runAbortRef = useRef<AbortController | null>(null);
	const runRef = useRef<OpenDesignRun | null>(null);
	const runPhaseRef = useRef<RunPhase>(runPhase);
	runPhaseRef.current = runPhase;
	const runAgentIdRef = useRef(runAgentId);
	runAgentIdRef.current = runAgentId;
	const runLastEventRef = useRef<string | undefined>(undefined);
	const runRequestRef = useRef<{ key: string; id: string } | null>(null);
	const pendingRunEventsRef = useRef<LogEntry[]>([]);
	const pendingRunLinesRef = useRef<RunEventLine[]>([]);
	const runFrameRef = useRef<number | null>(null);
	const clipCaptureRef = useRef<{ tabId: number; pickId: string } | null>(null);
	const previewAbortRef = useRef<AbortController | null>(null);
	const sectionRef = useRef(section);
	sectionRef.current = section;
	const active = props.active ?? true;
	const activeRef = useRef(active);
	activeRef.current = active;
	const logSequenceRef = useRef(0);
	const lineSequenceRef = useRef(0);
	const previewRequestRef = useRef(0);
	const previewTimerRef = useRef<number | null>(null);
	/** The project on screen, kept across a rebuilt gateway so its preview can be re-minted (a rebuilt gateway means a new bearer, which revoked the old scope). */
	const selectedProjectRef = useRef<string | null>(null);
	/** The idempotency key of the clip in flight, reused while a retry clips the same capture into the same new project. */
	const clipRequestRef = useRef<{ key: string; id: string } | null>(null);
	/**
	 * Plugin chosen for a project (project id → plugin), sent with that project's next accepted run. The name is
	 * kept beside the id so a reconnect can explain a stage it had to drop.
	 */
	const stagedPluginsRef = useRef(new Map<string, { id: string; name: string }>());
	const createGatewayRef = useRef(props.createGateway);
	const objectUrlsRef = useRef(new Map<number, string>());
	const downloadListenersRef = useRef(new Map<number, (delta: chrome.downloads.DownloadDelta) => void>());
	const tabRefs = useRef<Record<Section, HTMLButtonElement | null>>({
		create: null,
		projects: null,
		library: null,
	});

	useEffect(() => {
		createGatewayRef.current = props.createGateway;
	}, [props.createGateway]);

	useEffect(() => {
		return props.worker.onConnection(() => setWorkerGeneration(value => value + 1));
	}, [props.worker]);

	useEffect(() => {
		const generation = ++generationRef.current;
		const activeRun = runRef.current;
		const runActive = activeRun !== null && runPhaseRef.current !== "idle";
		const abandonedCapture = clipCaptureRef.current;
		clipCaptureRef.current = null;
		if (abandonedCapture !== null)
			void props.worker.request("cancelCapture", abandonedCapture).catch(() => {});
		gatewayAbortRef.current?.abort();
		const gatewayController = new AbortController();
		gatewayAbortRef.current = gatewayController;
		runAbortRef.current?.abort();
		runAbortRef.current = null;
		if (runActive) {
			setRunPhase("reconnecting");
			setRunNotice("Connection rebuilt; reconnecting to the existing run…");
		}
		previewAbortRef.current?.abort();
		previewRequestRef.current++;
		if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
		previewTimerRef.current = null;
		setGateway(null);
		setConnecting(true);
		setConnectionError(null);
		setStatus(null);
		setStatusError(null);
		setProjects([]);
		setDesignSystems([]);
		setSkills([]);
		setAgents([]);
		setPlugins([]);
		setCatalogLoading(false);
		setCatalogError(null);
		setClipBusy(false);
		setClipError(null);
		setClipNotice(null);
		if (!runActive) {
			setRunPhase("idle");
			runRef.current = null;
			setRun(null);
			setRunEvents([]);
			setRunLines([]);
			pendingRunEventsRef.current = [];
			pendingRunLinesRef.current = [];
			runLastEventRef.current = undefined;
		}
		setRunError(null);
		if (!runActive) setRunNotice(null);
		setRunCancelling(false);
		setSelectedProjectId(null);
		setPreview(null);
		setPreviewBusy(false);
		setPreviewError(null);
		setProjectAction(null);
		setProjectError(null);
		setProjectNotice(null);
		setExportingFormat(null);
		setPluginBusy(null);
		setPluginError(null);
		setPluginNotice(null);
		// A staged plugin is a client-side intention for the project's next run: the daemon resolves the plugin
		// into a snapshot when the run starts, so a rebuilt connection does not invalidate it. The reload below
		// prunes only the entries the fresh catalogs can no longer resolve.
		clipRequestRef.current = null;

		if (!props.worker.connected || !relayConnected) {
			setConnecting(false);
			setConnectionError(!props.worker.connected ? "The extension worker is offline." : "The relay is offline.");
			return;
		}

		setCatalogLoading(true);
		let cancelled = false;
		const connect = async (): Promise<void> => {
			try {
				const client = await createGatewayRef.current(props.worker);
				if (cancelled || generation !== generationRef.current) return;
				setGateway(client);
				setConnecting(false);
				const loaded = await Promise.allSettled([
					client.status(gatewayController.signal),
					client.projects(gatewayController.signal),
					client.designSystems(gatewayController.signal),
					client.skills(gatewayController.signal),
					client.agents(gatewayController.signal),
					client.plugins(gatewayController.signal),
				]);
				if (cancelled || generation !== generationRef.current) return;
				const failures: string[] = [];
				const [statusResult, projectsResult, systemsResult, skillsResult, agentsResult, pluginsResult] = loaded;
				if (statusResult.status === "fulfilled") setStatus(statusResult.value);
				else setStatusError(errorText(statusResult.reason));
				if (projectsResult.status === "fulfilled") setProjects(projectsResult.value);
				else failures.push(`projects — ${errorText(projectsResult.reason)}`);
				if (systemsResult.status === "fulfilled") setDesignSystems(systemsResult.value);
				else failures.push(`design systems — ${errorText(systemsResult.reason)}`);
				if (skillsResult.status === "fulfilled") setSkills(skillsResult.value);
				else failures.push(`skills — ${errorText(skillsResult.reason)}`);
				if (agentsResult.status === "fulfilled") {
					setAgents(agentsResult.value);
					// Availability only arrives with the catalog. A selection the rebuilt gateway reports as
					// unavailable must fall back to the default rather than ride into a run it cannot start.
					const chosen = runAgentIdRef.current;
					if (chosen !== "" && !agentsResult.value.some(agent => agent.id === chosen && agent.available))
						setRunAgentId("");
				} else failures.push(`agents — ${errorText(agentsResult.reason)}`);
				if (pluginsResult.status === "fulfilled") setPlugins(pluginsResult.value);
				else failures.push(`plugins — ${errorText(pluginsResult.reason)}`);
				// Only a fresh both-lists pair can judge a stage: a failed list says nothing about what exists, so
				// the stage is left alone until a later reload can decide.
				if (projectsResult.status === "fulfilled" && pluginsResult.status === "fulfilled") {
					const staged = stagedPluginsRef.current;
					const notices: string[] = [];
					for (const [projectId, plugin] of staged) {
						const project = projectsResult.value.find(entry => entry.id === projectId);
						if (project === undefined) {
							staged.delete(projectId);
							notices.push(`${plugin.name} will not apply: its project is no longer available.`);
						} else if (!pluginsResult.value.some(entry => entry.id === plugin.id)) {
							staged.delete(projectId);
							notices.push(`${plugin.name} will not apply: it is no longer installed.`);
						} else {
							notices.push(`${plugin.name} will still apply to the next run in ${project.name}.`);
						}
					}
					if (notices.length > 0) setPluginNotice(notices.join(" "));
				}
				setCatalogError(failures.length === 0 ? null : failures.join("; "));
				setCatalogLoading(false);
			} catch (error) {
				if (cancelled || generation !== generationRef.current) return;
				setConnecting(false);
				setCatalogLoading(false);
				setConnectionError(errorText(error));
			}
		};
		void connect();
		return () => {
			cancelled = true;
			gatewayController.abort();
		};
	}, [props.worker, relayConnected, attempt, workerGeneration]);

	// Closing the panel ends its work: nothing that lands later may mint, stream, fetch or clip. The tab is read
	// through a ref, so the pick cancelled is the one on screen when the panel closes, not when it opened.
	const [pageVisible, setPageVisible] = useState(document.visibilityState !== "hidden");
	const closeWorkerRef = useRef(props.worker);
	const closeGatewayRef = useRef<OpenDesignGateway | null>(null);
	useEffect(() => {
		closeWorkerRef.current = props.worker;
	});
	useEffect(() => {
		return () => {
			generationRef.current++;
			previewRequestRef.current++;
			selectedProjectRef.current = null;
			gatewayAbortRef.current?.abort();
			previewAbortRef.current?.abort();
			runAbortRef.current?.abort();
			runAbortRef.current = null;
			const activeRun = runRef.current;
			if (activeRun !== null && runPhaseRef.current !== "idle")
				void closeGatewayRef.current?.cancelRun(activeRun.id).catch(() => {});
			if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
			previewTimerRef.current = null;
			const capture = clipCaptureRef.current;
			// Cancel the tab and pick actually owned by this clip, not whichever tab happens to be active now.
			if (capture !== null)
				void closeWorkerRef.current.request("cancelCapture", capture).catch(() => {});
			if (runFrameRef.current !== null) cancelAnimationFrame(runFrameRef.current);
			runFrameRef.current = null;
			for (const [timer, url] of objectUrlsRef.current) {
				window.clearTimeout(timer);
				const listener = downloadListenersRef.current.get(timer);
				if (listener) chrome.downloads.onChanged.removeListener(listener);
				URL.revokeObjectURL(url);
			}
			downloadListenersRef.current.clear();
			objectUrlsRef.current.clear();
		};
	}, []);

	// A rebuilt gateway holds a new bearer, and the relay revoked every scope the old one minted: the preview on
	// screen is dead the moment `gateway` changes, so mint a fresh one for the project that was open.
	const gatewayRef = useRef<OpenDesignGateway | null>(null);
	useEffect(() => {
		const previous = gatewayRef.current;
		gatewayRef.current = gateway;
		closeGatewayRef.current = gateway;
		if (gateway !== null && gateway !== previous && runRef.current !== null && runPhaseRef.current === "reconnecting")
			resumeRun(gateway, runRef.current);
	}, [gateway]);

	useEffect(() => {
		const update = (): void => setPageVisible(document.visibilityState !== "hidden");
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);

	useEffect(() => {
		if (gateway === null || !active || !pageVisible) return;
		const controller = new AbortController();
		const poll = async (): Promise<void> => {
			try {
				const next = await gateway.status(controller.signal);
				if (controller.signal.aborted) return;
				setStatus(next);
				setStatusError(null);
			} catch (error) {
				if (controller.signal.aborted) return;
				setStatusError(errorText(error));
			}
		};
		const timer = window.setInterval(() => void poll(), DAEMON_STATUS_POLL_MS);
		return () => {
			controller.abort();
			window.clearInterval(timer);
		};
	}, [gateway, active, pageVisible]);

	useEffect(() => {
		if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
		previewTimerRef.current = null;
		if (!active || !pageVisible || section !== "projects") {
			previewAbortRef.current?.abort();
			return;
		}
		const projectId = selectedProjectRef.current;
		if (gateway !== null && projectId !== null) chooseProject(projectId, gateway, true);
	}, [active, pageVisible, section, gateway]);

	// A refresh inside the same gateway swaps the bearer just like a rebuilt gateway does, and the relay revoked the
	// scope on screen with the old one. Mint again now when the preview is showing; otherwise drop the dead preview
	// and let the effect above mint when the Projects section returns.
	useEffect(() => {
		if (gateway === null) return;
		return gateway.onCredentialRefresh(() => {
			const projectId = selectedProjectRef.current;
			if (projectId === null) return;
			if (activeRef.current && sectionRef.current === "projects" && document.visibilityState !== "hidden") {
				chooseProject(projectId, gateway);
				return;
			}
			previewRequestRef.current++;
			previewAbortRef.current?.abort();
			setPreview(null);
			setPreviewError(null);
			setPreviewBusy(false);
		});
	}, [gateway]);

	useEffect(() => {
		if (preview?.blob === undefined) {
			setPreviewUrl(null);
			return;
		}
		const blob = preview.blob;
		const url = URL.createObjectURL(blob);
		setPreviewUrl({ url, blob });
		return () => URL.revokeObjectURL(url);
	}, [preview]);

	const retry = (): void => {
		if (connecting || runPhaseRef.current !== "idle" || clipBusy) return;
		setAttempt(value => value + 1);
	};

	const reloadProjects = async (
		client: OpenDesignGateway,
		signal: AbortSignal | undefined = gatewayAbortRef.current?.signal,
	): Promise<readonly OpenDesignProject[] | null> => {
		const generation = generationRef.current;
		try {
			const list = await client.projects(signal);
			if (generation !== generationRef.current) return null;
			setProjects(list);
			return list;
		} catch (error) {
			if (generation === generationRef.current) setProjectError(errorText(error));
			return null;
		}
	};

	const clearSelection = (): void => {
		selectedProjectRef.current = null;
		previewRequestRef.current++;
		previewAbortRef.current?.abort();
		if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
		previewTimerRef.current = null;
		setSelectedProjectId(null);
		setPreview(null);
		setPreviewError(null);
		setPreviewBusy(false);
	};

	const chooseProject = (
		projectId: string,
		client: OpenDesignGateway | null = gateway,
		background = false,
	): void => {
		if (!background) {
			selectedProjectRef.current = projectId;
			setSelectedProjectId(projectId);
			setPreview(null);
		} else if (selectedProjectRef.current !== projectId) return;
		setSelectedProjectId(projectId);
		setProjectError(null);
		setPreviewError(null);
		if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
		previewTimerRef.current = null;
		previewAbortRef.current?.abort();
		previewAbortRef.current = null;
		if (client === null) return;
		const generation = generationRef.current;
		const request = ++previewRequestRef.current;
		const controller = new AbortController();
		previewAbortRef.current = controller;
		if (!background) setPreviewBusy(true);
		client
			.preview(projectId, controller.signal)
			.then(
				next => {
					if (generation !== generationRef.current || request !== previewRequestRef.current) return;
					const receivedAt = Date.now();
					setPreview(next);
					if (
						next.url !== undefined &&
						next.expiresAt !== undefined &&
						activeRef.current &&
						sectionRef.current === "projects" &&
						document.visibilityState !== "hidden"
					) {
						previewTimerRef.current = window.setTimeout(
							() => {
								previewTimerRef.current = null;
								chooseProject(projectId, client, true);
							},
							previewRemintDelayMs(next.expiresAt, receivedAt),
						);
					}
				},
				(error: unknown) => {
					if (generation !== generationRef.current || request !== previewRequestRef.current) return;
					if (controller.signal.aborted) return;
					// A failed background renewal leaves the still-valid scope on screen.
					setPreviewError(errorText(error));
				},
			)
			.finally(() => {
				if (generation === generationRef.current && request === previewRequestRef.current) {
					setPreviewBusy(false);
					if (previewAbortRef.current === controller) previewAbortRef.current = null;
				}
			});
	};

	const refreshProjectList = async (): Promise<void> => {
		const client = gateway;
		if (client === null || projectAction !== null) return;
		const generation = generationRef.current;
		setProjectAction("refresh");
		setProjectError(null);
		setProjectNotice(null);
		try {
			const list = await reloadProjects(client);
			if (generation !== generationRef.current || list === null) return;
			const selected = selectedProjectRef.current;
			if (selected !== null && !list.some(project => project.id === selected)) clearSelection();
			setProjectNotice("Projects refreshed.");
		} finally {
			if (generation === generationRef.current) setProjectAction(null);
		}
	};

	const duplicateProject = async (project: OpenDesignProject): Promise<void> => {
		const client = gateway;
		if (client === null || projectAction !== null) return;
		const generation = generationRef.current;
		setProjectAction(`duplicate:${project.id}`);
		setProjectError(null);
		setProjectNotice(null);
		try {
			const copy = await client.duplicateProject(project.id, gatewayAbortRef.current?.signal);
			if (generation !== generationRef.current) return;
			setProjectNotice(`Duplicated “${project.name}”.`);
			const list = await reloadProjects(client);
			if (generation !== generationRef.current || list === null) return;
			if (list.some(entry => entry.id === copy.id)) chooseProject(copy.id);
		} catch (error) {
			if (generation === generationRef.current) setProjectError(`Duplicate failed: ${errorText(error)}`);
		} finally {
			if (generation === generationRef.current) setProjectAction(null);
		}
	};

	const deleteProject = async (project: OpenDesignProject): Promise<void> => {
		const client = gateway;
		if (client === null || projectAction !== null) return;
		if (!window.confirm(`Delete “${project.name}”? This cannot be undone.`)) return;
		const generation = generationRef.current;
		setProjectAction(`delete:${project.id}`);
		setProjectError(null);
		setProjectNotice(null);
		try {
			const residuals = await client.deleteProject(project.id, gatewayAbortRef.current?.signal);
			if (generation !== generationRef.current) return;
			if (selectedProjectRef.current === project.id) clearSelection();
			await reloadProjects(client);
			if (generation !== generationRef.current) return;
			const shared = residuals.length;
			setProjectNotice(
				shared === 0
					? `Deleted “${project.name}”.`
					: `Deleted “${project.name}”. ${shared} shared link${shared === 1 ? "" : "s"} still live on the daemon.`,
			);
		} catch (error) {
			if (generation === generationRef.current) setProjectError(`Delete failed: ${errorText(error)}`);
		} finally {
			if (generation === generationRef.current) setProjectAction(null);
		}
	};

	const downloadExport = async (project: OpenDesignProject, format: OpenDesignExportFormat): Promise<void> => {
		const client = gateway;
		if (client === null || exportingFormat !== null || projectAction !== null) return;
		const generation = generationRef.current;
		setExportingFormat(format);
		setProjectError(null);
		setProjectNotice(null);
		try {
			const download = await client.exportProject(project.id, format, gatewayAbortRef.current?.signal);
			if (generation !== generationRef.current) return;
			const url = URL.createObjectURL(download.blob);
			let downloadId: number;
			try {
				downloadId = await chrome.downloads.download({ url, filename: download.filename, saveAs: true });
			} catch (error) {
				URL.revokeObjectURL(url);
				throw error;
			}
			let timer = 0;
			const release = (): void => {
				window.clearTimeout(timer);
				objectUrlsRef.current.delete(timer);
				const listener = downloadListenersRef.current.get(timer);
				if (listener) chrome.downloads.onChanged.removeListener(listener);
				downloadListenersRef.current.delete(timer);
				URL.revokeObjectURL(url);
			};
			const listener = (delta: chrome.downloads.DownloadDelta): void => {
				if (delta.id === downloadId && (delta.state?.current === "complete" || delta.state?.current === "interrupted"))
					release();
			};
			timer = window.setTimeout(release, OBJECT_URL_TTL_MS);
			objectUrlsRef.current.set(timer, url);
			downloadListenersRef.current.set(timer, listener);
			chrome.downloads.onChanged.addListener(listener);
			if (generation === generationRef.current) setProjectNotice(`Saving ${download.filename}.`);
		} catch (error) {
			if (generation === generationRef.current) {
				if (/user.{0,8}cancel|cancelled|canceled/i.test(errorText(error))) setProjectNotice("Export cancelled.");
				else setProjectError(`Export failed: ${errorText(error)}`);
			}
		} finally {
			if (generation === generationRef.current) setExportingFormat(null);
		}
	};

	const resolveTarget = (): OpenDesignClipTarget | null => {
		switch (targetKind) {
			case "new": {
				const name = newProjectName.trim();
				return name === "" ? null : { kind: "new", name };
			}
			case "existing":
				return projects.some(project => project.id === existingProjectId)
					? { kind: "existing", projectId: existingProjectId }
					: null;
			case "brand": {
				const name = brandName.trim();
				return name === "" ? null : { kind: "brand", name };
			}
		}
	};

	const clipPage = async (): Promise<void> => {
		const tab = props.tab;
		const client = gateway;
		const target = resolveTarget();
		if (tab === null || client === null || target === null || clipBusy) return;
		const generation = generationRef.current;
		const pickId = crypto.randomUUID();
		clipCaptureRef.current = { tabId: tab.tabId, pickId };
		setClipBusy(true);
		setClipError(null);
		setClipNotice(null);
		try {
			const page = await props.worker.request("clipPage", {
				tabId: tab.tabId,
				selection: includeSelection,
				screenshot: includeScreenshot,
				pickId,
			});
			if (generation !== generationRef.current) return;
			if (page === null) {
				setClipNotice("Clip cancelled.");
				return;
			}
			// Retrying the same capture into the same new project reuses its idempotency key, so a lost response
			// cannot leave a second project behind; a different capture starts a new one.
			const clipKey = [target.kind, target.kind === "new" ? target.name : "", page.url, includeSelection, includeScreenshot].join("\u0000");
			const previousClip = clipRequestRef.current;
			const clientRequestId =
				previousClip !== null && previousClip.key === clipKey ? previousClip.id : crypto.randomUUID();
			clipRequestRef.current = { key: clipKey, id: clientRequestId };
			const created = await client.clip({
				url: page.url,
				title: page.title,
				html: page.html,
				selectionHtml: page.selectionHtml,
				screenshotPng: page.screenshotPng,
				target,
				clientRequestId,
			}, gatewayAbortRef.current?.signal);
			// The clip landed: a later clip is a new capture, never a duplicate of this one.
			clipRequestRef.current = null;
			if (generation !== generationRef.current) return;
			// The response names the project it created, so no extra list round trip is needed for it.
			if (created !== null) {
				setProjects(previous => [created, ...previous.filter(project => project.id !== created.id)]);
			}
			setClipNotice(
				page.screenshotError === undefined
					? "Sent to Open Design."
					: `Sent to Open Design without a screenshot: ${page.screenshotError}`,
			);
		} catch (error) {
			if (generation === generationRef.current) setClipError(`Clip failed: ${errorText(error)}`);
		} finally {
			if (clipCaptureRef.current?.pickId === pickId) clipCaptureRef.current = null;
			if (generation === generationRef.current) setClipBusy(false);
		}
	};

	const setCurrentRun = (next: OpenDesignRun | null): void => {
		runRef.current = next;
		setRun(next);
	};

	const flushRunEvents = (): void => {
		runFrameRef.current = null;
		if (pendingRunEventsRef.current.length > 0) {
			const events = pendingRunEventsRef.current;
			pendingRunEventsRef.current = [];
			setRunEvents(events);
		}
		if (pendingRunLinesRef.current.length > 0) {
			const lines = pendingRunLinesRef.current;
			pendingRunLinesRef.current = [];
			setRunLines(lines);
		}
	};

	const queueRunEvent = (event: OpenDesignRunEvent): void => {
		logSequenceRef.current += 1;
		const line = describeRunEvent(event);
		const text = event.data.length <= RUN_EVENT_RAW_DATA_LIMIT ? event.data : `${event.data.slice(0, RUN_EVENT_RAW_DATA_LIMIT - 1)}…`;
		const entry: LogEntry = { key: logSequenceRef.current, event: { ...event, data: text } };
		pendingRunEventsRef.current = [...pendingRunEventsRef.current.slice(-(RUN_LOG_LIMIT - 1)), entry];
		if (line !== null)
			pendingRunLinesRef.current = appendRunLine(pendingRunLinesRef.current, {
				...line,
				sequence: ++lineSequenceRef.current,
			});
		if (runFrameRef.current === null)
			runFrameRef.current = requestAnimationFrame(() => flushRunEvents());
	};

	const followRun = async (
		client: OpenDesignGateway,
		started: OpenDesignRun,
		controller: AbortController,
		generation: number,
	): Promise<void> => {
		let current = started;
		const owns = (): boolean =>
			generation === generationRef.current && runAbortRef.current === controller && !controller.signal.aborted;
		while (owns()) {
			try {
				for await (const event of client.runEvents(current.id, controller.signal, runLastEventRef.current)) {
					if (!owns()) break;
					if (event.id !== undefined) {
						if (event.id === runLastEventRef.current) continue;
						runLastEventRef.current = event.id;
					}
					queueRunEvent(event);
				}
			} catch (error) {
				if (!owns() || controller.signal.aborted) return;
				setRunError(`Run connection interrupted: ${errorText(error)}`);
			}
			if (!owns()) return;
			try {
				const latest = await client.run(current.id, controller.signal);
				if (!owns()) return;
				current = latest;
				setCurrentRun(latest);
				if (TERMINAL_RUNS[latest.status] === true) {
					flushRunEvents();
					setRunPhase("idle");
					setRunNotice(`Run ${latest.status}.`);
					return;
				}
			} catch (error) {
				if (!owns() || controller.signal.aborted) return;
				setRunError(`Could not refresh the run: ${errorText(error)}`);
			}
			setRunPhase("reconnecting");
			setRunNotice("The stream ended; reconnecting while the daemon run is still active.");
			const wait = Promise.withResolvers<boolean>();
			const timer = window.setTimeout(() => wait.resolve(true), RUN_RECONNECT_DELAY_MS);
			const abort = (): void => {
				window.clearTimeout(timer);
				wait.resolve(false);
			};
			controller.signal.addEventListener("abort", abort, { once: true });
			if (!(await wait.promise)) return;
		}
	};

	const resumeRun = (client: OpenDesignGateway, activeRun: OpenDesignRun): void => {
		const generation = generationRef.current;
		runAbortRef.current?.abort();
		const controller = new AbortController();
		runAbortRef.current = controller;
		setRunPhase("reconnecting");
		setRunError(null);
		void followRun(client, activeRun, controller, generation).finally(() => {
			if (runAbortRef.current === controller) {
				runAbortRef.current = null;
				flushRunEvents();
			}
		});
	};

	const startRun = async (): Promise<void> => {
		const client = gateway;
		if (client === null || runPhase !== "idle" || runProjectId === "" || prompt.trim() === "") return;
		const generation = generationRef.current;
		const stagedPlugin = stagedPluginsRef.current.get(runProjectId);
		const requestKey = JSON.stringify([
			runProjectId,
			runSkillId,
			runSystemId,
			runAgentId,
			prompt.trim(),
			stagedPlugin?.id ?? "",
		]);
		const previousRequest = runRequestRef.current;
		const clientRequestId =
			previousRequest !== null && previousRequest.key === requestKey ? previousRequest.id : crypto.randomUUID();
		runRequestRef.current = { key: requestKey, id: clientRequestId };
		const input: OpenDesignRunInput = {
			projectId: runProjectId,
			skillId: runSkillId,
			designSystemId: runSystemId,
			agentId: runAgentId,
			prompt: prompt.trim(),
			clientRequestId,
			...(stagedPlugin === undefined ? {} : { pluginId: stagedPlugin.id }),
		};
		setRunPhase("starting");
		setCurrentRun(null);
		runLastEventRef.current = undefined;
		pendingRunEventsRef.current = [];
		pendingRunLinesRef.current = [];
		setRunEvents([]);
		setRunLines([]);
		setRunError(null);
		setRunNotice(null);
		const controller = new AbortController();
		runAbortRef.current?.abort();
		runAbortRef.current = controller;
		const owns = (): boolean =>
			generation === generationRef.current && runAbortRef.current === controller && !controller.signal.aborted;
		try {
			const started = await client.startRun(input, controller.signal);
			if (!owns()) {
				// The panel may have closed, switched gateways, or the user may have cancelled "starting" while the
				// POST was in flight. The daemon created the run; do not leave it orphaned.
				void client.cancelRun(started.id).catch(() => {});
				return;
			}
			// The daemon accepted this logical start: a later click is a new run, not a retry of this one.
			runRequestRef.current = null;
			stagedPluginsRef.current.delete(runProjectId);
			setCurrentRun(started);
			setRunPhase("streaming");
			await followRun(client, started, controller, generation);
		} catch (error) {
			if (!owns()) return;
			setRunPhase("idle");
			setRunError(
				`Run failed: ${errorText(error)}. Start again with the same settings to safely reuse the idempotency key.`,
			);
		} finally {
			if (generation === generationRef.current && runAbortRef.current === controller) {
				runAbortRef.current = null;
				flushRunEvents();
				if (runPhaseRef.current === "starting") setRunPhase("idle");
			}
		}
	};

	const cancelRun = async (): Promise<void> => {
		const client = gateway;
		const current = runRef.current;
		if (client === null || runCancelling) return;
		if (runPhaseRef.current === "starting") {
			const controller = runAbortRef.current;
			controller?.abort();
			if (runAbortRef.current === controller) runAbortRef.current = null;
			setRunPhase("idle");
			setRunNotice("Start cancelled; a late daemon run will be cancelled.");
			return;
		}
		if (current === null) return;
		const generation = generationRef.current;
		const controller = runAbortRef.current;
		setRunCancelling(true);
		setRunError(null);
		try {
			const cancelled = await client.cancelRun(current.id);
			if (generation !== generationRef.current) return;
			if (TERMINAL_RUNS[cancelled.status] === true) {
				controller?.abort();
				if (runAbortRef.current === controller) runAbortRef.current = null;
				setCurrentRun(cancelled);
				setRunPhase("idle");
				setRunNotice("Cancel accepted.");
			} else {
				setCurrentRun(cancelled);
				setRunPhase("reconnecting");
				setRunNotice("Cancel accepted; waiting for the daemon to reach a terminal state.");
			}
		} catch (error) {
			if (generation === generationRef.current) setRunError(`Cancel failed: ${errorText(error)}`);
		} finally {
			if (generation === generationRef.current) setRunCancelling(false);
		}
	};

	const applyPlugin = async (plugin: OpenDesignPlugin): Promise<void> => {
		const client = gateway;
		const projectId = pluginTargets[plugin.id] ?? "";
		if (
			client === null ||
			projectId === "" ||
			pluginBusy !== null ||
			!projects.some(project => project.id === projectId)
		)
			return;
		const generation = generationRef.current;
		setPluginBusy(plugin.id);
		setPluginError(null);
		setPluginNotice(null);
		try {
			await client.applyPlugin(projectId, plugin.id);
			if (generation !== generationRef.current) return;
			stagedPluginsRef.current.set(projectId, { id: plugin.id, name: plugin.name });
			const project = projects.find(entry => entry.id === projectId);
			setPluginNotice(
				`${plugin.name} will be applied to the next run${project === undefined ? "" : ` in ${project.name}`}.`,
			);
		} catch (error) {
			if (generation === generationRef.current) setPluginError(`Apply failed: ${errorText(error)}`);
		} finally {
			if (generation === generationRef.current) setPluginBusy(null);
		}
	};

	const onSectionKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
		const index = SECTIONS.findIndex(entry => entry.value === section);
		let next = index;
		if (event.key === "ArrowRight") next = (index + 1) % SECTIONS.length;
		else if (event.key === "ArrowLeft") next = (index - 1 + SECTIONS.length) % SECTIONS.length;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = SECTIONS.length - 1;
		else return;
		event.preventDefault();
		const value = SECTIONS[next].value;
		setSection(value);
		tabRefs.current[value]?.focus();
	};

	const connectionTone: Tone =
		props.relay !== null && !props.relay.connected
			? "err"
			: props.relay === null || connecting
				? "busy"
				: connectionError !== null || statusError !== null
					? "err"
					: status === null
						? "busy"
						: status.reachable
							? "ok"
							: "err";

	const connectionLabel =
		props.relay === null
			? "Waiting for relay"
			: !props.relay.connected
				? "Relay offline"
				: connecting
					? "Connecting…"
					: connectionError !== null
						? "Unavailable"
						: status === null
							? statusError !== null
								? "Status error"
								: "Checking…"
							: status.reachable
								? status.version !== undefined && status.version !== ""
									? `v${status.version.replace(/^v/, "")}`
									: "Connected"
								: "Daemon offline";

	const connectionTitle =
		status === null
			? "Open Design status not loaded"
			: `${status.reachable ? "Reachable" : "Unreachable"} · ${status.daemonUrl}${status.version === undefined ? "" : ` · v${status.version.replace(/^v/, "")}`}`;

	const projectList = [...projects].sort((a, b) => a.name.localeCompare(b.name));
	const selectedProject = projects.find(project => project.id === selectedProjectId) ?? null;

	const systemFilter = systemQuery.trim().toLowerCase();
	const visibleSystems = useMemo(
		() =>
			designSystems.filter(system => {
				if (systemFilter === "") return true;
				return `${system.name} ${system.category ?? ""} ${system.summary ?? ""}`
					.toLowerCase()
					.includes(systemFilter);
			}),
		[designSystems, systemFilter],
	);

	const skillFilter = skillQuery.trim().toLowerCase();
	const visibleSkills = useMemo(
		() =>
			skills.filter(skill => {
				if (skillFilter === "") return true;
				return `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(skillFilter);
			}),
		[skills, skillFilter],
	);

	const pluginFilter = pluginQuery.trim().toLowerCase();
	const visiblePlugins = useMemo(
		() =>
			plugins.filter(plugin => {
				if (pluginFilter === "") return true;
				return `${plugin.name} ${plugin.description ?? ""}`.toLowerCase().includes(pluginFilter);
			}),
		[plugins, pluginFilter],
	);

	const clipLocked = props.tab === null || gateway === null || clipBusy;
	const clipTarget = resolveTarget();
	// A disabled button that does not say why is the panel's most common dead end: a clip needs a tab,
	// a gateway and a destination, and each one is fixable from this card.
	const clipDisabledReason =
		props.tab === null
			? "Open a tab first."
			: gateway === null
				? "Connecting to omp…"
				: clipBusy
					? null
					: clipTarget !== null
						? null
						: targetKind === "new"
							? "Name the new project."
							: targetKind === "existing"
								? "Pick a project."
								: "Name the brand.";
	const runBusy = runPhase !== "idle";
	const runProjectValid = projectList.some(project => project.id === runProjectId);
	const selectedSkill = skills.find(skill => skill.id === runSkillId);
	const designSystemMissing = selectedSkill?.designSystemRequired === true && runSystemId === "";
	// An unavailable agent cannot run; the catalog is empty while it reloads, which correctly blocks a stale
	// selection in the window between a rebuilt gateway and its agent list.
	const runAgentValid = runAgentId === "" || agents.some(agent => agent.id === runAgentId && agent.available);
	const canStart =
		gateway !== null &&
		!runBusy &&
		!runCancelling &&
		runProjectValid &&
		runProjectId !== "" &&
		runAgentValid &&
		prompt.trim() !== "" &&
		!designSystemMissing;
	const actionsBusy = projectAction !== null || exportingFormat !== null;
	const tabTitle = props.tab === null ? "No tab attached" : props.tab.title.trim() || props.tab.url;

	const renderCreate = (): ReactNode => (
		<>
			<section className="od-card" aria-labelledby={`${base}-clip-title`}>
				<div className="od-card-head">
					<h2 className="od-card-title" id={`${base}-clip-title`}>
						Clip this page
					</h2>
					<span className="od-card-sub">Capture the page into a project</span>
				</div>
				<div className="od-tabinfo">
					<span className="od-tab-title" title={tabTitle}>
						{tabTitle}
					</span>
					<span className="od-tab-url" title={props.tab?.url}>
						{props.tab?.url ?? "Open a page in this window to clip it."}
					</span>
				</div>
				<div className="od-options">
					<label className="od-check">
						<input
							type="checkbox"
							checked={includeSelection}
							disabled={clipLocked}
							onChange={event => setIncludeSelection(event.target.checked)}
						/>
						<span>Include picked element</span>
					</label>
					<label className="od-check">
						<input
							type="checkbox"
							checked={includeScreenshot}
							disabled={clipLocked}
							onChange={event => setIncludeScreenshot(event.target.checked)}
						/>
						<span>Include screenshot</span>
					</label>
				</div>
				<fieldset className="od-fieldset" disabled={clipLocked}>
					<legend className="pn-form-label">Destination</legend>
					<label className="od-radio">
						<input
							type="radio"
							name={`${base}-clip-target`}
							checked={targetKind === "new"}
							onChange={() => setTargetKind("new")}
						/>
						<span>New project</span>
					</label>
					{targetKind === "new" && (
						<div className="pn-form-row od-indent">
							<label className="pn-form-label" htmlFor={`${base}-new-project`}>
								Project name
							</label>
							<input
								id={`${base}-new-project`}
								className="pn-field"
								value={newProjectName}
								placeholder="Landing page concept"
								autoComplete="off"
								spellCheck={false}
								onChange={event => setNewProjectName(event.target.value)}
							/>
						</div>
					)}
					<label className="od-radio">
						<input
							type="radio"
							name={`${base}-clip-target`}
							checked={targetKind === "existing"}
							onChange={() => setTargetKind("existing")}
						/>
						<span>Existing project</span>
					</label>
					{targetKind === "existing" && (
						<div className="pn-form-row od-indent">
							<label className="pn-form-label" htmlFor={`${base}-existing-project`}>
								Project
							</label>
							<select
								id={`${base}-existing-project`}
								className="pn-field"
								value={projectList.some(project => project.id === existingProjectId) ? existingProjectId : ""}
								disabled={projectList.length === 0}
								onChange={event => setExistingProjectId(event.target.value)}
							>
								<option value="">
									{projectList.length === 0
										? catalogError === null
											? "No projects yet"
											: "Projects did not load"
										: "Choose a project"}
								</option>
								{projectList.map(project => (
									<option key={project.id} value={project.id}>
										{project.name}
									</option>
								))}
							</select>
						</div>
					)}
					<label className="od-radio">
						<input
							type="radio"
							name={`${base}-clip-target`}
							checked={targetKind === "brand"}
							onChange={() => setTargetKind("brand")}
						/>
						<span>Brand extraction</span>
					</label>
					{targetKind === "brand" && (
						<div className="pn-form-row od-indent">
							<label className="pn-form-label" htmlFor={`${base}-brand-name`}>
								Brand name
							</label>
							<input
								id={`${base}-brand-name`}
								className="pn-field"
								value={brandName}
								placeholder="Acme"
								autoComplete="off"
								spellCheck={false}
								onChange={event => setBrandName(event.target.value)}
							/>
						</div>
					)}
				</fieldset>
				<div className="od-actions">
					<button
						type="button"
						className="sh-btn sh-btn-primary pn-btn"
						disabled={clipLocked || clipTarget === null}
						aria-busy={clipBusy}
						onClick={() => void clipPage()}
					>
						{clipBusy ? (
							<>
								<span className="od-spinner" aria-hidden="true" />
								Clipping…
							</>
						) : (
							"Clip this page"
						)}
					</button>
					{clipDisabledReason !== null && <span className="od-hint">{clipDisabledReason}</span>}
				</div>
				{catalogLoading && <Loading label="Loading Open Design projects…" />}
				{clipError !== null && <Notice tone="error">{clipError}</Notice>}
				{clipNotice !== null && <Notice tone="info">{clipNotice}</Notice>}
			</section>

			<section className="od-card" aria-labelledby={`${base}-run-title`}>
				<div className="od-card-head">
					<h2 className="od-card-title" id={`${base}-run-title`}>
						Quick design run
					</h2>
					<span className="od-card-sub">Start a run in an existing project</span>
				</div>
				<div className="od-form">
					<div className="pn-form-row">
						<label className="pn-form-label" htmlFor={`${base}-run-project`}>
							Project
						</label>
						<select
							id={`${base}-run-project`}
							className="pn-field"
							value={runProjectValid ? runProjectId : ""}
							required
							disabled={runBusy || projectList.length === 0}
							onChange={event => setRunProjectId(event.target.value)}
						>
							<option value="">{projectList.length === 0 ? "No projects yet" : "Choose a project"}</option>
							{projectList.map(project => (
								<option key={project.id} value={project.id}>
									{project.name}
								</option>
							))}
						</select>
					</div>
					<div className="od-grid">
						<div className="pn-form-row">
							<label className="pn-form-label" htmlFor={`${base}-run-skill`}>
								Skill
							</label>
							<select
								id={`${base}-run-skill`}
								className="pn-field"
								value={runSkillId}
								disabled={runBusy}
								onChange={event => setRunSkillId(event.target.value)}
							>
								<option value="">No skill</option>
								{skills.map(skill => (
									<option key={skill.id} value={skill.id}>
										{skill.name}
										{skill.designSystemRequired === true ? " (design system required)" : ""}
									</option>
								))}
							</select>
						</div>
						<div className="pn-form-row">
							<label className="pn-form-label" htmlFor={`${base}-run-system`}>
								Design system
							</label>
							<select
								id={`${base}-run-system`}
								className="pn-field"
								value={runSystemId}
								disabled={runBusy}
								onChange={event => setRunSystemId(event.target.value)}
							>
								<option value="">No design system</option>
								{designSystems.map(system => (
									<option key={system.id} value={system.id}>
										{system.name}
									</option>
								))}
							</select>
							{designSystemMissing && (
								<span className="od-hint">Choose a design system for this skill before starting.</span>
							)}
						</div>
						<div className="pn-form-row">
							<label className="pn-form-label" htmlFor={`${base}-run-agent`}>
								Agent
							</label>
							<select
								id={`${base}-run-agent`}
								className="pn-field"
								value={runAgentId}
								disabled={runBusy}
								onChange={event => setRunAgentId(event.target.value)}
							>
								<option value="">Default agent</option>
								{agents.map(agent => (
									<option key={agent.id} value={agent.id} disabled={!agent.available}>
										{agent.available
											? agent.name
											: `${agent.name} — unavailable${agent.unavailableReason === undefined ? "" : `: ${agent.unavailableReason}`}`}
									</option>
								))}
							</select>
						</div>
					</div>
					<div className="pn-form-row">
						<label className="pn-form-label" htmlFor={`${base}-run-prompt`}>
							Prompt
						</label>
						<textarea
							id={`${base}-run-prompt`}
							className="pn-field od-prompt"
							rows={4}
							value={prompt}
							required
							placeholder="Design a pricing page that feels like the existing site…"
							disabled={runBusy}
							onChange={event => setPrompt(event.target.value)}
						/>
					</div>
					<div className="od-actions">
						<button
							type="button"
							className="sh-btn sh-btn-primary pn-btn"
							disabled={!canStart}
							aria-busy={runPhase === "starting"}
							onClick={() => void startRun()}
						>
							{runPhase === "starting" ? (
								<>
									<span className="od-spinner" aria-hidden="true" />
									Starting…
								</>
							) : (
								<>
									<Play size={13} aria-hidden="true" />
									Start run
								</>
							)}
						</button>
						{runPhase !== "idle" && (
							<button
								type="button"
								className="sh-btn sh-btn-stop pn-btn"
								disabled={runCancelling}
								aria-busy={runCancelling}
								onClick={() => void cancelRun()}
							>
								<Square size={12} aria-hidden="true" />
								{runCancelling ? "Cancelling…" : runPhase === "starting" ? "Cancel start" : "Cancel run"}
							</button>
						)}
					</div>
					{run !== null && (
						<div className="od-run-status">
							<span>
								Run <span className="pn-mono">{run.id}</span>
							</span>
							<span className="od-badge">{run.status}</span>
							{runPhase !== "idle" && <span className="od-run-phase">{runPhase}</span>}
						</div>
					)}
					{runError !== null && <Notice tone="error">{runError}</Notice>}
					{runNotice !== null && <Notice tone="info">{runNotice}</Notice>}
					<div className="od-log-head">
						<span>Run log</span>
						<span className="od-log-tools">
							<span className="od-log-count">
								{runRaw ? `${runEvents.length} raw events` : `${runLines.length} lines`}
								{(runRaw ? runEvents.length : runLines.length) === RUN_LOG_LIMIT ? "+" : ""}
							</span>
							<button
								type="button"
								className="od-log-toggle"
								aria-pressed={runRaw}
								onClick={() => setRunRaw(raw => !raw)}
							>
								{runRaw ? "Human" : "Raw"}
							</button>
						</span>
					</div>
					{runRaw ? (
						runEvents.length === 0 ? (
							<EmptyState
								title={runPhase === "idle" ? "No run yet" : "Waiting for events…"}
								hint="Events appear here as the run streams."
							/>
						) : (
							<ol className="od-log" role="log" aria-live="off" aria-label="Raw Open Design run events">
								{runEvents.map(entry => (
									<li key={entry.key} className="od-log-row">
										<span className="od-log-event">{entry.event.event}</span>
										<span className="od-log-data">{entry.event.data}</span>
									</li>
								))}
							</ol>
						)
					) : runLines.length === 0 ? (
						<EmptyState
							title={
								runEvents.length === 0
									? runPhase === "idle"
										? "No run yet"
										: "Waiting for events…"
									: "No readable events"
							}
							hint={
								runEvents.length === 0
									? "Events appear here as the run streams."
									: "Switch to Raw to inspect every frame."
							}
						/>
					) : (
						<ol className="od-log" role="log" aria-live="off" aria-label="Readable Open Design run log">
						{runLines.map((line, index) => (
							<li key={line.sequence ?? `${index}:${line.kind}`} className="od-log-row">
									<span className={`od-log-kind od-log-kind--${line.kind}`}>{line.kind}</span>
									<span className="od-log-data">{line.text}</span>
								</li>
							))}
						</ol>
					)}
				</div>
			</section>
		</>
	);

	const renderProjects = (): ReactNode => (
		<>
			{projectError !== null && <Notice tone="error">{projectError}</Notice>}
			{projectNotice !== null && <Notice tone="info">{projectNotice}</Notice>}
			<section className="od-card" aria-labelledby={`${base}-projects-title`}>
				<div className="od-card-head">
					<h2 className="od-card-title" id={`${base}-projects-title`}>
						Projects
					</h2>
					<div className="od-card-tools">
						<span className="od-card-sub">{projects.length} total</span>
						<button
							type="button"
							className="pn-icon-btn"
							aria-label="Refresh projects"
							title="Refresh projects"
							aria-busy={projectAction === "refresh"}
							disabled={gateway === null || projectAction !== null}
							onClick={() => void refreshProjectList()}
						>
							<RefreshCw size={14} aria-hidden="true" />
						</button>
					</div>
				</div>
				{catalogLoading && projects.length === 0 ? (
					<Loading label="Loading projects…" />
				) : projects.length === 0 ? (
					catalogError === null ? (
						<EmptyState title="No projects yet" hint="Clip a page into a new project to get started." />
					) : (
						<EmptyState title="Projects did not load" hint="Use Retry above to try the catalog again." />
					)
				) : (
					<ul className="od-list">
						{projectList.map(project => {
							const updated = updatedAtLabel(project.updatedAt);
							return (
								<li key={project.id}>
									<button
										type="button"
										className="od-list-btn"
										aria-pressed={project.id === selectedProjectId}
										onClick={() => chooseProject(project.id)}
									>
										<span className="od-item-name">
											<span className="od-item-title">{project.name}</span>
											{updated !== null && <span className="od-item-date">{updated}</span>}
										</span>
										{project.summary !== undefined && <span className="od-item-meta">{project.summary}</span>}
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</section>

			{selectedProject !== null && (
				<section className="od-card" aria-labelledby={`${base}-project-title`}>
					<div className="od-card-head">
						<h2 className="od-card-title" id={`${base}-project-title`}>
							{selectedProject.name}
						</h2>
						{selectedProject.summary !== undefined && (
							<span className="od-card-sub" title={selectedProject.summary}>
								{selectedProject.summary}
							</span>
						)}
						<button
							type="button"
							className="pn-icon-btn"
							aria-label="Reload preview"
							title="Reload preview"
							disabled={previewBusy}
							onClick={() => chooseProject(selectedProject.id)}
						>
							<RefreshCw size={14} aria-hidden="true" />
						</button>
					</div>
					<div className="od-actions">
						<button
							type="button"
							className="sh-btn pn-btn pn-btn--small"
							disabled={actionsBusy}
							aria-busy={projectAction === `duplicate:${selectedProject.id}`}
							onClick={() => void duplicateProject(selectedProject)}
						>
							<Copy size={13} aria-hidden="true" />
							{projectAction === `duplicate:${selectedProject.id}` ? "Duplicating…" : "Duplicate"}
						</button>
						<button
							type="button"
							className="sh-btn pn-btn pn-btn--small od-danger"
							disabled={actionsBusy}
							aria-busy={projectAction === `delete:${selectedProject.id}`}
							onClick={() => void deleteProject(selectedProject)}
						>
							<Trash2 size={13} aria-hidden="true" />
							{projectAction === `delete:${selectedProject.id}` ? "Deleting…" : "Delete"}
						</button>
					</div>
					{previewError !== null && <Notice tone="error">{previewError}</Notice>}
					<div className="od-preview-wrap">
						{previewBusy && preview === null ? (
							<Loading label="Loading preview…" />
						) : preview === null ? (
							<div className="od-preview-empty">
								<EmptyState title="No preview loaded" />
								<button
									type="button"
									className="sh-btn pn-btn pn-btn--small"
									onClick={() => chooseProject(selectedProject.id)}
								>
									Load preview
								</button>
							</div>
						) : preview.url !== undefined ? (
							<iframe
								key={`${selectedProject.id}:${preview.url}`}
								className="od-preview"
								title={`Preview of ${selectedProject.name}`}
								sandbox="allow-scripts"
								referrerPolicy="no-referrer"
								src={preview.url}
							/>
						) : preview.html !== undefined ? (
							<iframe
								key={selectedProject.id}
								className="od-preview"
								title={`Preview of ${selectedProject.name}`}
								sandbox="allow-scripts"
								referrerPolicy="no-referrer"
								srcDoc={preview.html}
							/>
						) : preview.blob !== undefined ? (
							previewUrl === null || previewUrl.blob !== preview.blob ? (
								<Loading label="Preparing preview…" />
							) : (
								<iframe
									key={`${selectedProject.id}:${previewUrl.url}`}
									className="od-preview"
									title={`Preview of ${selectedProject.name}`}
									sandbox="allow-scripts"
									referrerPolicy="no-referrer"
									src={previewUrl.url}
								/>
							)
						) : (
							<EmptyState
								title="No preview available"
								hint={preview.contentType === "" ? undefined : `This preview is ${preview.contentType}.`}
							/>
						)}
					</div>
					<div className="od-export">
						<div className="od-card-head">
							<h3 className="od-card-title">
								<Download size={13} aria-hidden="true" />
								Export
							</h3>
						</div>
						<div className="od-exports">
							{EXPORTS.map(entry => (
								<button
									key={entry.format}
									type="button"
									className="sh-btn pn-btn pn-btn--small"
									disabled={actionsBusy}
									aria-busy={exportingFormat === entry.format}
									onClick={() => void downloadExport(selectedProject, entry.format)}
								>
									{exportingFormat === entry.format ? (
										<>
											<span className="od-spinner" aria-hidden="true" />
											{entry.label}
										</>
									) : (
										entry.label
									)}
								</button>
							))}
						</div>
					</div>
				</section>
			)}
		</>
	);

	const renderLibrary = (): ReactNode => (
		<>
			{pluginError !== null && <Notice tone="error">{pluginError}</Notice>}
			{pluginNotice !== null && <Notice tone="ok">{pluginNotice}</Notice>}
			<div className="od-lib-tabs" role="group" aria-label="Library collection">
				{LIBRARY_TABS.map(entry => (
					<button
						key={entry.value}
						type="button"
						className="od-lib-tab"
						aria-pressed={libraryTab === entry.value}
						onClick={() => setLibraryTab(entry.value)}
					>
						{entry.label}
					</button>
				))}
			</div>

			{libraryTab === "systems" && (
				<section className="od-card" aria-labelledby={`${base}-systems-title`}>
					<div className="od-card-head">
						<h2 className="od-card-title" id={`${base}-systems-title`}>
							Design systems
						</h2>
						<span className="od-card-sub">
							{visibleSystems.length} of {designSystems.length}
						</span>
					</div>
					<div className="od-search">
						<Search size={13} aria-hidden="true" />
						<input
							type="search"
							className="pn-field"
							placeholder="Search design systems"
							aria-label="Search design systems"
							value={systemQuery}
							onChange={event => setSystemQuery(event.target.value)}
						/>
					</div>
					{catalogLoading ? (
						<Loading label="Loading design systems…" />
					) : designSystems.length === 0 ? (
						catalogError === null ? (
							<EmptyState title="No design systems" hint="Import one in Open Design to see it here." />
						) : (
							<EmptyState title="Design systems did not load" hint="Use Retry above to try the catalog again." />
						)
					) : visibleSystems.length === 0 ? (
						<EmptyState title="No matches" hint="Try a different search." />
					) : (
						<ul className="od-cards">
							{visibleSystems.map(system => {
								const swatches = colorSwatches(system.swatches);
								return (
									<li key={system.id} className="od-item">
										<div className="od-item-head">
											<span className="od-item-title">{system.name}</span>
											{system.category !== undefined && <span className="od-badge">{system.category}</span>}
										</div>
										{system.summary !== undefined && <p className="od-copy">{system.summary}</p>}
										{swatches.length > 0 && (
											<div className="od-swatches" aria-label={`${system.name} colors`}>
												{swatches.map(swatch => (
													<span
														key={swatch}
														className="od-swatch"
														style={{ background: swatch }}
														title={swatch}
														aria-label={swatch}
														role="img"
													/>
												))}
											</div>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}

			{libraryTab === "skills" && (
				<section className="od-card" aria-labelledby={`${base}-skills-title`}>
					<div className="od-card-head">
						<h2 className="od-card-title" id={`${base}-skills-title`}>
							Skills
						</h2>
						<span className="od-card-sub">
							{visibleSkills.length} of {skills.length}
						</span>
					</div>
					<div className="od-search">
						<Search size={13} aria-hidden="true" />
						<input
							type="search"
							className="pn-field"
							placeholder="Search skills"
							aria-label="Search skills"
							value={skillQuery}
							onChange={event => setSkillQuery(event.target.value)}
						/>
					</div>
					{catalogLoading ? (
						<Loading label="Loading skills…" />
					) : skills.length === 0 ? (
						catalogError === null ? (
							<EmptyState title="No skills" hint="Skills installed in Open Design appear here." />
						) : (
							<EmptyState title="Skills did not load" hint="Use Retry above to try the catalog again." />
						)
					) : visibleSkills.length === 0 ? (
						<EmptyState title="No matches" hint="Try a different search." />
					) : (
						<ul className="od-cards">
							{visibleSkills.map(skill => (
								<li key={skill.id} className="od-item">
									<div className="od-item-head">
										<span className="od-item-title">{skill.name}</span>
										{skill.designSystemRequired === true && (
											<span className="od-badge od-badge--warn">Requires design system</span>
										)}
									</div>
									{skill.description !== undefined && <p className="od-copy">{skill.description}</p>}
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{libraryTab === "plugins" && (
				<section className="od-card" aria-labelledby={`${base}-plugins-title`}>
					<div className="od-card-head">
						<h2 className="od-card-title" id={`${base}-plugins-title`}>
							Plugins
						</h2>
						<span className="od-card-sub">
							{visiblePlugins.length} of {plugins.length}
						</span>
					</div>
					<div className="od-search">
						<Search size={13} aria-hidden="true" />
						<input
							type="search"
							className="pn-field"
							placeholder="Search plugins"
							aria-label="Search plugins"
							value={pluginQuery}
							onChange={event => setPluginQuery(event.target.value)}
						/>
					</div>
					{catalogLoading ? (
						<Loading label="Loading plugins…" />
					) : plugins.length === 0 ? (
						catalogError === null ? (
							<EmptyState title="No plugins" hint="Plugins installed in Open Design appear here." />
						) : (
							<EmptyState title="Plugins did not load" hint="Use Retry above to try the catalog again." />
						)
					) : visiblePlugins.length === 0 ? (
						<EmptyState title="No matches" hint="Try a different search." />
					) : (
						<ul className="od-cards">
							{visiblePlugins.map(plugin => {
								const targetProjectId = pluginTargets[plugin.id] ?? "";
								const hasTarget = projectList.some(project => project.id === targetProjectId);
								return (
									<li key={plugin.id} className="od-item">
										<div className="od-item-head">
											<span className="od-item-title">
												{plugin.name}
												{plugin.version !== undefined && (
													<span className="od-item-version"> v{plugin.version}</span>
												)}
											</span>
										</div>
										{plugin.description !== undefined && <p className="od-copy">{plugin.description}</p>}
										<p className="od-plugin-note">Applied to the selected project’s next run.</p>
										<div className="od-plugin-form">
											<select
												className="pn-field"
												aria-label={`Project for ${plugin.name}`}
												value={hasTarget ? targetProjectId : ""}
												disabled={projectList.length === 0 || pluginBusy !== null}
												onChange={event =>
													setPluginTargets(current => ({
														...current,
														[plugin.id]: event.target.value,
													}))
												}
											>
												<option value="">
													{projectList.length === 0 ? "No projects yet" : "Choose a project"}
												</option>
												{projectList.map(project => (
													<option key={project.id} value={project.id}>
														{project.name}
													</option>
												))}
											</select>
											<button
												type="button"
												className="sh-btn pn-btn pn-btn--small"
												disabled={gateway === null || pluginBusy !== null || !hasTarget}
												aria-busy={pluginBusy === plugin.id}
												onClick={() => void applyPlugin(plugin)}
											>
												{pluginBusy === plugin.id ? "Applying…" : "Apply on next run"}
											</button>
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</section>
			)}
		</>
	);

	return (
		<div className="od-panel">
			<header className="od-top">
				<button type="button" className="od-back" aria-label="Back to chat" onClick={props.onClose}>
					<ArrowLeft size={15} aria-hidden="true" />
					<span>Chat</span>
				</button>
				<div className="od-heading">
					<Wand2 size={16} aria-hidden="true" />
					<span>Open Design</span>
				</div>
				<div className={`od-conn od-conn--${connectionTone}`} title={connectionTitle}>
					<span className={`od-dot od-dot--${connectionTone}`} aria-hidden="true" />
					<span className="od-conn-text" role="status" aria-live="polite">
						{connectionLabel}
					</span>
				</div>
				<button
					type="button"
					className="pn-icon-btn od-retry"
					aria-label="Retry Open Design connection"
					title="Retry connection"
					disabled={connecting || runBusy || clipBusy}
					onClick={retry}
				>
					<RefreshCw size={14} aria-hidden="true" />
				</button>
			</header>

			<div className="od-banners">
				{props.relay === null && (
					<div className="od-banner od-banner--info" role="status">
						Waiting for the omp relay to report its status…
					</div>
				)}
				{props.relay !== null && !props.relay.connected && (
					<div className="od-banner od-banner--warn" role="status">
						<AlertTriangle size={14} className="od-banner-icon" aria-hidden="true" />
						<div className="od-banner-copy">
							<strong>Relay disconnected.</strong>
							<span>
								Reconnect from Settings → Connection, or run <code>omp browser-relay install</code>.
							</span>
							{props.relay.hostError !== undefined && (
								<span className="od-banner-detail">{props.relay.hostError}</span>
							)}
						</div>
					</div>
				)}
				{connectionError !== null && (
					<ErrorBanner title="Open Design could not connect." detail={connectionError} onRetry={retry} />
				)}
				{statusError !== null && (
					<ErrorBanner title="Open Design status is unavailable." detail={statusError} onRetry={retry} />
				)}
				{status !== null && !status.reachable && (
					<div className="od-banner od-banner--warn" role="alert">
						<AlertTriangle size={14} className="od-banner-icon" aria-hidden="true" />
						<div className="od-banner-copy">
							<strong>Open Design daemon is unreachable or refused authorization.</strong>
							<span>
								Daemon: <code>{status.daemonUrl}</code>
							</span>
							<span>
								Start the OD daemon and set its URL with <code>openDesign.daemonUrl</code> (or{" "}
								<code>OD_DAEMON_URL</code>); if it requires a token, set <code>openDesign.apiToken</code> (or{" "}
								<code>OD_API_TOKEN</code>), then Retry.
							</span>
						</div>
					</div>
				)}
				{catalogError !== null && (
					<ErrorBanner title="Some Open Design data did not load." detail={catalogError} onRetry={retry} />
				)}
			</div>

			<nav className="od-tabs" role="tablist" aria-label="Open Design views">
				{SECTIONS.map(entry => (
					<button
						key={entry.value}
						ref={element => {
							tabRefs.current[entry.value] = element;
						}}
						type="button"
						role="tab"
						id={`${base}-tab-${entry.value}`}
						aria-selected={section === entry.value}
						aria-controls={`${base}-panel-${entry.value}`}
						tabIndex={section === entry.value ? 0 : -1}
						className="od-tab"
						onClick={() => setSection(entry.value)}
						onKeyDown={onSectionKeyDown}
					>
						{entry.label}
					</button>
				))}
			</nav>

			<div className="od-body">
				<div
					className="od-panel-section"
					id={`${base}-panel-create`}
					role="tabpanel"
					aria-labelledby={`${base}-tab-create`}
					hidden={section !== "create"}
				>
					{section === "create" && renderCreate()}
				</div>
				<div
					className="od-panel-section"
					id={`${base}-panel-projects`}
					role="tabpanel"
					aria-labelledby={`${base}-tab-projects`}
					hidden={section !== "projects"}
				>
					{section === "projects" && renderProjects()}
				</div>
				<div
					className="od-panel-section"
					id={`${base}-panel-library`}
					role="tabpanel"
					aria-labelledby={`${base}-tab-library`}
					hidden={section !== "library"}
				>
					{section === "library" && renderLibrary()}
				</div>
			</div>
		</div>
	);
}
