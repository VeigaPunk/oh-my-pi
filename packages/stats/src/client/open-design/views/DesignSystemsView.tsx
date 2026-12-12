import { ArrowLeft, Plus } from "lucide-react";
import { type FormEvent, useDeferredValue, useEffect, useMemo, useState } from "react";
import { formatInteger } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Card,
	EmptyState,
	JsonBlock,
	QueryView,
	SearchInput,
	Segmented,
	type SegmentedOption,
	Skeleton,
} from "../../ui";
import {
	createOdProject,
	getOdDesignSystem,
	getOdDesignSystems,
	importOdDesignSystem,
	odDesignSystemPreviewUrl,
	odDesignSystemShowcaseUrl,
} from "../api";
import { useOdGeneration } from "../invalidate";
import { distinctValues, matchesQuery, safeCssColor } from "../model";
import { ActionStatus, Field, MetaChips, SandboxFrame, useAction, type OdViewProps } from "../shared";
import type { OdDesignSystem, OdDesignSystemImport } from "../types";
import "./design-systems.css";

/** Tiles rendered at once; "Show more" adds another page. */
const PAGE_SIZE = 120;

type DetailMode = "showcase" | "preview" | "design";
type ImportSource = OdDesignSystemImport["source"];

const DETAIL_OPTIONS: readonly SegmentedOption<DetailMode>[] = [
	{ value: "showcase", label: "Showcase" },
	{ value: "preview", label: "Preview" },
	{ value: "design", label: "DESIGN.md" },
];

const IMPORT_OPTIONS: readonly SegmentedOption<ImportSource>[] = [
	{ value: "github", label: "GitHub" },
	{ value: "local", label: "Local" },
	{ value: "shadcn", label: "shadcn" },
];

export function DesignSystemsView({ active, id, navigate }: OdViewProps) {
	if (id) return <DesignSystemDetail active={active} id={id} navigate={navigate} />;
	return <DesignSystemGallery active={active} navigate={navigate} />;
}

function DesignSystemGallery({ active, navigate }: Pick<OdViewProps, "active" | "navigate">) {
	const generation = useOdGeneration();
	const systems = useQuery(["od", "design-systems", generation], ({ signal }) => getOdDesignSystems(signal), {
		enabled: active,
	});

	return (
		<div className="stack" style={{ gap: 12 }}>
			<ImportCard />
			<Card title="Design systems" description="Curated visual languages available to Open Design projects.">
				<QueryView
					query={systems}
					skeleton={<GallerySkeleton />}
					isEmpty={items => items.length === 0}
					empty={<EmptyState title="No design systems yet" hint="Import one to add it to the catalog." />}
				>
					{items => <GalleryGrid items={items} navigate={navigate} />}
				</QueryView>
			</Card>
		</div>
	);
}

function GalleryGrid({ items, navigate }: { items: readonly OdDesignSystem[]; navigate: OdViewProps["navigate"] }) {
	const [search, setSearch] = useState("");
	const [category, setCategory] = useState("");
	const [surface, setSurface] = useState("");
	const [limit, setLimit] = useState(PAGE_SIZE);
	const query = useDeferredValue(search);

	const categories = useMemo(() => distinctValues(items, item => item.category), [items]);
	const surfaces = useMemo(() => distinctValues(items, item => item.surface), [items]);
	const filtered = useMemo(
		() =>
			items.filter(
				item =>
					(!category || item.category === category) &&
					(!surface || item.surface === surface) &&
					matchesQuery(query, item.title, item.id, item.category, item.summary),
			),
		[items, category, surface, query],
	);
	useEffect(() => {
		if (category && !categories.includes(category)) setCategory("");
		if (surface && !surfaces.includes(surface)) setSurface("");
	}, [categories, category, surface, surfaces]);
	const visible = filtered.slice(0, limit);

	const updateSearch = (value: string) => {
		setSearch(value);
		setLimit(PAGE_SIZE);
	};
	const updateCategory = (value: string) => {
		setCategory(value);
		setLimit(PAGE_SIZE);
	};
	const updateSurface = (value: string) => {
		setSurface(value);
		setLimit(PAGE_SIZE);
	};

	return (
		<div className="stack" style={{ gap: 12 }}>
			<div className="od-toolbar">
				<SearchInput
					value={search}
					onChange={updateSearch}
					placeholder="Search design systems"
					label="Search design systems"
				/>
				<select
					className="input"
					aria-label="Filter by category"
					value={category}
					onChange={event => updateCategory(event.target.value)}
				>
					<option value="">All categories</option>
					{categories.map(value => (
						<option key={value} value={value}>
							{value}
						</option>
					))}
				</select>
				<select
					className="input"
					aria-label="Filter by surface"
					value={surface}
					onChange={event => updateSurface(event.target.value)}
				>
					<option value="">All surfaces</option>
					{surfaces.map(value => (
						<option key={value} value={value}>
							{value}
						</option>
					))}
				</select>
				<span className="micro od-ds-count">
					{formatInteger(visible.length)} of {formatInteger(filtered.length)}
				</span>
			</div>
			{filtered.length === 0 ? (
				<EmptyState
					title="No matching design systems"
					hint="Clear the search or filters to see the whole catalog."
				/>
			) : (
				<>
					<div className="od-tile-grid">
						{visible.map(item => (
							<button
								key={item.id}
								type="button"
								className="od-tile"
								onClick={() => navigate({ tab: "design-systems", id: item.id })}
							>
								<Swatches colors={item.swatches} />
								<span className="od-tile-title">{item.title}</span>
								<MetaChips items={[item.category, item.surface, item.source]} />
								{item.summary && <span className="od-tile-body">{item.summary}</span>}
							</button>
						))}
					</div>
					{filtered.length > visible.length && (
						<button
							type="button"
							className="btn od-show-more"
							data-variant="ghost"
							data-size="sm"
							onClick={() => setLimit(value => value + PAGE_SIZE)}
						>
							Show more
						</button>
					)}
				</>
			)}
		</div>
	);
}

