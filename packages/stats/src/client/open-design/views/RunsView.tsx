import { Play, Plus } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
	createOdProject,
	getOdAgents,
	getOdDesignSystems,
	getOdProjects,
	getOdRuns,
	getOdSkills,
	startOdRun,
} from "../api";
import { formatDurationMs, formatInteger, formatRelativeTime } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { useOdGeneration } from "../invalidate";
import { isTerminalRun, runStatusTone, toMillis } from "../model";
import { ActionStatus, Field, type OdViewProps, useAction } from "../shared";
import type { OdRun } from "../types";
import { Badge, Card, type Column, EmptyState, ErrorState, QueryView, Segmented, Table, TableSkeleton } from "../../ui";
import { RunLive } from "./RunLive";
import "./runs.css";

const RUNS_POLL_MS = 5_000;

const RUN_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "active", label: "Active" },
	{ value: "finished", label: "Finished" },
] as const;

type RunFilter = (typeof RUN_FILTERS)[number]["value"];

/** Terminal wall time minus start time, or null while the run is still going. */
function runDurationMs(run: OdRun): number | null {
	const started = toMillis(run.startedAt);
	const ended = toMillis(run.terminalAt);
	if (started === null || ended === null || ended < started) return null;
	return ended - started;
}

/** A run id opens the live run; `new:<projectId>` prefills the start form. */
export function RunsView(props: OdViewProps) {
	const { active, id, navigate } = props;
	if (id && !id.startsWith("new:")) {
		return (
			<RunLive
				key={id}
				runId={id}
				active={active}
				onBack={() => navigate({ tab: "runs", id: null })}
				onOpenProject={projectId => navigate({ tab: "projects", id: projectId })}
			/>
		);
	}
	const prefillProjectId = id?.startsWith("new:") ? id.slice("new:".length) || null : null;
	return (
		<div className="stack od-runs" style={{ gap: 16 }}>
			<StartRunForm active={active} prefillProjectId={prefillProjectId} navigate={navigate} />
			<RunsList active={active} navigate={navigate} />
		</div>
	);
}

interface RunsPaneProps {
	active: boolean;
	navigate: OdViewProps["navigate"];
}

