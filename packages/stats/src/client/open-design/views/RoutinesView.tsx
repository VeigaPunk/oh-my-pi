import { useState } from "react";
import { formatRelativeTime } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { Badge, Card, type Column, EmptyState, LabelCell, QueryView, Table, TableSkeleton } from "../../ui";
import { getOdRoutines, runOdRoutine } from "../api";
import { useOdGeneration } from "../invalidate";
import { toMillis } from "../model";
import { ActionStatus, type OdViewProps, useAction } from "../shared";
import type { OdRoutine } from "../types";
import "./plugins.css";

const NO_ROUTINES = (
	<EmptyState title="No routines" hint="Create routines in Open Design; they show up here to run on demand." />
);

export function RoutinesView({ active }: OdViewProps) {
	const generation = useOdGeneration();
	const routines = useQuery(["od", "routines", generation], ({ signal }) => getOdRoutines(signal), {
		enabled: active,
	});
	const action = useAction();
	const [statusId, setStatusId] = useState<string | null>(null);

	const startRun = (id: string) => {
		setStatusId(id);
		void action.run(async () => {
			await runOdRoutine(id);
			return "Routine run started.";
		});
	};

	const columns: Column<OdRoutine>[] = [
		{
			key: "routine",
			header: "Routine",
			render: routine => <LabelCell primary={routine.title ?? routine.name ?? routine.id} secondary={routine.id} />,
		},
		{
			key: "description",
			header: "Description",
			width: "30%",
			wrap: true,
			render: routine => (routine.description ? routine.description : <span className="dim">—</span>),
		},
		{
			key: "schedule",
			header: "Schedule",
			render: routine => {
				const { schedule } = routine;
				const text =
					schedule === null || schedule === undefined
						? "—"
						: typeof schedule === "string"
							? schedule
							: (JSON.stringify(schedule) ?? "—");
				return (
					<span className="mono truncate od-routine-schedule" title={text}>
						{text}
					</span>
				);
			},
		},
		{
			key: "enabled",
			header: "Status",
			render: routine => (
				<Badge tone={routine.enabled ? "ok" : "neutral"}>{routine.enabled ? "enabled" : "disabled"}</Badge>
			),
		},
		{
			key: "lastRun",
			header: "Last run",
			render: routine => {
				const lastRun = toMillis(routine.lastRunAt);
				return lastRun === null ? <span className="dim">Never</span> : formatRelativeTime(lastRun);
			},
		},
		{
			key: "run",
			header: "Actions",
			align: "right",
			render: routine => (
				<div className="od-routine-actions">
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="ghost"
						disabled={action.pending}
						onClick={event => {
							event.stopPropagation();
							startRun(routine.id);
						}}
					>
						{action.pending && statusId === routine.id ? "Starting…" : "Run now"}
					</button>
					{statusId === routine.id && <ActionStatus action={action} />}
				</div>
			),
		},
	];

	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card
				title="Routines"
				description="Scheduled Open Design routines; run any of them on demand."
				flush
				stale={routines.stale}
			>
				<QueryView
					query={routines}
					skeleton={<TableSkeleton rows={6} />}
					isEmpty={items => items.length === 0}
					empty={NO_ROUTINES}
				>
					{items => <Table rows={items} rowKey={routine => routine.id} columns={columns} empty={NO_ROUTINES} />}
				</QueryView>
			</Card>
		</div>
	);
}