function DesignSystemDetail({ active, id, navigate }: Pick<OdViewProps, "active" | "navigate"> & { id: string }) {
	const generation = useOdGeneration();
	const system = useQuery(["od", "design-system", generation, id], ({ signal }) => getOdDesignSystem(id, signal), {
		enabled: active,
	});
	const [mode, setMode] = useState<DetailMode>("showcase");
	const create = useAction();

	const startProject = (designSystem: OdDesignSystem) => {
		void create.run(async ({ isMounted }) => {
			const project = await createOdProject({
				name: `${designSystem.title} study`,
				designSystemId: designSystem.id,
			});
			if (isMounted()) navigate({ tab: "projects", id: project.id });
			return "Project created";
		});
	};

	return (
		<div className="stack" style={{ gap: 12 }}>
			<button
				type="button"
				className="btn od-back"
				data-variant="ghost"
				data-size="sm"
				onClick={() => navigate({ tab: "design-systems", id: null })}
			>
				<ArrowLeft size={13} /> Back
			</button>
			<QueryView query={system} skeleton={<DetailSkeleton />}>
				{designSystem => (
					<>
						<Card
							title={designSystem.title}
							description={<span className="mono">{designSystem.id}</span>}
							actions={
								<button
									type="button"
									className="btn"
									data-variant="primary"
									data-size="sm"
									disabled={create.pending}
									onClick={() => startProject(designSystem)}
								>
									Start a project with this design system
								</button>
							}
						>
							<div className="stack od-ds-head">
								<MetaChips
									items={[
										designSystem.category,
										designSystem.surface,
										designSystem.source,
										designSystem.status,
									]}
								/>
								<Swatches colors={designSystem.swatches} large />
								<ActionStatus action={create} />
							</div>
						</Card>
						<Card
							title="Design system preview"
							description="Daemon-rendered showcase and preview, plus the raw DESIGN.md."
							actions={
								<Segmented
									options={DETAIL_OPTIONS}
									value={mode}
									onChange={setMode}
									size="sm"
									aria-label="Design system view"
								/>
							}
						>
							<div hidden={mode !== "showcase"}>
								<SandboxFrame
									src={odDesignSystemShowcaseUrl(designSystem.id)}
									title={`${designSystem.title} showcase`}
									height={640}
								/>
							</div>
							<div hidden={mode !== "preview"}>
								<SandboxFrame
									src={odDesignSystemPreviewUrl(designSystem.id)}
									title={`${designSystem.title} preview`}
									height={640}
								/>
							</div>
							<pre className="code-block" hidden={mode !== "design"}>
								{designSystem.body?.trim() || "No DESIGN.md body is available for this design system."}
							</pre>
						</Card>
					</>
				)}
			</QueryView>
		</div>
	);
}

function ImportCard() {
	const [open, setOpen] = useState(false);
	if (!open) {
		return (
			<div className="od-actions">
				<button
					type="button"
					className="btn"
					data-variant="ghost"
					data-size="sm"
					aria-expanded={false}
					onClick={() => setOpen(true)}
				>
					<Plus size={13} /> Import design system
				</button>
			</div>
		);
	}
	return <ImportForm onClose={() => setOpen(false)} />;
}

