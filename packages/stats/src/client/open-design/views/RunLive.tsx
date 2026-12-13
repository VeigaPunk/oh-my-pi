import { PAYMENT_REQUIRED_HINT, PROVIDER_PAYMENT_REQUIRED } from "@oh-my-pi/open-design/contract";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { ArrowLeft, RotateCw, Square, Wrench } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cancelOdRun, getOdRun, streamOdRunEvents } from "../api";
import { formatTimestamp } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { useOdGeneration } from "../invalidate";
import {
	appendRunLog,
	describeRunEvent,
	isTerminalRun,
	type RunEventLine,
	type RunLogEntry,
	runStatusTone,
	toMillis,
} from "../model";
import { ActionStatus, useAction } from "../shared";
import { Badge, Card, Dot, ErrorState, JsonBlock, KeyValues, QueryView, TableSkeleton } from "../../ui";

const RUN_POLL_MS = 3_000;
const STICK_THRESHOLD_PX = 32;

export interface RunLiveProps {
	runId: string;
	active: boolean;
	onBack: () => void;
	onOpenProject: (projectId: string) => void;
}

function runTimestamp(value: number | null | undefined): string {
	const millis = toMillis(value);
	return millis === null ? "—" : formatTimestamp(millis);
}

function RunLogLine({ line }: { line: RunEventLine }) {
	switch (line.kind) {
		case "tool":
			return (
				<p className="od-run-line od-run-tool">
					<Wrench size={12} aria-hidden="true" />
					<span>{line.text}</span>
				</p>
			);
		case "status":
			return <p className="od-run-line od-run-status dim">{line.text}</p>;
		case "thinking":
			return <p className="od-run-line od-run-thinking">{line.text}</p>;
		case "error":
			return <p className="od-run-line tone-bad">{line.text}</p>;
		case "end":
			return <p className="od-run-line tone-ok">{line.text}</p>;
		default:
			return <p className="od-run-line">{line.text}</p>;
	}
}

