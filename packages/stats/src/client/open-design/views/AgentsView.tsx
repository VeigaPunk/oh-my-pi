import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { formatInteger } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	ErrorState,
	KeyValues,
	LabelCell,
	QueryView,
	Skeleton,
	Table,
	TableSkeleton,
} from "../../ui";
import { getOdAgents } from "../api";
import { useOdGeneration } from "../invalidate";
import type { OdViewProps } from "../shared";
import type { OdAgent, OdAgentModel } from "../types";

const AGENT_COLUMNS: readonly Column<OdAgent>[] = [
	{
		key: "agent",
		header: "Agent",
		render: agent => <LabelCell primary={agent.name} secondary={agent.id} />,
	},
	{
		key: "status",
		header: "Status",
		render: agent => (
			<Badge tone={agent.available ? "ok" : "neutral"}>{agent.available ? "available" : "missing"}</Badge>
		),
	},
	{
		key: "version",
		header: "Version",
		render: agent => agent.version ?? "—",
	},
	{
		key: "binary",
		header: "Bin / path",
		title: "Binary name, or the resolved path when no binary name is reported",
		render: agent => {
			const location = agent.bin ?? agent.path ?? "—";
			return (
				<span className="mono truncate" title={location}>
					{location}
				</span>
			);
		},
	},
	{
		key: "models",
		header: "Models",
		title: "Enabled / total models reported by the agent",
		render: agent => modelCounts(agent.models),
	},
];

const MODEL_COLUMNS: readonly Column<OdAgentModel>[] = [
	{
		key: "id",
		header: "ID",
		render: model => <span className="mono truncate">{model.id}</span>,
	},
	{
		key: "label",
		header: "Label",
		render: model => model.label ?? "—",
	},
	{
		key: "default",
		header: "Default",
		render: model => (model.default ? <Badge tone="accent">default</Badge> : "—"),
	},
	{
		key: "enabled",
		header: "Enabled",
		render: model => (
			<Badge tone={model.enabled === false ? "neutral" : "ok"}>
				{model.enabled === false ? "disabled" : "enabled"}
			</Badge>
		),
	},
];

/** `enabled / total`; a dash when the agent reported no models at all. */
function modelCounts(models: readonly OdAgentModel[] | undefined): string {
	if (!models || models.length === 0) return "—";
	const enabled = models.filter(model => model.enabled !== false).length;
	return `${formatInteger(enabled)} / ${formatInteger(models.length)}`;
}

/** Only plain http(s) URLs reach an href. */
function httpUrl(value: string | undefined): string | null {
	if (!value) return null;
	return value.startsWith("https://") || value.startsWith("http://") ? value : null;
}

function ExternalAnchor({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a href={href} target="_blank" rel="noreferrer">
			{children}
		</a>
	);
}

export function AgentsView({ active, id, navigate }: OdViewProps) {
	const generation = useOdGeneration();
	const agents = useQuery(["od", "agents", generation], ({ signal }) => getOdAgents(signal), { enabled: active });
	const selected = id === null ? null : (agents.data?.find(agent => agent.id === id) ?? null);

	return (
		<div className="stack" style={{ gap: 12 }}>
			{id !== null && (
				<Card
					title={selected?.name ?? "Agent"}
					description={selected?.id}
					actions={
						<button
							type="button"
							className="btn od-back"
							data-variant="ghost"
							data-size="sm"
							onClick={() => navigate({ tab: "agents", id: null })}
						>
							<ArrowLeft size={13} /> Back
						</button>
					}
				>
					{selected ? (
						<AgentDetails agent={selected} />
					) : agents.error ? (
						<ErrorState error={agents.error} onRetry={agents.refetch} />
					) : agents.data ? (
						<EmptyState title="Unknown agent" hint={`No agent with id “${id}” was reported by the daemon.`} />
					) : (
						<Skeleton height={96} />
					)}
				</Card>
			)}

			<Card title="Agents" description="Agent CLIs the daemon can drive, with the models each one exposes." flush>
				<QueryView
					query={agents}
					skeleton={<TableSkeleton rows={6} />}
					isEmpty={data => data.length === 0}
					empty={
						<EmptyState
							title="No agents installed"
							hint="Install an agent CLI and restart Open Design; it will appear here on the next load."
						/>
					}
				>
					{data => (
						<Table
							columns={AGENT_COLUMNS}
							rows={data}
							rowKey={agent => agent.id}
							onRowClick={agent => navigate({ tab: "agents", id: agent.id })}
							selectedKey={id}
						/>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

function AgentDetails({ agent }: { agent: OdAgent }) {
	const docs = httpUrl(agent.docsUrl);
	const install = httpUrl(agent.installUrl);
	const items: { key: string; label: ReactNode; value: ReactNode }[] = [
		{
			key: "status",
			label: "Status",
			value: <Badge tone={agent.available ? "ok" : "neutral"}>{agent.available ? "available" : "missing"}</Badge>,
		},
		{ key: "version", label: "Version", value: agent.version ?? "—" },
		{ key: "bin", label: "Binary", value: <span className="mono">{agent.bin ?? "—"}</span> },
		{ key: "path", label: "Path", value: <span className="mono">{agent.path ?? "—"}</span> },
		{ key: "models", label: "Models", value: modelCounts(agent.models) },
	];
	if (docs) items.push({ key: "docs", label: "Docs", value: <ExternalAnchor href={docs}>{docs}</ExternalAnchor> });
	if (install)
		items.push({
			key: "install",
			label: "Install",
			value: <ExternalAnchor href={install}>{install}</ExternalAnchor>,
		});

	return (
		<div className="stack" style={{ gap: 16 }}>
			<KeyValues items={items} />
			<div>
				<h3 className="section-label">Models</h3>
				<Table
					columns={MODEL_COLUMNS}
					rows={agent.models ?? []}
					rowKey={model => model.id}
					empty={<EmptyState title="No models reported" hint="This agent did not list any models." />}
				/>
			</div>
		</div>
	);
}
