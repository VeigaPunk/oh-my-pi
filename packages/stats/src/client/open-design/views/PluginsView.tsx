import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { ArrowLeft } from "lucide-react";
import { type FormEvent, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { formatInteger, formatRelativeTime, formatTimestamp } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	JsonBlock,
	KeyValues,
	LabelCell,
	Modal,
	QueryView,
	SearchInput,
	Skeleton,
	Table,
	TableSkeleton,
} from "../../ui";
import {
	applyOdPlugin,
	createOdProject,
	getOdPlugin,
	getOdPlugins,
	installOdPlugin,
	startOdRun,
	uninstallOdPlugin,
} from "../api";
import { invalidateOdQueries, useOdGeneration } from "../invalidate";
import { distinctValues, matchesQuery, toMillis } from "../model";
import { ActionStatus, Field, MetaChips, type OdViewProps, useAction, writeErrorText } from "../shared";
import type { OdPlugin, OdPluginApplyResult } from "../types";
import "./plugins.css";

/** Plugin rows rendered at once; the daemon list runs to hundreds of entries. */
const LIST_LIMIT = 100;
const ANY = "all";

const PLUGIN_COLUMNS: readonly Column<OdPlugin>[] = [
	{
		key: "title",
		header: "Plugin",
		sort: plugin => plugin.title ?? plugin.manifest?.title ?? plugin.id,
		render: plugin => (
			<LabelCell
				primary={plugin.title ?? plugin.manifest?.title ?? plugin.id}
				secondary={<span className="mono">{plugin.id}</span>}
			/>
		),
	},
	{
		key: "version",
		header: "Version",
		sort: plugin => plugin.version ?? "",
		render: plugin => <span className="mono">{plugin.version ?? "—"}</span>,
	},
	{
		key: "sourceKind",
		header: "Source",
		sort: plugin => plugin.sourceKind ?? "",
		render: plugin => plugin.sourceKind ?? "—",
	},
	{
		key: "trust",
		header: "Trust",
		sort: plugin => plugin.trust ?? "",
		render: plugin =>
			plugin.trust ? (
				<Badge tone={plugin.trust === "bundled" || plugin.trust === "trusted" ? "ok" : "warn"}>
					{plugin.trust}
				</Badge>
			) : (
				<span className="dim">—</span>
			),
	},
	{
		key: "capabilities",
		header: "Capabilities",
		align: "right",
		sort: plugin => plugin.capabilitiesGranted?.length ?? 0,
		render: plugin => formatInteger(plugin.capabilitiesGranted?.length ?? 0),
	},
	{
		key: "installed",
		header: "Installed",
		sort: plugin => toMillis(plugin.installedAt) ?? 0,
		render: plugin => {
			const installedAt = toMillis(plugin.installedAt);
			return installedAt === null ? "—" : formatRelativeTime(installedAt);
		},
	},
];

