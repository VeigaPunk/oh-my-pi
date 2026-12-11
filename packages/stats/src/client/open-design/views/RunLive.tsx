import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { ArrowLeft, RotateCw, Square, Wrench } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cancelOdRun, getOdRun, streamOdRunEvents } from "../api";
import { formatTimestamp } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { useOdGeneration } from "../invalidate";
import { describeRunEvent, isTerminalRun, mergeRunLines, type RunEventLine, runStatusTone, toMillis } from "../model";
import { ActionStatus, useAction } from "../shared";
import { Badge, Card, Dot, ErrorState, JsonBlock, KeyValues, QueryView, TableSkeleton } from "../../ui";

const RUN_POLL_MS = 3_000;
const MAX_LOG_LINES = 2_000;
const STICK_THRESHOLD_PX = 32;

export interface RunLiveProps {
	runId: string;
	active: boolean;
	onBack: () => void;
	onOpenProject: (projectId: string) => void;
}

function appendRunLine(lines: RunEventLine[], line: RunEventLine): RunEventLine[] {
	if (lines.length < MAX_LOG_LINES) return [...lines, line];
	return [...lines.slice(lines.length - MAX_LOG_LINES + 1), line];
}

/** Keys for merged log lines: the source index where each merged paragraph starts. */
function mergedLineKeys(lines: readonly RunEventLine[]): number[] {
	const keys: number[] = [];
	let index = 0;
	while (index < lines.length) {
		keys.push(index);
		const kind = lines[index].kind;
		if (kind === "text" || kind === "thinking") {
			while (index + 1 < lines.length && lines[index + 1].kind === kind) index++;
		}
		index++;
	}
	return keys;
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

	const [lines, setLines] = useState<RunEventLine[]>([]);
	const [streaming, setStreaming] = useState(false);
	const [streamError, setStreamError] = useState<Error | null>(null);
	const [reconnectKey, setReconnectKey] = useState(0);
	const cancel = useAction();

	const logRef = useRef<HTMLDivElement>(null);
	const stickToBottom = useRef(true);

	// The daemon replays a run's events from the start (`after=0`), so finished
	// runs show their full log too; each (re)connect starts from an empty log.
	useEffect(() => {
		if (!active) return;
		const controller = new AbortController();
		let cancelled = false;
		setLines([]);
		setStreaming(true);
		setStreamError(null);
		void (async () => {
			try {
				for await (const event of streamOdRunEvents(runId, controller.signal)) {
					const line = describeRunEvent(event);
					if (line) setLines(previous => appendRunLine(previous, line));
					if (line?.kind === "end") break;
				}
			} catch (error) {
				if (!cancelled && !controller.signal.aborted) setStreamError(toError(error));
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
		const log = logRef.current;
		if (log && stickToBottom.current) log.scrollTop = log.scrollHeight;
	}, [lines]);

	const logLines = useMemo(() => {
		const merged = mergeRunLines(lines);
		const keys = mergedLineKeys(lines);
		return merged.map((line, index) => ({ key: keys[index] ?? index, line }));
	}, [lines]);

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
									terminalRun ? undefined : (
										<div className="row">
											<button
												type="button"
												className="btn"
												data-variant="danger"
												data-size="sm"
												disabled={cancel.pending}
												onClick={handleCancel}
											>
												<Square size={13} aria-hidden="true" /> Cancel run
											</button>
											<ActionStatus action={cancel} />
										</div>
									)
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
										{!terminalRun && (
											<button
												type="button"
												className="btn"
												data-size="sm"
												data-variant="ghost"
												onClick={() => setReconnectKey(key => key + 1)}
											>
												<RotateCw size={13} aria-hidden="true" /> Reconnect
											</button>
										)}
									</div>
								)}
								<div ref={logRef} className="od-run-log mono" onScroll={handleLogScroll}>
									{logLines.length === 0 ? (
										<p className="dim od-run-line">
											{terminalRun ? "No events captured for this run." : "Waiting for events…"}
										</p>
									) : (
										logLines.map(entry => <RunLogLine key={entry.key} line={entry.line} />)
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
