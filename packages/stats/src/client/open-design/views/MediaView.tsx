import { useState } from "react";
import { formatInteger } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	LabelCell,
	QueryView,
	SearchInput,
	Table,
	TableSkeleton,
} from "../../ui";
import { getOdMediaModels } from "../api";
import { useOdGeneration } from "../invalidate";
import { matchesQuery } from "../model";
import type { OdViewProps } from "../shared";
import type { OdMediaModel, OdMediaModels } from "../types";

type OdMediaProvider = NonNullable<OdMediaModels["providers"]>[number];

const PROVIDER_COLUMNS: readonly Column<OdMediaProvider>[] = [
	{
		key: "provider",
		header: "Provider",
		render: provider => <LabelCell primary={provider.label ?? provider.id} secondary={provider.id} />,
	},
	{
		key: "integrated",
		header: "Integrated",
		render: provider =>
			provider.integrated ? <Badge tone="ok">integrated</Badge> : <Badge tone="neutral">not integrated</Badge>,
	},
	{
		key: "hint",
		header: "Hint",
		wrap: true,
		render: provider => provider.hint ?? "—",
	},
];

const MODEL_COLUMNS: readonly Column<OdMediaModel>[] = [
	{
		key: "model",
		header: "Model",
		render: model => <LabelCell primary={model.label ?? model.id} secondary={model.id} />,
	},
	{
		key: "provider",
		header: "Provider",
		render: model => <span className="mono">{model.provider ?? "—"}</span>,
	},
	{
		key: "default",
		header: "Default",
		render: model => (model.default ? <Badge tone="accent">default</Badge> : "—"),
	},
	{
		key: "hint",
		header: "Hint",
		wrap: true,
		render: model => model.hint ?? "—",
	},
];

function totalModels(catalog: OdMediaModels): number {
	const image = catalog.image?.length ?? 0;
	const video = catalog.video?.length ?? 0;
	const audio = Object.values(catalog.audio ?? {}).reduce((sum, models) => sum + models.length, 0);
	return image + video + audio;
}

export function MediaView(props: OdViewProps) {
	const generation = useOdGeneration();
	const models = useQuery(["od", "media", generation], ({ signal }) => getOdMediaModels(signal), {
		enabled: props.active,
	});

	return (
		<div className="stack" style={{ gap: 12 }}>
			<QueryView
				query={models}
				skeleton={<TableSkeleton rows={8} />}
				isEmpty={catalog => totalModels(catalog) === 0 && !catalog.providers?.length && !catalog.aspects?.length}
				empty={
					<EmptyState
						title="No media catalogue"
						hint="The daemon reported no providers, models or aspect ratios."
					/>
				}
			>
				{catalog => <MediaCatalog catalog={catalog} />}
			</QueryView>
		</div>
	);
}

function MediaCatalog({ catalog }: { catalog: OdMediaModels }) {
	const [search, setSearch] = useState("");
	const query = search.trim();
	const matches = (model: OdMediaModel) => matchesQuery(query, model.label, model.id, model.provider);

	const image = (catalog.image ?? []).filter(matches);
	const video = (catalog.video ?? []).filter(matches);
	const audio = Object.entries(catalog.audio ?? {})
		.map(([kind, models]) => ({ kind, models: models.filter(matches) }))
		.filter(group => query === "" || group.models.length > 0);
	const total = totalModels(catalog);
	const shown = image.length + video.length + audio.reduce((sum, group) => sum + group.models.length, 0);
	const emptyModels = (kind: string) => (
		<EmptyState
			title={query ? `No matching ${kind} models` : `No ${kind} models`}
			hint={query ? "Clear the filter to see every model." : undefined}
		/>
	);

	return (
		<>
			<div className="od-toolbar">
				<SearchInput value={search} onChange={setSearch} placeholder="Filter models…" label="Filter media models" />
				{total > 0 && (
					<span className="micro muted">
						{formatInteger(shown)} of {formatInteger(total)} models
					</span>
				)}
			</div>

			<Card title="Providers" description="Media backends the daemon can generate through." flush>
				<Table
					columns={PROVIDER_COLUMNS}
					rows={catalog.providers ?? []}
					rowKey={provider => provider.id}
					empty={<EmptyState title="No providers reported" />}
				/>
			</Card>

			<Card title="Image models" description="Text-to-image and image editing models." flush>
				<Table columns={MODEL_COLUMNS} rows={image} rowKey={model => model.id} empty={emptyModels("image")} />
			</Card>

			<Card title="Video models" description="Text-to-video and image-to-video models." flush>
				<Table columns={MODEL_COLUMNS} rows={video} rowKey={model => model.id} empty={emptyModels("video")} />
			</Card>

			<Card title="Audio models" description="Music, speech and sound generation, grouped by kind.">
				{audio.length === 0 ? (
					<EmptyState
						title={query ? "No matching audio models" : "No audio models"}
						hint={query ? "Clear the filter to see every model." : undefined}
					/>
				) : (
					audio.map(group => (
						<div key={group.kind}>
							<h3 className="section-label">{group.kind}</h3>
							<Table
								columns={MODEL_COLUMNS}
								rows={group.models}
								rowKey={model => model.id}
								empty={emptyModels("audio")}
							/>
						</div>
					))
				)}
			</Card>

			<Card title="Aspects" description="Aspect ratios accepted by the media tools.">
				{catalog.aspects?.length ? (
					<div className="od-chips">
						{catalog.aspects.map(aspect => (
							<span key={aspect} className="od-chip">
								{aspect}
							</span>
						))}
					</div>
				) : (
					<EmptyState title="No aspect ratios reported" />
				)}
			</Card>
		</>
	);
}