export function PluginsView({ active, id, navigate }: OdViewProps) {
	const generation = useOdGeneration();
	const plugins = useQuery(["od", "plugins", generation], ({ signal }) => getOdPlugins(signal), {
		enabled: active && id === null,
	});
	const [search, setSearch] = useState("");
	const [sourceKind, setSourceKind] = useState(ANY);
	const [trust, setTrust] = useState(ANY);
	const [installOpen, setInstallOpen] = useState(false);
	const [source, setSource] = useState("");
	const [progress, setProgress] = useState<string | null>(null);
	const install = useAction();
	const installController = useRef<AbortController | null>(null);
	const query = useDeferredValue(search);

	const items = plugins.data;
	const sourceKinds = useMemo(() => distinctValues(items ?? [], plugin => plugin.sourceKind), [items]);
	const trusts = useMemo(() => distinctValues(items ?? [], plugin => plugin.trust), [items]);
	useEffect(() => {
		if (sourceKind !== ANY && !sourceKinds.includes(sourceKind)) setSourceKind(ANY);
		if (trust !== ANY && !trusts.includes(trust)) setTrust(ANY);
	}, [sourceKinds, sourceKind, trust, trusts]);

	useEffect(() => () => installController.current?.abort(), []);

	const filtered = useMemo(
		() =>
			(items ?? []).filter(
				plugin =>
					(sourceKind === ANY || plugin.sourceKind === sourceKind) &&
					(trust === ANY || plugin.trust === trust) &&
					matchesQuery(
						query,
						plugin.title,
						plugin.manifest?.title,
						plugin.id,
						plugin.manifest?.description,
						...(plugin.manifest?.tags ?? []),
					),
			),
		[items, query, sourceKind, trust],
	);

	const submitInstall = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const value = source.trim();
		if (!value) return;
		setProgress(null);
		installController.current?.abort();
		const controller = new AbortController();
		installController.current = controller;
		void install.run(async ({ isMounted }) => {
			try {
				await installOdPlugin(
					value,
					message => {
						if (isMounted()) setProgress(message);
					},
					controller.signal,
				);
			} finally {
				if (isMounted()) setProgress(null);
			}
			if (isMounted()) setSource(previous => (previous.trim() === value ? "" : previous));
			return `Installed ${value}`;
		});
	};

	if (id !== null) {
		return <PluginDetail key={id} id={id} active={active} navigate={navigate} />;
	}

	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card
				title="Plugins"
				description="Installed Open Design plugins, from bundled catalog entries to local installs."
				flush
				stale={plugins.stale}
			>
				<div className="od-toolbar od-plugin-toolbar">
					<SearchInput value={search} onChange={setSearch} placeholder="Search plugins" label="Search plugins" />
					<select
						className="input od-plugin-filter"
						aria-label="Filter by source kind"
						value={sourceKind}
						onChange={event => setSourceKind(event.target.value)}
					>
						<option value={ANY}>All sources</option>
						{sourceKinds.map(value => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
					<select
						className="input od-plugin-filter"
						aria-label="Filter by trust"
						value={trust}
						onChange={event => setTrust(event.target.value)}
					>
						<option value={ANY}>All trust levels</option>
						{trusts.map(value => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
					<span className="micro dim od-plugin-count">
						{formatInteger(filtered.length)} of {formatInteger(items?.length ?? 0)}
					</span>
				</div>
				<QueryView
					query={plugins}
					skeleton={<TableSkeleton rows={8} />}
					isEmpty={data => data.length === 0}
					empty={
						<EmptyState
							title="No plugins installed"
							hint="Install one below from a Git URL, a local folder, or a marketplace id."
						/>
					}
				>
					{() => (
						<Table
							rows={filtered}
							rowKey={plugin => plugin.id}
							columns={PLUGIN_COLUMNS}
							limit={LIST_LIMIT}
							onRowClick={plugin => navigate({ tab: "plugins", id: plugin.id })}
							empty={
								<EmptyState
									title="No plugins match these filters"
									hint="Clear the search or pick another source or trust level."
								/>
							}
						/>
					)}
				</QueryView>
			</Card>

			<Card
				title="Install plugin"
				description="Add a plugin from a Git URL, a local folder, or a marketplace id."
				actions={
					installOpen ? (
						<button
							type="button"
							className="btn"
							data-variant="ghost"
							data-size="sm"
							disabled={install.pending}
							onClick={() => setInstallOpen(false)}
						>
							Hide
						</button>
					) : undefined
				}
			>
				{installOpen ? (
					<form className="od-form" onSubmit={submitInstall}>
						<Field
							label="Source"
							hint={
								<>
									Accepts a Git URL (<span className="mono">https://…</span>,{" "}
									<span className="mono">github:owner/repo</span>), an absolute local path, or a marketplace
									plugin id.
								</>
							}
						>
							<input
								className="input"
								value={source}
								placeholder="github:owner/repo"
								onChange={event => setSource(event.target.value)}
							/>
						</Field>
						<div className="od-actions">
							<button
								type="submit"
								className="btn"
								data-variant="primary"
								data-size="sm"
								disabled={install.pending || source.trim() === ""}
							>
								{install.pending ? "Installing…" : "Install plugin"}
							</button>
							<ActionStatus action={install} />
							{install.pending && progress !== null && <span className="micro dim">{progress}</span>}
						</div>
					</form>
				) : (
					<div className="od-actions">
						<button
							type="button"
							className="btn"
							data-size="sm"
							aria-expanded={false}
							onClick={() => setInstallOpen(true)}
						>
							Install a plugin
						</button>
					</div>
				)}
			</Card>
		</div>
	);
}

interface PluginDetailProps {
	id: string;
	active: boolean;
	navigate: OdViewProps["navigate"];
}

function PluginDetail({ id, active, navigate }: PluginDetailProps) {
	const generation = useOdGeneration();
	const plugin = useQuery(["od", "plugin", generation, id], ({ signal }) => getOdPlugin(id, signal), {
		enabled: active,
	});

	return (
		<div className="stack" style={{ gap: 12 }}>
			<button
				type="button"
				className="btn od-back"
				data-variant="ghost"
				data-size="sm"
				onClick={() => navigate({ tab: "plugins", id: null })}
			>
				<ArrowLeft size={13} /> Back
			</button>
			<QueryView query={plugin} skeleton={<DetailSkeleton />}>
				{item => <PluginDetailBody plugin={item} navigate={navigate} />}
			</QueryView>
		</div>
	);
}

function PluginDetailBody({ plugin, navigate }: { plugin: OdPlugin; navigate: OdViewProps["navigate"] }) {
	const apply = useAction();
	const uninstall = useAction();
	const [applyResult, setApplyResult] = useState<OdPluginApplyResult | null>(null);
	const [started, setStarted] = useState<{ projectId: string; projectName: string; runId: string | null } | null>(
		null,
	);
	const [confirming, setConfirming] = useState(false);
	const title = plugin.title ?? plugin.manifest?.title ?? plugin.id;
	const description = plugin.manifest?.description;
	const installedAt = toMillis(plugin.installedAt);
	const updatedAt = toMillis(plugin.updatedAt);

	/**
	 * Applying is preparation, not persistence: the daemon renders the plugin's
	 * brief and project patch and writes nothing. The new project pins the
	 * plugin (the daemon then stores an applied-plugin snapshot) and the run the
	 * brief was written for starts on it, so the plugin is really applied.
	 */
	const startWithPlugin = () => {
		setStarted(null);
		void apply.run(async ({ isMounted }) => {
			const result = await applyOdPlugin(plugin.id);
			setApplyResult(result);
			const brief = typeof result.query === "string" ? result.query.trim() : "";
			if (brief === "") throw new Error("The plugin returned no prompt to run.");
			const patch = result.projectMetadata ?? {};
			const project = await createOdProject({
				name: (typeof patch.name === "string" && patch.name.trim()) || title,
				...(typeof patch.skillId === "string" ? { skillId: patch.skillId } : {}),
				...(typeof patch.designSystemId === "string" ? { designSystemId: patch.designSystemId } : {}),
				pluginId: plugin.id,
			});
			// The project exists from here on, so its shortcut stays even if the run fails.
			invalidateOdQueries();
			setStarted({ projectId: project.id, projectName: project.name, runId: null });
			let runId: string;
			try {
				runId = (await startOdRun({ projectId: project.id, message: brief })).runId;
			} catch (error) {
				throw new Error(`Created ${project.name}, but its run did not start: ${writeErrorText(toError(error))}`);
			}
			if (isMounted()) setStarted({ projectId: project.id, projectName: project.name, runId });
			return `Created ${project.name} and started its run`;
		});
	};

	const uninstallNow = () => {
		setConfirming(false);
		void uninstall.run(async ({ isMounted }) => {
			await uninstallOdPlugin(plugin.id);
			if (isMounted()) navigate({ tab: "plugins", id: null });
			return "Plugin uninstalled.";
		});
	};

	return (
		<>
			<Card
				title={title}
				description={<span className="mono">{plugin.id}</span>}
				actions={plugin.version ? <Badge mono>{`v${plugin.version}`}</Badge> : undefined}
			>
				<div className="stack" style={{ gap: 16 }}>
					<KeyValues
						items={[
							{ key: "source", label: "Source", value: plugin.source ?? "—" },
							{ key: "sourceKind", label: "Source kind", value: plugin.sourceKind ?? "—" },
							{
								key: "trust",
								label: "Trust",
								value: plugin.trust ? (
									<Badge tone={plugin.trust === "bundled" || plugin.trust === "trusted" ? "ok" : "warn"}>
										{plugin.trust}
									</Badge>
								) : (
									"—"
								),
							},
							{
								key: "marketplaceTrust",
								label: "Marketplace trust",
								value: plugin.marketplaceTrust ?? "—",
							},
							{
								key: "installed",
								label: "Installed",
								value: installedAt === null ? "—" : formatTimestamp(installedAt),
							},
							{ key: "updated", label: "Updated", value: updatedAt === null ? "—" : formatTimestamp(updatedAt) },
						]}
					/>
					<div className="stack" style={{ gap: 6 }}>
						<span className="section-label" style={{ marginBottom: 0 }}>
							Capabilities granted
						</span>
						{plugin.capabilitiesGranted && plugin.capabilitiesGranted.length > 0 ? (
							<MetaChips items={plugin.capabilitiesGranted} />
						) : (
							<span className="micro dim">None granted.</span>
						)}
					</div>
					{description !== undefined && <p className="od-plugin-description">{description}</p>}
				</div>
			</Card>

			<Card
				title="Start a project with this plugin"
				description="Open Design creates a project for the plugin, pins it there, and starts a run with the plugin's own brief."
			>
				<div className="od-actions">
					<button
						type="button"
						className="btn"
						data-variant="primary"
						data-size="sm"
						disabled={apply.pending || uninstall.pending}
						onClick={startWithPlugin}
					>
						{apply.pending ? "Starting…" : "Create project and run"}
					</button>
					<ActionStatus action={apply} />
				</div>
				{started !== null && (
					<div className="od-actions">
						{started.runId !== null && (
							<button
								type="button"
								className="btn"
								data-size="sm"
								onClick={() => navigate({ tab: "runs", id: started.runId })}
							>
								Open run
							</button>
						)}
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							onClick={() => navigate({ tab: "projects", id: started.projectId })}
						>
							Open {started.projectName}
						</button>
					</div>
				)}
				{applyResult !== null && (
					<div className="od-plugin-apply-result">
						<JsonBlock data={applyResult} title="Apply result" />
					</div>
				)}
			</Card>

			<Card title="Manifest" description="The plugin manifest the daemon recorded at install time.">
				{plugin.manifest !== undefined ? (
					<JsonBlock data={plugin.manifest} title="Manifest" initialCollapsed />
				) : (
					<span className="micro dim">The daemon did not return a manifest for this plugin.</span>
				)}
			</Card>

			<Card
				title="Uninstall"
				description="Remove this plugin from the daemon. Projects it was applied to are not changed."
			>
				<div className="od-actions">
					<button
						type="button"
						className="btn"
						data-variant="danger"
						data-size="sm"
						disabled={apply.pending || uninstall.pending}
						onClick={() => setConfirming(true)}
					>
						Uninstall plugin
					</button>
					<ActionStatus action={uninstall} />
				</div>
				<Modal
					open={confirming}
					title={`Uninstall ${title}?`}
					onClose={() => setConfirming(false)}
					primaryAction={{
						label: uninstall.pending ? "Uninstalling…" : "Uninstall",
						disabled: uninstall.pending,
						onClick: uninstallNow,
					}}
				>
					<p className="muted" style={{ margin: 0 }}>
						This removes <span className="mono">{plugin.id}</span> from this Open Design daemon. Projects it was
						applied to are not changed.
					</p>
				</Modal>
			</Card>
		</>
	);
}

function DetailSkeleton() {
	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card>
				<div className="stack" style={{ gap: 10 }}>
					<Skeleton width="40%" height={20} />
					<Skeleton width="22%" height={12} />
					<Skeleton width="100%" height={64} style={{ borderRadius: 8 }} />
				</div>
			</Card>
			<Card>
				<Skeleton height={120} style={{ borderRadius: 8 }} />
			</Card>
		</div>
	);
}
