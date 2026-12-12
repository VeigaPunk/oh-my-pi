/** The Open Design view of the side panel: clip the page, run designs, browse projects and the library. */
import "./open-design.css";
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
import { appendRunLine, describeRunEvent, type RunEventLine } from "./open-design-run-events";
import type { WorkerClient } from "./worker-client";

type Section = "create" | "projects" | "library";
type LibraryTab = "systems" | "skills" | "plugins";
type RunPhase = "idle" | "starting" | "streaming";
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
const OBJECT_URL_TTL_MS = 10 * 60_000;
/** Only plain CSS colors reach a swatch's `background`; names, functions and hex are enough. */
const COLOR = /^(?:#[\da-f]{3,8}|(?:rgb|hsl)a?\([^)]*\)|[a-z]+)$/i;

interface LogEntry {
	key: number;
	event: OpenDesignRunEvent;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function colorSwatches(values: readonly string[]): string[] {
	const seen = new Set<string>();
	for (const value of values) {
		const color = value.trim();
		if (COLOR.test(color)) seen.add(color);
	}
	return [...seen];
}

function updatedAtLabel(value: string | number | undefined): string | null {
	if (value === undefined) return null;
	const at = typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
	if (Number.isNaN(at.getTime())) return null;
	return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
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
	const runAbortRef = useRef<AbortController | null>(null);
	const logSequenceRef = useRef(0);
	const previewRequestRef = useRef(0);
	const previewTimerRef = useRef<number | null>(null);
	/** The project on screen, kept across a rebuilt gateway so its preview can be re-minted (a rebuilt gateway means a new bearer, which revoked the old scope). */
	const selectedProjectRef = useRef<string | null>(null);
	/** The idempotency key of the clip in flight, reused while a retry clips the same capture into the same new project. */
	const clipRequestRef = useRef<{ key: string; id: string } | null>(null);
	/** Plugin chosen for a project (project id → plugin id), sent with that project's next accepted run. */
	const stagedPluginsRef = useRef(new Map<string, string>());
	const createGatewayRef = useRef(props.createGateway);
	const objectUrlsRef = useRef(new Map<number, string>());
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
		runAbortRef.current?.abort();
		runAbortRef.current = null;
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
		setRunPhase("idle");
		setRun(null);
		setRunEvents([]);
		setRunLines([]);
		setRunError(null);
		setRunNotice(null);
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
		// A plugin staged for a project is a promise about the next run on this connection; a rebuilt gateway is
		// a new one, and the project list on screen is about to be reloaded anyway.
		stagedPluginsRef.current.clear();
		clipRequestRef.current = null;

		if (!props.worker.connected || !relayConnected) {
			setConnecting(false);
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
					client.status(),
					client.projects(),
					client.designSystems(),
					client.skills(),
					client.agents(),
					client.plugins(),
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
				if (agentsResult.status === "fulfilled") setAgents(agentsResult.value);
				else failures.push(`agents — ${errorText(agentsResult.reason)}`);
				if (pluginsResult.status === "fulfilled") setPlugins(pluginsResult.value);
				else failures.push(`plugins — ${errorText(pluginsResult.reason)}`);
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
		};
	}, [props.worker, relayConnected, attempt, workerGeneration]);

	// Closing the panel ends its work: nothing that lands later may mint, stream, fetch or clip. The tab is read
	// through a ref, so the pick cancelled is the one on screen when the panel closes, not when it opened.
	const closeTabRef = useRef(props.tab);
	const closeWorkerRef = useRef(props.worker);
	useEffect(() => {
		closeTabRef.current = props.tab;
		closeWorkerRef.current = props.worker;
	});
	useEffect(() => {
		return () => {
			generationRef.current++;
			previewRequestRef.current++;
			selectedProjectRef.current = null;
			runAbortRef.current?.abort();
			runAbortRef.current = null;
			if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
			previewTimerRef.current = null;
			const tabId = closeTabRef.current?.tabId;
			// A pick still up in the page would otherwise complete on the next click and clip into a closed panel.
			if (tabId !== undefined) void closeWorkerRef.current.request("cancelCapture", { tabId }).catch(() => {});
			for (const [timer, url] of objectUrlsRef.current) {
				window.clearTimeout(timer);
				URL.revokeObjectURL(url);
			}
			objectUrlsRef.current.clear();
		};
	}, []);

	// A rebuilt gateway holds a new bearer, and the relay revoked every scope the old one minted: the preview on
	// screen is dead the moment `gateway` changes, so mint a fresh one for the project that was open.
	const gatewayRef = useRef<OpenDesignGateway | null>(null);
	useEffect(() => {
		const previous = gatewayRef.current;
		gatewayRef.current = gateway;
		const projectId = selectedProjectRef.current;
		if (gateway === null || projectId === null || gateway === previous) return;
		chooseProject(projectId, gateway);
		// `chooseProject` reads refs and the gateway it is handed; only a changed gateway may re-mint.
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

	const retry = (): void => setAttempt(value => value + 1);

	const reloadProjects = async (client: OpenDesignGateway): Promise<readonly OpenDesignProject[] | null> => {
		const generation = generationRef.current;
		try {
			const list = await client.projects();
			if (generation !== generationRef.current) return null;
			setProjects(list);
			return list;
		} catch (error) {
			if (generation === generationRef.current) setProjectError(errorText(error));
			return null;
		}
	};

	const chooseProject = (projectId: string, client: OpenDesignGateway | null = gateway): void => {
		selectedProjectRef.current = projectId;
		setSelectedProjectId(projectId);
		setProjectError(null);
		setPreview(null);
		setPreviewError(null);
		if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
		previewTimerRef.current = null;
		if (client === null) return;
		const generation = generationRef.current;
		const request = ++previewRequestRef.current;
		setPreviewBusy(true);
		client
			.preview(projectId)
			.then(
				next => {
					if (generation !== generationRef.current || request !== previewRequestRef.current) return;
					// The relay's clock is the only one that knows when the scope dies; this one only knows how long it
					// has been alive. Renew from the latter, inside the former's window.
					const receivedAt = Date.now();
					setPreview(next);
					if (next.url !== undefined && next.expiresAt !== undefined) {
						previewTimerRef.current = window.setTimeout(
							() => {
								previewTimerRef.current = null;
								chooseProject(projectId, client);
							},
							previewRemintDelayMs(next.expiresAt, receivedAt),
						);
					}
				},
				(error: unknown) => {
					if (generation !== generationRef.current || request !== previewRequestRef.current) return;
					setPreviewError(errorText(error));
				},
			)
			.finally(() => {
				if (generation === generationRef.current && request === previewRequestRef.current) setPreviewBusy(false);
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
			if (selectedProjectId !== null && !list.some(project => project.id === selectedProjectId)) {
				previewRequestRef.current++;
				if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
				previewTimerRef.current = null;
				setSelectedProjectId(null);
				setPreview(null);
				setPreviewError(null);
			}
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
			const copy = await client.duplicateProject(project.id);
			if (generation !== generationRef.current) return;
			const list = await reloadProjects(client);
			if (generation !== generationRef.current || list === null) return;
			if (list.some(entry => entry.id === copy.id)) chooseProject(copy.id);
			setProjectNotice(`Duplicated “${project.name}”.`);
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
			await client.deleteProject(project.id);
			if (generation !== generationRef.current) return;
			if (selectedProjectId === project.id) {
				previewRequestRef.current++;
				if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
				previewTimerRef.current = null;
				setSelectedProjectId(null);
				setPreview(null);
				setPreviewError(null);
			}
			await reloadProjects(client);
			if (generation !== generationRef.current) return;
			setProjectNotice(`Deleted “${project.name}”.`);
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
			const download = await client.exportProject(project.id, format);
			if (generation !== generationRef.current) return;
			const url = URL.createObjectURL(download.blob);
			let timer = 0;
			timer = window.setTimeout(() => {
				objectUrlsRef.current.delete(timer);
				URL.revokeObjectURL(url);
			}, OBJECT_URL_TTL_MS);
			objectUrlsRef.current.set(timer, url);
			try {
				await chrome.downloads.download({ url, filename: download.filename, saveAs: true });
				if (generation === generationRef.current) setProjectNotice(`Saving ${download.filename}.`);
			} catch (error) {
				window.clearTimeout(timer);
				objectUrlsRef.current.delete(timer);
				URL.revokeObjectURL(url);
				throw error;
			}
		} catch (error) {
			if (generation === generationRef.current) setProjectError(`Export failed: ${errorText(error)}`);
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
		setClipBusy(true);
		setClipError(null);
		setClipNotice(null);
		try {
			const page = await props.worker.request("clipPage", {
				tabId: tab.tabId,
				selection: includeSelection,
				screenshot: includeScreenshot,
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
			await client.clip({
				url: page.url,
				title: page.title,
				html: page.html,
				selectionHtml: page.selectionHtml,
				screenshotPng: page.screenshotPng,
				target,
				clientRequestId,
			});
			// The clip landed: a later clip is a new capture, never a duplicate of this one.
			clipRequestRef.current = null;
			if (generation !== generationRef.current) return;
			setClipNotice("Sent to Open Design.");
			try {
				const list = await client.projects();
				if (generation === generationRef.current) setProjects(list);
			} catch {
				// The clip itself succeeded; the next refresh can pick up the new project.
			}
		} catch (error) {
			if (generation === generationRef.current) setClipError(`Clip failed: ${errorText(error)}`);
		} finally {
			if (generation === generationRef.current) setClipBusy(false);
		}
	};

	const startRun = async (): Promise<void> => {
		const client = gateway;
		if (client === null || runPhase !== "idle" || runProjectId === "" || prompt.trim() === "") return;
		const generation = generationRef.current;
		const stagedPluginId = stagedPluginsRef.current.get(runProjectId);
		const input: OpenDesignRunInput = {
			projectId: runProjectId,
			skillId: runSkillId,
			designSystemId: runSystemId,
			agentId: runAgentId,
			prompt: prompt.trim(),
			...(stagedPluginId === undefined ? {} : { pluginId: stagedPluginId }),
		};
		setRunPhase("starting");
		setRun(null);
		setRunEvents([]);
		setRunLines([]);
		setRunError(null);
		setRunNotice(null);
		// The controller exists before the daemon is asked: closing the panel or starting another run while the
		// request is in flight must find this run and stop it, not one that does not exist yet.
		const controller = new AbortController();
		runAbortRef.current?.abort();
		runAbortRef.current = controller;
		/** Whether this run still owns the card: same gateway generation, still the current run, never aborted. */
		const owns = (): boolean =>
			generation === generationRef.current && runAbortRef.current === controller && !controller.signal.aborted;
		try {
			const started = await client.startRun(input);
			// The daemon took the plugin: the next run is an ordinary one unless the user stages again.
			stagedPluginsRef.current.delete(runProjectId);
			if (!owns()) return;
			setRun(started);
			setRunPhase("streaming");
			for await (const event of client.runEvents(started.id, controller.signal)) {
				if (!owns()) break;
				logSequenceRef.current += 1;
				const entry: LogEntry = { key: logSequenceRef.current, event };
				setRunEvents(current => [...current.slice(-(RUN_LOG_LIMIT - 1)), entry]);
				const line = describeRunEvent(event);
				if (line !== null) setRunLines(current => appendRunLine(current, line));
			}
			if (owns()) {
				try {
					const finished = await client.run(started.id);
					// A final status fetched for a run that was cancelled or replaced meanwhile is not this card's.
					if (owns()) setRun(finished);
				} catch {
					// The stream still ended; the log and notice remain informative without a final fetch.
				}
				if (owns()) setRunNotice("The run stream ended.");
			}
		} catch (error) {
			if (
				owns() &&
				!(error instanceof Error && error.name === "AbortError")
			) {
				setRunError(`Run failed: ${errorText(error)}`);
			}
		} finally {
			if (generation === generationRef.current && runAbortRef.current === controller) {
				setRunPhase("idle");
				runAbortRef.current = null;
			}
		}
	};

	const cancelRun = async (): Promise<void> => {
		const client = gateway;
		const current = run;
		if (client === null || current === null || runCancelling) return;
		const generation = generationRef.current;
		const controller = runAbortRef.current;
		setRunCancelling(true);
		setRunError(null);
		try {
			const cancelled = await client.cancelRun(current.id);
			// The daemon accepted: only now is the local stream dropped. A failed cancel leaves the run streaming
			// and its button up, so it can be cancelled again.
			controller?.abort();
			if (runAbortRef.current === controller) runAbortRef.current = null;
			if (generation !== generationRef.current) return;
			setRun(cancelled);
			// The run's own final fetch may still be in flight; the card is settled here, not when that lands.
			setRunPhase("idle");
			setRunNotice("Cancel accepted.");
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
			stagedPluginsRef.current.set(projectId, plugin.id);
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
	const runBusy = runPhase !== "idle";
	const runProjectValid = projectList.some(project => project.id === runProjectId);
	const canStart =
		gateway !== null && !runBusy && !runCancelling && runProjectValid && runProjectId !== "" && prompt.trim() !== "";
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
								<option value="">{projectList.length === 0 ? "No projects yet" : "Choose a project"}</option>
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
					{props.tab === null && <span className="od-hint">Open a tab first.</span>}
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
									<option key={agent.id} value={agent.id}>
										{agent.name}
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
						{run !== null && runPhase !== "idle" && (
							<button
								type="button"
								className="sh-btn sh-btn-stop pn-btn"
								disabled={runCancelling}
								aria-busy={runCancelling}
								onClick={() => void cancelRun()}
							>
								<Square size={12} aria-hidden="true" />
								{runCancelling ? "Cancelling…" : "Cancel run"}
							</button>
						)}
					</div>
					{run !== null && (
						<div className="od-run-status">
							<span>
								Run <span className="pn-mono">{run.id}</span>
							</span>
							<span className="od-badge">{run.status}</span>
							{runPhase !== "idle" && (
								<span className="od-run-phase">{runPhase === "starting" ? "starting" : "streaming"}</span>
							)}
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
							<ol className="od-log" role="log" aria-live="polite" aria-label="Raw Open Design run events">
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
						<ol className="od-log" role="log" aria-live="polite" aria-label="Readable Open Design run log">
							{runLines.map((line, index) => (
								<li key={`${index}:${line.kind}`} className="od-log-row">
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
					<EmptyState title="No projects yet" hint="Clip a page or start a run to create one." />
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
					<div className="od-preview-wrap">
						{previewBusy ? (
							<Loading label="Loading preview…" />
						) : previewError !== null ? (
							<Notice tone="error">{previewError}</Notice>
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
						<EmptyState title="No design systems" hint="Import one in Open Design to see it here." />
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
						<EmptyState title="No skills" hint="Skills installed in Open Design appear here." />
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
						<EmptyState title="No plugins" hint="Plugins installed in Open Design appear here." />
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
							<strong>Open Design daemon is not reachable.</strong>
							<span>
								Daemon: <code>{status.daemonUrl}</code>
							</span>
							<span>
								Start the OD daemon, or set <code>openDesign.daemonUrl</code> (or <code>OD_DAEMON_URL</code>) to
								its URL, then Retry.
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
