import { externalLinkUrl } from "@oh-my-pi/open-design/validation";
import { formatBytes, formatInteger } from "../../data/formatters";
import { Badge, type Column } from "../../ui";
import { MEDIA_NEXT_STEP_HINTS, type MediaTaskRow, statusTone } from "../model";

/**
 * Billing reason and recharge link of a failed media task. The proxy already
 * validated `rechargeUrl`; the page re-checks it with the same rule (https, or
 * http on loopback, no credentials) and shows anything else as inert text.
 */
export function MediaBilling({
	billingReason,
	rechargeUrl,
}: {
	billingReason: string | null | undefined;
	rechargeUrl: string | null | undefined;
}) {
	if (!billingReason && !rechargeUrl) return null;
	const href = externalLinkUrl(rechargeUrl);
	return (
		<span className="od-media-billing micro">
			{billingReason && (
				<span>
					<strong>Billing:</strong> <span title={billingReason}>{billingReason.replaceAll("_", " ")}</span>
				</span>
			)}
			{href ? (
				<a className="od-media-recharge" href={href} target="_blank" rel="noopener noreferrer">
					Recharge ↗
				</a>
			) : rechargeUrl ? (
				<span className="od-media-recharge-text dim" title="Not a safe link; copy it only if you trust it.">
					Recharge: <span className="mono">{rechargeUrl}</span>
				</span>
			) : null}
		</span>
	);
}

/**
 * Columns for the daemon's `ProjectMediaTask` rows, shared by the project
 * workspace and the Media tab. Rows come from `mediaTaskRows`, so the React
 * key is always `taskId` and file/error fields are already narrowed.
 */
export const OD_MEDIA_TASK_COLUMNS: readonly Column<MediaTaskRow>[] = [
	{
		key: "task",
		header: "Task",
		render: row => (
			<span className="od-media-task-id">
				<span className="mono micro truncate">{row.taskId}</span>
				{row.surface && <span className="micro dim">{row.surface}</span>}
			</span>
		),
	},
	{
		key: "model",
		header: "Model",
		render: row => <span className="mono micro truncate">{row.model ?? "—"}</span>,
	},
	{
		key: "status",
		header: "Status",
		render: row => <Badge tone={statusTone(row.status)}>{row.status}</Badge>,
	},
	{
		key: "progress",
		header: "Progress",
		align: "right",
		sort: row => row.progressCount,
		render: row => formatInteger(row.progressCount),
	},
	{
		key: "file",
		header: "File",
		wrap: true,
		render: row =>
			row.fileName ? (
				<span className="od-media-task-file">
					<span className="od-chips">
						<span className="mono truncate">{row.fileName}</span>
						{row.placeholder && <Badge tone="warn">placeholder</Badge>}
					</span>
					<span className="micro dim">
						{[row.fileSize === null ? null : formatBytes(row.fileSize), row.fileMime]
							.filter((value): value is string => value !== null)
							.join(" · ")}
					</span>
				</span>
			) : (
				<span className="dim">—</span>
			),
	},
	{
		key: "error",
		header: "Error",
		wrap: true,
		render: row =>
			row.errorMessage === null &&
			row.nextStep === null &&
			row.billingReason === null &&
			row.rechargeUrl === null ? (
				<span className="dim">—</span>
			) : (
				<span className="od-media-task-error">
					{row.nextStep && <Badge tone="warn">{row.nextStep}</Badge>}
					{row.nextStep && <span className="micro dim">{MEDIA_NEXT_STEP_HINTS[row.nextStep]}</span>}
					{row.errorMessage && (
						<span className="micro" title={row.errorMessage}>
							{row.errorMessage}
						</span>
					)}
					<MediaBilling billingReason={row.billingReason} rechargeUrl={row.rechargeUrl} />
				</span>
			),
	},
];
