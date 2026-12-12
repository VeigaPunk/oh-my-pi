import { RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { formatInteger, formatRelativeTime } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	Dot,
	EmptyState,
	ErrorState,
	KeyValues,
	LabelCell,
	QueryView,
	Skeleton,
	Stat,
	StatGrid,
	Table,
	TableSkeleton,
} from "../../ui";
import {
	getOdAgents,
	getOdConformance,
	getOdDesignSystems,
	getOdPlugins,
	getOdProjects,
	getOdRuns,
	getOdSkills,
} from "../api";
import { useOdGeneration } from "../invalidate";
import { toMillis } from "../model";
import type { OdViewProps } from "../shared";
import type { OdProject, OdStatus } from "../types";
import "./overview.css";

export interface OverviewViewProps extends OdViewProps {
	/** Latest daemon status; `null` while the first status request is in flight or failed. */
	status: OdStatus | null;
	statusError: Error | null;
	/** Re-run the status request (setup card "Retry"). */
	onRetry: () => void;
}

/** Projects shown in the recent list. */
const RECENT_PROJECT_LIMIT = 5;

const RECENT_PROJECT_COLUMNS: readonly Column<OdProject>[] = [
	{
		key: "project",
		header: "Project",
		render: project => <LabelCell primary={project.name} secondary={project.id} />,
	},
	{
		key: "updated",
		header: "Updated",
		render: project => {
			const updated = toMillis(project.updatedAt);
			return updated === null ? "—" : formatRelativeTime(updated);
		},
	},
];

function recentProjects(projects: readonly OdProject[]): OdProject[] {
	return [...projects]
		.sort((a, b) => (toMillis(b.updatedAt) ?? 0) - (toMillis(a.updatedAt) ?? 0))
		.slice(0, RECENT_PROJECT_LIMIT);
}

/** A counting tile that navigates to its tab; the Stat itself has no click handler. */
function StatLink({
	label,
	value,
	hint,
	onClick,
}: {
	label: string;
	value: ReactNode;
	hint?: ReactNode;
	onClick: () => void;
}) {
	return (
		<button type="button" className="od-stat-link" onClick={onClick}>
			<Stat label={label} value={value} hint={hint} />
		</button>
	);
}

/** Number, dash on error, skeleton while the first load is pending. */
function countValue(count: number | undefined, error: Error | null): ReactNode {
	if (count !== undefined) return formatInteger(count);
	if (error) return "—";
	return <Skeleton width={42} height={22} />;
}