function StartRunForm({ active, prefillProjectId, navigate }: RunsPaneProps & { prefillProjectId: string | null }) {
	const generation = useOdGeneration();
	const projects = useQuery(["od", "projects", generation], ({ signal }) => getOdProjects(signal), {
		enabled: active,
	});
	const agents = useQuery(["od", "agents", generation], ({ signal }) => getOdAgents(signal), { enabled: active });
	const skills = useQuery(["od", "skills", generation], ({ signal }) => getOdSkills(signal), { enabled: active });
	const designSystems = useQuery(["od", "design-systems", generation], ({ signal }) => getOdDesignSystems(signal), {
		enabled: active,
	});
	const action = useAction();
	const create = useAction();

	const [projectId, setProjectId] = useState(prefillProjectId ?? "");
	const [prompt, setPrompt] = useState("");
	const [agentId, setAgentId] = useState("");
	const [model, setModel] = useState("");
	const [skillId, setSkillId] = useState("");
	const [designSystemId, setDesignSystemId] = useState("");
	const [newProjectName, setNewProjectName] = useState("");

	useEffect(() => {
		setProjectId(prefillProjectId ?? "");
	}, [prefillProjectId]);

	const availableAgents = useMemo(() => (agents.data ?? []).filter(agent => agent.available === true), [agents.data]);
	const chosenAgent = availableAgents.find(agent => agent.id === agentId) ?? null;
	const models = useMemo(() => (chosenAgent?.models ?? []).filter(item => item.enabled !== false), [chosenAgent]);

	const supportError = projects.error ?? agents.error ?? skills.error ?? designSystems.error;
	const supportLoading = projects.loading || agents.loading || skills.loading || designSystems.loading;
	const refetchSupport = () => {
		projects.refetch();
		agents.refetch();
		skills.refetch();
		designSystems.refetch();
	};

	const projectKnown = projects.data?.some(project => project.id === projectId) === true;
	const canStart = projectKnown && prompt.trim().length > 0 && !action.pending;

	const handleStart = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!canStart) return;
		const message = prompt.trim();
		void action.run(async ({ isMounted }) => {
			const started = await startOdRun({
				projectId,
				message,
				...(agentId ? { agentId } : {}),
				...(model ? { model } : {}),
				...(skillId ? { skillId } : {}),
				...(designSystemId ? { designSystemId } : {}),
			});
			if (isMounted()) navigate({ tab: "runs", id: started.runId });
		});
	};

	const canCreate = newProjectName.trim().length > 0 && !create.pending;

	const handleCreateProject = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!canCreate) return;
		const name = newProjectName.trim();
		void create.run(async ({ isMounted }) => {
			const project = await createOdProject({ name });
			if (!isMounted()) return `Created ${project.name}`;
			setProjectId(project.id);
			setNewProjectName(previous => (previous.trim() === name ? "" : previous));
			return `Created ${project.name}`;
		});
	};

	return (
		<Card index={0} title="Start a run" description="Pick a project, describe the task, and launch an agent.">
			{supportError && <ErrorState error={supportError} onRetry={refetchSupport} />}
			{supportLoading && !projects.data ? (
				<TableSkeleton rows={4} />
			) : (
				<div className="stack od-run-start" style={{ gap: 14 }}>
					<form className="od-form" onSubmit={handleStart}>
						<div className="od-form-row">
							<Field
								label="Project"
								hint={
									projectId && !projectKnown && projects.data
										? "The selected project is not in the current project list; choose a listed project before starting."
										: projects.data && projects.data.length === 0
											? "No projects yet — create one below."
											: undefined
								}
							>
								<select
									className="input"
									value={projectId}
									onChange={event => setProjectId(event.target.value)}
								>
									<option value="">Select a project…</option>
									{projectId && !projectKnown && <option value={projectId}>{projectId} (unavailable)</option>}
									{(projects.data ?? []).map(project => (
										<option key={project.id} value={project.id}>
											{project.name}
										</option>
									))}
								</select>
							</Field>
							<Field
								label="Agent"
								hint={
									agents.loading
										? "Loading agents…"
										: agents.error
											? "Agents could not be listed; the daemon default is used."
											: availableAgents.length === 0
												? "No installed agents detected; the daemon default is used."
												: "Only installed agents are listed."
								}
							>
								<select
									className="input"
									value={agentId}
									disabled={agents.loading}
									onChange={event => {
										setAgentId(event.target.value);
										setModel("");
									}}
								>
									<option value="">Daemon default</option>
									{availableAgents.map(agent => (
										<option key={agent.id} value={agent.id}>
											{agent.name}
										</option>
									))}
								</select>
							</Field>
						</div>
						<Field label="Prompt" hint="What should the agent build or change?">
							<textarea
								className="input"
								value={prompt}
								required
								rows={4}
								placeholder="Describe the task…"
								onChange={event => setPrompt(event.target.value)}
							/>
						</Field>
						<div className="od-form-row">
							<Field
								label="Model"
								hint={chosenAgent ? `Models enabled for ${chosenAgent.name}.` : "Choose an agent first."}
							>
								<select
									className="input"
									value={model}
									disabled={!chosenAgent || models.length === 0}
									onChange={event => setModel(event.target.value)}
								>
									<option value="">Agent default</option>
									{models.map(item => (
										<option key={item.id} value={item.id}>
											{item.label ?? item.id}
											{item.default ? " (default)" : ""}
										</option>
									))}
								</select>
							</Field>
							<Field label="Skill">
								<select className="input" value={skillId} onChange={event => setSkillId(event.target.value)}>
									<option value="">None</option>
									{(skills.data ?? []).map(skill => (
										<option key={skill.id} value={skill.id}>
											{skill.name}
										</option>
									))}
								</select>
							</Field>
							<Field label="Design system">
								<select
									className="input"
									value={designSystemId}
									onChange={event => setDesignSystemId(event.target.value)}
								>
									<option value="">None</option>
									{(designSystems.data ?? []).map(system => (
										<option key={system.id} value={system.id}>
											{system.title}
										</option>
									))}
								</select>
							</Field>
						</div>
						<div className="od-actions">
							<button type="submit" className="btn" data-variant="primary" disabled={!canStart}>
								<Play size={13} /> Start run
							</button>
							<ActionStatus action={action} />
						</div>
					</form>
					<form className="od-new-project" onSubmit={handleCreateProject}>
						<span className="micro dim">or create a new project</span>
						<input
							className="input"
							value={newProjectName}
							placeholder="Project name"
							aria-label="New project name"
							onChange={event => setNewProjectName(event.target.value)}
						/>
						<button type="submit" className="btn" data-size="sm" disabled={!canCreate}>
							<Plus size={13} /> Create project
						</button>
						<ActionStatus action={create} />
					</form>
				</div>
			)}
		</Card>
	);
}