function ImportForm({ onClose }: { onClose: () => void }) {
	const [formError, setFormError] = useState<string | null>(null);
	const [source, setSource] = useState<ImportSource>("github");
	const [url, setUrl] = useState("");
	const [ref, setRef] = useState("");
	const [path, setPath] = useState("");
	const [result, setResult] = useState<unknown>(null);
	const action = useAction();

	const changeSource = (next: ImportSource) => {
		if (action.pending) return;
		setSource(next);
		setResult(null);
		setFormError(null);
		action.reset();
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmedUrl = url.trim();
		const trimmedPath = path.trim();
		let body: OdDesignSystemImport;
		if (source === "github") {
			if (!trimmedUrl) {
				setFormError("Enter a GitHub repository URL.");
				return;
			}
			const trimmedRef = ref.trim();
			body = trimmedRef
				? { source: "github", url: trimmedUrl, ref: trimmedRef }
				: { source: "github", url: trimmedUrl };
		} else if (source === "local") {
			if (!trimmedPath) {
				setFormError("Enter the local package path.");
				return;
			}
			body = { source: "local", path: trimmedPath };
		} else {
			if (!trimmedUrl) {
				setFormError("Enter a shadcn registry URL.");
				return;
			}
			body = { source: "shadcn", url: trimmedUrl };
		}
		setFormError(null);
		void action.run(async ({ isMounted }) => {
			const response = await importOdDesignSystem(body);
			if (isMounted()) setResult(response);
			return "Imported";
		});
	};

	return (
		<Card
			title="Import design system"
			description="Pull a design system from GitHub, a local package path, or a shadcn registry."
			actions={
				<button
					type="button"
					className="btn"
					data-variant="ghost"
					data-size="sm"
					disabled={action.pending}
					onClick={onClose}
				>
					Hide
				</button>
			}
		>
			<form className="od-form" onSubmit={submit}>
				<div className="od-field">
					<span className="od-field-label micro">Source</span>
					<Segmented
						options={IMPORT_OPTIONS}
						value={source}
						onChange={changeSource}
						size="sm"
						aria-label="Import source"
					/>
				</div>
				{source === "github" && (
					<div className="od-form-row">
						<Field label="Repository URL">
							<input
								className="input"
								type="url"
								required
								value={url}
								placeholder="https://github.com/owner/repo"
								onChange={event => setUrl(event.target.value)}
							/>
						</Field>
						<Field label="Ref (optional)" hint="Branch, tag, or commit. Empty uses the default branch.">
							<input
								className="input"
								value={ref}
								placeholder="main"
								onChange={event => setRef(event.target.value)}
							/>
						</Field>
					</div>
				)}
				{source === "local" && (
					<Field label="Absolute path" hint="A directory on the machine running the Open Design daemon.">
						<input
							className="input"
							required
							value={path}
							placeholder="/home/me/design-systems/acme"
							onChange={event => setPath(event.target.value)}
						/>
					</Field>
				)}
				{source === "shadcn" && (
					<Field label="Registry or theme URL" hint="Accepts a shadcn registry index or a single theme item.">
						<input
							className="input"
							type="url"
							required
							value={url}
							placeholder="https://"
							onChange={event => setUrl(event.target.value)}
						/>
					</Field>
				)}
				{formError && (
					<div className="tone-bad micro" role="alert">
						{formError}
					</div>
				)}
				<div className="od-actions">
					<button type="submit" className="btn" data-variant="primary" data-size="sm" disabled={action.pending}>
						Import
					</button>
					<ActionStatus action={action} />
				</div>
				{result !== null && <JsonBlock data={result} title="Import response" />}
			</form>
		</Card>
	);
}

function Swatches({ colors, large = false }: { colors?: readonly string[]; large?: boolean }) {
	const safe = (colors ?? [])
		.flatMap(color => {
			const value = safeCssColor(color);
			return value === null || (!value.startsWith("#") && !value.includes("(")) ? [] : [value];
		})
		.slice(0, 8);
	if (safe.length === 0) return null;
	// Daemon swatch lists may repeat a color; number the repeats so keys stay unique.
	const occurrences = new Map<string, number>();
	const swatches = safe.map(color => {
		const occurrence = occurrences.get(color) ?? 0;
		occurrences.set(color, occurrence + 1);
		return { color, key: `${color}-${occurrence}` };
	});
	return (
		<span className={large ? "od-swatches od-swatches-lg" : "od-swatches"}>
			{swatches.map(swatch => (
				<span key={swatch.key} className="od-swatch" style={{ background: swatch.color }} title={swatch.color} />
			))}
		</span>
	);
}

function GallerySkeleton() {
	return (
		<div className="od-tile-grid">
			{[1, 2, 3, 4, 5, 6, 7, 8].map(id => (
				<Skeleton key={id} height={128} style={{ borderRadius: 12 }} />
			))}
		</div>
	);
}

function DetailSkeleton() {
	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card>
				<div className="stack" style={{ gap: 10 }}>
					<Skeleton width="40%" height={20} />
					<Skeleton width="18%" height={12} />
					<Skeleton width="100%" height={44} style={{ borderRadius: 8 }} />
				</div>
			</Card>
			<Card>
				<Skeleton height={640} style={{ borderRadius: 8 }} />
			</Card>
		</div>
	);
}
