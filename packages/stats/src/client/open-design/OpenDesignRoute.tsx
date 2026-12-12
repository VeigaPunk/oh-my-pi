import { useCallback, useEffect, useState } from "react";
import { isDialogOpen, isTypingTarget } from "../app/keys";
import { useQuery } from "../data/query";
import { Badge, Dot, PageHeader } from "../ui";
import { getOdStatus } from "./api";
import { canWriteOpenDesign, onOdSessionChange } from "./client";
import { useOdGeneration } from "./invalidate";
import { buildOdPath, OD_TABS, type OdLocation, type OdTab, parseOdPath } from "./model";
import type { OdViewProps } from "./shared";
import { AgentsView } from "./views/AgentsView";
import { BrandsView } from "./views/BrandsView";
import { DesignSystemsView } from "./views/DesignSystemsView";
import { ImportView } from "./views/ImportView";
import { LiveArtifactsView } from "./views/LiveArtifactsView";
import { MediaView } from "./views/MediaView";
import { OverviewView } from "./views/OverviewView";
import { PluginsView } from "./views/PluginsView";
import { ProjectsView } from "./views/ProjectsView";
import { RoutinesView } from "./views/RoutinesView";
import { RunsView } from "./views/RunsView";
import { SkillsView } from "./views/SkillsView";
import { TemplatesView } from "./views/TemplatesView";
import "./open-design.css";

export interface OpenDesignRouteProps {
	active: boolean;
	/** `od` hash parameter: `<tab>[/<id>]`. */
	path: string | null;
	onPathChange: (path: string | null, replace?: boolean) => void;
}

/** Status refresh cadence while the page is open. */
const STATUS_POLL_MS = 15_000;

/**
 * Open Design workspace: everything the local OD daemon exposes, read through
 * the stats server's `/api/open-design` proxy. `[` / `]` step between tabs.
 */
export function OpenDesignRoute({ active, path, onPathChange }: OpenDesignRouteProps) {
	const location = parseOdPath(path);
	const generation = useOdGeneration();
	const status = useQuery(["od", "status", generation], ({ signal }) => getOdStatus(signal), {
		enabled: active,
		pollMs: STATUS_POLL_MS,
	});
	const [writable, setWritable] = useState<boolean | null>(null);
	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		void canWriteOpenDesign().then(value => {
			if (!cancelled) setWritable(value);
		});
		// Every write reports whether it could get a token, so the read-only
		// notice follows a dashboard that came back (or went away) while open.
		const unsubscribe = onOdSessionChange(setWritable);
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [active]);
	const navigate = useCallback(
		(next: OdLocation, replace = false) => onPathChange(buildOdPath(next), replace),
		[onPathChange],
	);
	const selectTab = useCallback((tab: OdTab) => navigate({ tab, id: null }), [navigate]);

	useEffect(() => {
		if (!active) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
			if (isTypingTarget(e.target) || isDialogOpen()) return;
			if (e.key !== "[" && e.key !== "]") return;
			const index = OD_TABS.findIndex(t => t.id === location.tab);
			const next = OD_TABS[(index + (e.key === "]" ? 1 : OD_TABS.length - 1)) % OD_TABS.length];
			e.preventDefault();
			selectTab(next.id);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [active, location.tab, selectTab]);

	const reachable = status.data?.reachable;
	const viewProps = (tab: OdTab): OdViewProps => ({
		active: active && location.tab === tab,
		id: location.tab === tab ? location.id : null,
		navigate,
	});

	return (
		<div className="page od-page">
			<PageHeader
				title="Open Design"
				description="Projects, runs, design systems and the rest of your local Open Design workspace."
				actions={
					status.data ? (
						<Badge tone={reachable ? "ok" : "bad"}>
							<Dot tone={reachable ? "live" : "bad"} pulse={reachable} />
							{reachable ? `daemon ${status.data.version ?? "online"}` : "daemon unreachable"}
						</Badge>
					) : undefined
				}
			/>
			{writable === false && (
				<div className="od-readonly rise" role="status">
					Open Design is only available when this dashboard is opened on this machine. Reached through a network
					address, tunnel or proxy, the stats server refuses Open Design requests. Open it at{" "}
					<span className="mono">localhost</span> or <span className="mono">127.0.0.1</span>; from another machine,
					forward the port with <span className="mono">ssh -L</span> and open it at{" "}
					<span className="mono">localhost</span>.
				</div>
			)}
			<nav className="od-tabs rise" aria-label="Open Design sections">
				{OD_TABS.map(tab => (
					<button
						key={tab.id}
						type="button"
						className="od-tab"
						data-active={tab.id === location.tab}
						aria-current={tab.id === location.tab ? "page" : undefined}
						onClick={() => selectTab(tab.id)}
					>
						{tab.label}
					</button>
				))}
				<span className="od-tabs-hint micro" aria-hidden="true">
					<span className="kbd">[</span> <span className="kbd">]</span>
				</span>
			</nav>
			{renderTab(location.tab, viewProps(location.tab), status.data ?? null, status.error, status.refetch)}
		</div>
	);
}

function renderTab(
	tab: OdTab,
	props: OdViewProps,
	status: Parameters<typeof OverviewView>[0]["status"],
	statusError: Error | null,
	refetchStatus: () => void,
) {
	switch (tab) {
		case "overview":
			return <OverviewView {...props} status={status} statusError={statusError} onRetry={refetchStatus} />;
		case "projects":
			return <ProjectsView {...props} />;
		case "runs":
			return <RunsView {...props} />;
		case "design-systems":
			return <DesignSystemsView {...props} />;
		case "skills":
			return <SkillsView {...props} />;
		case "plugins":
			return <PluginsView {...props} />;
		case "templates":
			return <TemplatesView {...props} />;
		case "brands":
			return <BrandsView {...props} />;
		case "artifacts":
			return <LiveArtifactsView {...props} />;
		case "media":
			return <MediaView {...props} />;
		case "agents":
			return <AgentsView {...props} />;
		case "routines":
			return <RoutinesView {...props} />;
		case "import":
			return <ImportView {...props} />;
	}
}