export function OverviewView({ active, navigate, status, statusError, onRetry }: OverviewViewProps) {
	const generation = useOdGeneration();
	const enabled = active && status?.reachable === true;
	const projects = useQuery(["od", "projects", generation], ({ signal }) => getOdProjects(signal), { enabled });
	const runs = useQuery(["od", "runs", generation], ({ signal }) => getOdRuns(signal), { enabled });
	const designSystems = useQuery(["od", "design-systems", generation], ({ signal }) => getOdDesignSystems(signal), {
		enabled,
	});
	const skills = useQuery(["od", "skills", generation], ({ signal }) => getOdSkills(signal), { enabled });
	const plugins = useQuery(["od", "plugins", generation], ({ signal }) => getOdPlugins(signal), { enabled });
	const agents = useQuery(["od", "agents", generation], ({ signal }) => getOdAgents(signal), { enabled });
	const conformance = useQuery(["od", "conformance", generation], ({ signal }) => getOdConformance(signal), {
		enabled,
	});

	// The conformance card has its own QueryView; this retry only covers the counting tiles.
	const statQueries = [runs, designSystems, skills, plugins, agents];
	const statErrors = statQueries.map(query => query.error).filter((error): error is Error => error !== null);
	const refetchStats = () => {
		for (const query of [...statQueries, projects]) {
			if (query.error) query.refetch();
		}
	};

	const runningRuns = runs.data?.runs.filter(run => run.status === "running" || run.status === "queued").length;
	const availableAgents = agents.data?.filter(agent => agent.available === true).length;
	const reachable = status?.reachable === true;

	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card
				title="Connection"
				description="The stats server proxies every call; the browser never talks to the daemon directly."
			>
				{status === null ? (
					statusError ? (
						<ErrorState error={statusError} onRetry={onRetry} />
					) : (
						<Skeleton height={64} />
					)
				) : (
					<div className="od-conn">
						<div className="row">
							<Badge tone={status.reachable ? "ok" : "bad"}>
								<Dot tone={status.reachable ? "live" : "bad"} pulse={status.reachable} />
								{status.reachable ? "reachable" : "unreachable"}
							</Badge>
						</div>
						<KeyValues
							items={[
								{
									key: "url",
									label: "Daemon URL",
									value: <span className="mono">{status.daemonUrl}</span>,
								},
								{ key: "version", label: "Version", value: status.version ?? "—" },
								{
									key: "auth",
									label: "Daemon token",
									value: status.auth ? "configured" : "not configured",
								},
							]}
						/>
					</div>
				)}
			</Card>

			{status !== null && !status.reachable && <SetupCard onRetry={onRetry} />}

			{reachable && (
				<>
					{statErrors.length > 0 && <ErrorState error={statErrors[0]} onRetry={refetchStats} />}
					<StatGrid min={160}>
						<StatLink
							label="Projects"
							value={countValue(projects.data?.length, projects.error)}
							onClick={() => navigate({ tab: "projects", id: null })}
						/>
						<StatLink
							label="Runs"
							value={countValue(runs.data?.runs.length, runs.error)}
							hint={runningRuns === undefined ? undefined : `${formatInteger(runningRuns)} running or queued`}
							onClick={() => navigate({ tab: "runs", id: null })}
						/>
						<StatLink
							label="Design systems"
							value={countValue(designSystems.data?.length, designSystems.error)}
							onClick={() => navigate({ tab: "design-systems", id: null })}
						/>
						<StatLink
							label="Skills"
							value={countValue(skills.data?.length, skills.error)}
							onClick={() => navigate({ tab: "skills", id: null })}
						/>
						<StatLink
							label="Plugins"
							value={countValue(plugins.data?.length, plugins.error)}
							onClick={() => navigate({ tab: "plugins", id: null })}
						/>
						<StatLink
							label="Agents"
							value={countValue(availableAgents, agents.error)}
							hint={agents.data ? `of ${formatInteger(agents.data.length)} total` : undefined}
							onClick={() => navigate({ tab: "agents", id: null })}
						/>
					</StatGrid>

					<div className="grid grid-2">
						<Card title="Recent projects" description="The five most recently updated projects." flush>
							<QueryView
								query={projects}
								skeleton={<TableSkeleton rows={4} />}
								isEmpty={data => data.length === 0}
								empty={
									<EmptyState
										title="No projects yet"
										hint="Create a project from the Projects tab and it will appear here."
									/>
								}
							>
								{data => (
									<Table
										columns={RECENT_PROJECT_COLUMNS}
										rows={recentProjects(data)}
										rowKey={project => project.id}
										onRowClick={project => navigate({ tab: "projects", id: project.id })}
									/>
								)}
							</QueryView>
						</Card>

						<Card
							title="Critique conformance"
							description="Rolling critique-ratchet health reported by the daemon."
						>
							<QueryView query={conformance} skeleton={<Skeleton height={72} />}>
								{data => {
									const decision = data.decision;
									return (
										<KeyValues
											items={[
												{
													key: "decision",
													label: "Phase",
													value:
														"current" in decision
															? decision.current
															: `${decision.from} → ${decision.to}`,
												},
												{ key: "kind", label: "Decision", value: decision.kind },
												{
													key: "passing",
													label: "Passing days",
													value:
														"passingDays" in decision && typeof decision.passingDays === "number"
															? formatInteger(decision.passingDays)
															: "—",
												},
												{
													key: "observed",
													label: "Observed days",
													value:
														"observedDays" in decision && typeof decision.observedDays === "number"
															? formatInteger(decision.observedDays)
															: "—",
												},
												{
													key: "reason",
													label: "Reason",
													value: "reason" in decision ? decision.reason : "—",
												},
											]}
										/>
									);
								}}
							</QueryView>
						</Card>
					</div>
				</>
			)}
		</div>
	);
}

/** Numbered steps shown while the daemon is unreachable. */
function SetupCard({ onRetry }: { onRetry: () => void }) {
	return (
		<Card
			title="Set up Open Design"
			description="Point the dashboard at a running local daemon."
			actions={
				<button type="button" className="btn" data-size="sm" onClick={onRetry}>
					<RotateCw size={13} /> Retry
				</button>
			}
		>
			<ol className="od-steps">
				<li>
					Install and run Open Design from{" "}
					<a href="https://github.com/nexu-io/open-design" rel="noreferrer" target="_blank">
						github.com/nexu-io/open-design
					</a>
					{" — the Docker quick start serves "}
					<code className="mono">http://127.0.0.1:7456</code>
					{"; a source checkout prints its own daemon URL."}
				</li>
				<li>
					{"Point omp at another daemon with the "}
					<code className="mono">openDesign.daemonUrl</code>
					{" setting, or the "}
					<code className="mono">OD_DAEMON_URL</code>
					{" environment variable."}
				</li>
				<li>
					{"Set "}
					<code className="mono">OD_API_TOKEN</code>
					{" when the daemon requires a token."}
				</li>
				<li>
					{"Restart "}
					<code className="mono">omp stats</code>
					{"."}
				</li>
			</ol>
		</Card>
	);
}