export function RunLive({ runId, active, onBack, onOpenProject }: RunLiveProps) {
	const generation = useOdGeneration();
	const [pollTerminal, setPollTerminal] = useState(false);
	const run = useQuery(["od", "run", generation, runId], ({ signal }) => getOdRun(runId, signal), {
		enabled: active,
		pollMs: pollTerminal ? undefined : RUN_POLL_MS,
	});
	const terminal = isTerminalRun(run.data?.status);
	useEffect(() => {
		setPollTerminal(terminal);
	}, [terminal]);

	const [log, setLog] = useState<RunLogEntry[]>([]);
	const [streaming, setStreaming] = useState(false);
	const [streamError, setStreamError] = useState<Error | null>(null);
	const [reconnectKey, setReconnectKey] = useState(0);
	const cancel = useAction();

	const logRef = useRef<HTMLDivElement>(null);
	const stickToBottom = useRef(true);
	const nextKey = useRef(0);
	const terminalRef = useRef(terminal);
	terminalRef.current = terminal;
	/**
	 * A finished run has nothing left to reconnect to, so an error from the
	 * stream (or from replaying one) must not outlive it: clear the banner and
	 * replay the finished log once, since the daemon serves it from the start.
	 */
	const replayed = useRef(false);
	useEffect(() => {
		if (!terminal || streamError === null) return;
		setStreamError(null);
		if (replayed.current) return;
		replayed.current = true;
		setReconnectKey(key => key + 1);
	}, [terminal, streamError]);

	// The daemon replays a run's events from the start (`after=0`), so a
	// (re)connect replaces the log as soon as its first event arrives. Until
	// then the previous log stays: a reconnect that fails again must not leave
	// an empty panel where the captured output was.
	useEffect(() => {
		if (!active) return;
		const controller = new AbortController();
		let cancelled = false;
		let replaying = true;
		let sawEnd = false;
		setStreaming(true);
		setStreamError(null);
		void (async () => {
			try {
				for await (const event of streamOdRunEvents(runId, controller.signal)) {
					if (cancelled) break;
					const line = describeRunEvent(event);
					const fresh = replaying;
					replaying = false;
					const key = nextKey.current++;
					if (line) setLog(previous => appendRunLog(fresh ? [] : previous, line, key));
					else if (fresh) setLog([]);
					if (line?.kind === "end") {
						sawEnd = true;
						break;
					}
				}
				if (!cancelled && !sawEnd && !terminalRef.current) {
					setStreamError(new Error("The run event stream ended before completion"));
				}
			} catch (error) {
				if (!cancelled && !controller.signal.aborted && !terminalRef.current) setStreamError(toError(error));
			} finally {
				if (!cancelled) setStreaming(false);
			}
		})();
		return () => {
			cancelled = true;
			controller.abort();
			setStreaming(false);
		};
	}, [active, runId, reconnectKey]);

	useEffect(() => {
		const element = logRef.current;
		if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
	}, [log]);

	const handleLogScroll = () => {
		const log = logRef.current;
		if (!log) return;
		stickToBottom.current = log.scrollHeight - log.scrollTop - log.clientHeight <= STICK_THRESHOLD_PX;
	};

	const handleCancel = () => {
		void cancel.run(async () => {
			await cancelOdRun(runId);
			return "Cancel requested";
		});
	};

	return (
		<div className="stack od-run-live" style={{ gap: 16 }}>
			<button type="button" className="btn od-back" data-variant="ghost" data-size="sm" onClick={onBack}>
				<ArrowLeft size={14} aria-hidden="true" /> Back
			</button>
			<QueryView query={run} skeleton={<TableSkeleton rows={6} />}>
				{data => {
					const terminalRun = isTerminalRun(data.status);
					const projectId = data.projectId;
					const artifacts = data.artifactPaths ?? [];
					return (
						<>
							<Card
								index={0}
								title={
									<span className="row">
										Run <span className="mono truncate">{data.id}</span>
									</span>
								}
								actions={
									<div className="row">
										<button
											type="button"
											className="btn"
											data-variant="danger"
											data-size="sm"
											aria-disabled={cancel.pending || terminalRun}
											onClick={terminalRun || cancel.pending ? undefined : handleCancel}
										>
											<Square size={13} aria-hidden="true" /> Cancel run
										</button>
										<ActionStatus action={cancel} />
									</div>
								}
							>
								<KeyValues
									items={[
										{
											key: "status",
											label: "Status",
											value: (
												<Badge tone={runStatusTone(data.status)}>
													{data.status.charAt(0).toUpperCase() + data.status.slice(1)}
												</Badge>
											),
										},
										{
											key: "project",
											label: "Project",
											value: projectId ? (
												<button
													type="button"
													className="od-run-link mono"
													title="Open project"
													onClick={() => onOpenProject(projectId)}
												>
													{projectId}
												</button>
											) : (
												"—"
											),
										},
										{ key: "agent", label: "Agent", value: data.agentId ?? "—" },
										{
											key: "designSystem",
											label: "Design system",
											value: data.designSystemId ?? "—",
										},
										{ key: "plugin", label: "Plugin", value: data.pluginId ?? "—" },
										{ key: "created", label: "Created", value: runTimestamp(data.createdAt) },
										{ key: "started", label: "Started", value: runTimestamp(data.startedAt) },
										{ key: "ended", label: "Ended", value: runTimestamp(data.terminalAt) },
										{
											key: "error",
											label: "Error",
											value: data.error ? <span className="tone-bad">{data.error}</span> : "—",
										},
										{
											key: "errorCode",
											label: "Error code",
											value: data.errorCode ? <span className="tone-bad mono">{data.errorCode}</span> : "—",
										},
										{
											key: "artifacts",
											label: "Artifacts",
											value:
												artifacts.length > 0 ? (
													<ul className="od-run-artifacts mono">
														{artifacts.map(path => (
															<li key={path}>{path}</li>
														))}
													</ul>
												) : (
													"—"
												),
										},
									]}
								/>
								{data.errorCode === PROVIDER_PAYMENT_REQUIRED && (
									<div className="od-error od-run-billing" role="alert">
										{PAYMENT_REQUIRED_HINT}
									</div>
								)}
								<div className="od-run-json">
									<JsonBlock data={data} title="Raw run JSON" initialCollapsed />
								</div>
							</Card>
							<Card
								index={1}
								title="Live events"
								description="Agent output streamed from the daemon while the run is active."
								actions={
									<span className="row od-run-stream-indicator micro">
										<Dot tone={streaming ? "live" : "neutral"} pulse={streaming} />
										{streaming ? "Live" : terminalRun ? "Finished" : "Idle"}
									</span>
								}
							>
								{streamError && (
									<div className="od-run-stream-error">
										<ErrorState error={streamError} />
										<button
											type="button"
											className="btn"
											data-size="sm"
											data-variant="ghost"
											onClick={() => setReconnectKey(key => key + 1)}
										>
											<RotateCw size={13} aria-hidden="true" /> Reconnect
										</button>
									</div>
								)}
								<div
									ref={logRef}
									className="od-run-log mono"
									onScroll={handleLogScroll}
									tabIndex={0}
									role="region"
									aria-label="Run event log"
								>
									{log.length === 0 ? (
										<p className="dim od-run-line">
											{terminalRun ? "No events captured for this run." : "Waiting for events…"}
										</p>
									) : (
										log.map(entry => <RunLogLine key={entry.key} line={entry.line} />)
									)}
								</div>
							</Card>
						</>
					);
				}}
			</QueryView>
		</div>
	);
}