function RunsList({ active, navigate }: RunsPaneProps) {
	const generation = useOdGeneration();
	const [pollLive, setPollLive] = useState(true);
	const runs = useQuery(["od", "runs", generation], ({ signal }) => getOdRuns(signal), {
		enabled: active,
		pollMs: pollLive ? RUNS_POLL_MS : undefined,
	});
	const [filter, setFilter] = useState<RunFilter>("all");
	const live =
		runs.data === null ||
		runs.data.runs.some(run => !isTerminalRun(run.status)) ||
		(runs.data.awaitingInputConversationIds?.length ?? 0) > 0;
	useEffect(() => {
		setPollLive(previous => (previous === live ? previous : live));
	}, [live]);

	const awaiting = useMemo(() => new Set(runs.data?.awaitingInputConversationIds ?? []), [runs.data]);

	const columns = useMemo<Column<OdRun>[]>(
		() => [
			{
				key: "status",
				header: "Status",
				render: run => (
					<span className="row od-run-status-cell">
						<Badge tone={runStatusTone(run.status)}>
							{run.status.charAt(0).toUpperCase() + run.status.slice(1)}
						</Badge>
						{run.conversationId && awaiting.has(run.conversationId) && <Badge tone="warn">needs reply</Badge>}
					</span>
				),
				sort: run => run.status,
			},
			{
				key: "id",
				header: "Run",
				render: run => <span className="mono">{run.id}</span>,
			},
			{
				key: "project",
				header: "Project",
				render: run => {
					const projectId = run.projectId;
					if (!projectId) return <span className="dim">—</span>;
					return (
						<button
							type="button"
							className="od-run-link mono"
							title="Open project"
							onClick={event => {
								event.stopPropagation();
								navigate({ tab: "projects", id: projectId });
							}}
							onKeyDown={event => event.stopPropagation()}
						>
							{projectId}
						</button>
					);
				},
			},
			{
				key: "agent",
				header: "Agent",
				render: run => run.agentId ?? <span className="dim">—</span>,
			},
			{
				key: "created",
				header: "Created",
				render: run => {
					const created = toMillis(run.createdAt);
					return <span className="dim">{created === null ? "—" : formatRelativeTime(created)}</span>;
				},
				sort: run => toMillis(run.createdAt) ?? Number.NEGATIVE_INFINITY,
			},
			{
				key: "duration",
				header: "Duration",
				align: "right",
				render: run => {
					const duration = runDurationMs(run);
					return duration === null ? (
						<span className="dim">—</span>
					) : (
						<span className="num">{formatDurationMs(duration)}</span>
					);
				},
				sort: run => runDurationMs(run) ?? -1,
			},
			{
				key: "artifacts",
				header: "Artifacts",
				align: "right",
				render: run => formatInteger(run.artifactCount ?? 0),
				sort: run => run.artifactCount ?? 0,
			},
		],
		[awaiting, navigate],
	);

	const rows = useMemo(
		() =>
			(runs.data?.runs ?? []).filter(run =>
				filter === "all" ? true : filter === "active" ? !isTerminalRun(run.status) : isTerminalRun(run.status),
			),
		[runs.data, filter],
	);

	return (
		<Card
			index={1}
			title="Runs"
			description="Newest first. Select a run for its live log and artifacts."
			actions={
				<Segmented
					size="sm"
					options={RUN_FILTERS}
					value={filter}
					onChange={setFilter}
					aria-label="Filter runs by status"
				/>
			}
			stale={runs.stale}
		>
			<QueryView query={runs} skeleton={<TableSkeleton rows={6} />}>
				{() => (
					<Table
						columns={columns}
						rows={rows}
						rowKey={run => run.id}
						onRowClick={run => navigate({ tab: "runs", id: run.id })}
						initialSort={{ key: "created", dir: "desc" }}
						limit={100}
						empty={
							<EmptyState
								title={filter === "all" ? "No runs yet. Start one above." : "No runs match this filter"}
								hint={
									filter === "all"
										? "Pick a project and prompt above to launch an agent."
										: "Switch the filter to see other runs."
								}
							/>
						}
					/>
				)}
			</QueryView>
		</Card>
	);
}
