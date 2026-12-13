import { formatRelativeTime } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { Badge, Card, type Column, EmptyState, LabelCell, QueryView, Table, TableSkeleton } from "../../ui";
import { getOdRoutines, runOdRoutine } from "../api";
import { useOdGeneration } from "../invalidate";
import { formatRoutineSchedule, toMillis } from "../model";
import { ActionStatus, type OdViewProps, useAction } from "../shared";
import type { OdRoutine } from "../types";
import "./plugins.css";

const NO_ROUTINES = (
	<EmptyState title="No routines" hint="Create routines in Open Design; they show up here to run on demand." />
);

/** One row's run action: its pending state and notice belong to that routine alone. */
function RoutineRunButton({ routine }: { routine: OdRoutine }) {
	const action = useAction();
	return (
		<div className="od-routine-actions">
			<button
				type="button"
				className="btn"
				data-size="sm"
				data-variant="ghost"
				disabled={action.pending}
				onClick={event => {
					event.stopPropagation();
					void action.run(async () => {
						await runOdRoutine(routine.id);
						return "Routine run started.";
					});
				}}
			>
				{action.pending ? "Starting…" : "Run now"}
			</button>
			<ActionStatus action={action} />
		</div>
	);
}

export function RoutinesView({ active }: OdViewProps) {
	const generation = useOdGeneration();
	const routines = useQuery(["od", "routines", generation], ({ signal }) => getOdRoutines(signal), {
		enabled: active,
	});

	const columns: Column<OdRoutine>[] = [
		{
			key: "routine",
			header: "Routine",
			render: routine => <LabelCell primary={routine.name} secondary={routine.id} />,
		},
		{
			key: "description",
			header: "Description",
			width: "30%",
			wrap: true,
			render: () => <span className="dim">—</span>,
		},
		{
			key: "schedule",
			header: "Schedule",
			render: routine => {
				const text = formatRoutineSchedule(routine.schedule);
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
				// The daemon answers `lastRun: { startedAt, … }`; there is no `lastRunAt`.
				const lastRun = toMillis(routine.lastRun?.startedAt);
				return lastRun === null ? <span className="dim">Never</span> : formatRelativeTime(lastRun);
			},
		},
		{
			key: "run",
			header: "Actions",
			align: "right",
			render: routine => <RoutineRunButton routine={routine} />,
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
