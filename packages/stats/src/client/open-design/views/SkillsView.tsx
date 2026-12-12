import { ArrowLeft } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";
import { formatInteger } from "../../data/formatters";
import { useQuery } from "../../data/query";
import {
	Card,
	type Column,
	EmptyState,
	KeyValues,
	LabelCell,
	QueryView,
	SearchInput,
	Table,
	TableSkeleton,
} from "../../ui";
import { getOdSkill, getOdSkills, odSkillExampleUrl } from "../api";
import { useOdGeneration } from "../invalidate";
import { distinctValues, matchesQuery } from "../model";
import { MetaChips, type OdViewProps, SandboxFrame } from "../shared";
import type { OdSkill } from "../types";
import "./catalog.css";

/** Table rows rendered at once; the Table's own "Show more" adds another page. */
const TABLE_LIMIT = 100;

const COLUMNS: readonly Column<OdSkill>[] = [
	{
		key: "name",
		header: "Name",
		render: skill => <LabelCell primary={skill.name} secondary={skill.id} />,
	},
	{ key: "category", header: "Category", render: skill => text(skill.category) },
	{ key: "mode", header: "Mode", render: skill => text(skill.mode) },
	{ key: "surface", header: "Surface", render: skill => text(skill.surface) },
	{ key: "previewType", header: "Preview", render: skill => text(skill.previewType) },
	{ key: "source", header: "Source", render: skill => text(skill.source) },
];

export function SkillsView({ active, id, navigate }: OdViewProps) {
	if (id) return <SkillDetail key={id} active={active} id={id} navigate={navigate} />;
	return <SkillsList active={active} navigate={navigate} />;
}

function SkillsList({ active, navigate }: Pick<OdViewProps, "active" | "navigate">) {
	const generation = useOdGeneration();
	const skills = useQuery(["od", "skills", generation], ({ signal }) => getOdSkills(signal), { enabled: active });
	const [search, setSearch] = useState("");
	const [category, setCategory] = useState("");
	const [mode, setMode] = useState("");
	const query = useDeferredValue(search);

	const items = skills.data ?? [];
	const categories = useMemo(() => distinctValues(items, skill => skill.category), [items]);
	const modes = useMemo(() => distinctValues(items, skill => skill.mode), [items]);
	const matching = useMemo(
		() =>
			items.filter(
				skill =>
					(!category || skill.category === category) &&
					(!mode || skill.mode === mode) &&
					matchesQuery(query, skill.name, skill.id, skill.description, (skill.triggers ?? []).join(" ")),
			),
		[items, category, mode, query],
	);

	const description = skills.data
		? matching.length === items.length
			? `${formatInteger(items.length)} skills`
			: `${formatInteger(matching.length)} of ${formatInteger(items.length)} skills`
		: undefined;

	return (
		<Card
			title="Skills"
			description={description}
			actions={
				<div className="od-toolbar">
					<SearchInput
						value={search}
						onChange={setSearch}
						placeholder="Search skills"
						label="Search skills"
						width={240}
					/>
					<select
						className="input"
						aria-label="Filter by category"
						value={category}
						onChange={event => setCategory(event.target.value)}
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
						aria-label="Filter by mode"
						value={mode}
						onChange={event => setMode(event.target.value)}
					>
						<option value="">All modes</option>
						{modes.map(value => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
				</div>
			}
			flush
			stale={skills.stale}
		>
			<QueryView
				query={skills}
				skeleton={<TableSkeleton rows={12} />}
				isEmpty={data => data.length === 0}
				empty={
					<EmptyState
						title="No skills found"
						hint="The Open Design daemon did not report any skills for this workspace."
					/>
				}
			>
				{() => (
					<Table
						rows={matching}
						rowKey={skill => skill.id}
						columns={COLUMNS}
						limit={TABLE_LIMIT}
						dense
						onRowClick={skill => navigate({ tab: "skills", id: skill.id })}
						empty={
							<EmptyState
								title="No matching skills"
								hint="Clear the search or filters to see the full catalog."
							/>
						}
					/>
				)}
			</QueryView>
		</Card>
	);
}

function SkillDetail({ active, id, navigate }: Pick<OdViewProps, "active" | "navigate"> & { id: string }) {
	const generation = useOdGeneration();
	const skill = useQuery(["od", "skill", generation, id], ({ signal }) => getOdSkill(id, signal), {
		enabled: active,
	});

	return (
		<div className="stack" style={{ gap: 12 }}>
			<button
				type="button"
				className="btn od-back"
				data-variant="ghost"
				data-size="sm"
				onClick={() => navigate({ tab: "skills", id: null })}
			>
				<ArrowLeft size={13} /> Back
			</button>
			<QueryView query={skill} skeleton={<TableSkeleton rows={10} />}>
				{detail => (
					<>
						<Card title={detail.name} description={<span className="mono">{detail.id}</span>}>
							<div className="stack" style={{ gap: 16 }}>
								<KeyValues
									items={[
										{ key: "id", label: "ID", value: <span className="mono">{detail.id}</span> },
										{ key: "mode", label: "Mode", value: text(detail.mode) },
										{ key: "surface", label: "Surface", value: text(detail.surface) },
										{ key: "category", label: "Category", value: text(detail.category) },
										{ key: "scenario", label: "Scenario", value: text(detail.scenario) },
										{ key: "source", label: "Source", value: text(detail.source) },
										{ key: "previewType", label: "Preview", value: text(detail.previewType) },
										{
											key: "designSystemRequired",
											label: "Design system required",
											value: detail.designSystemRequired ? "Yes" : "No",
										},
									]}
								/>
								{detail.triggers && detail.triggers.length > 0 && (
									<div>
										<div className="section-label">Triggers</div>
										<MetaChips items={detail.triggers} />
									</div>
								)}
								{detail.description && (
									<div>
										<div className="section-label">Description</div>
										<p className="od-long-text">{detail.description}</p>
									</div>
								)}
							</div>
						</Card>
						{detail.examplePrompt && (
							<Card title="Example prompt">
								<div className="stack" style={{ gap: 10 }}>
									<pre className="code-block">{detail.examplePrompt}</pre>
									<div className="od-actions">
										<button
											type="button"
											className="btn"
											data-variant="primary"
											data-size="sm"
											onClick={() => navigate({ tab: "runs", id: null })}
										>
											Go to Runs
										</button>
									</div>
								</div>
							</Card>
						)}
						{typeof detail.body === "string" && detail.body.length > 0 && (
							<Card title="Skill body" description="Source SKILL.md">
								<pre className="code-block">{detail.body}</pre>
							</Card>
						)}
						{detail.previewType && (
							<Card title="Example" description={`Rendered ${detail.previewType} preview`}>
								<SandboxFrame
									src={odSkillExampleUrl(detail.id)}
									title={`${detail.name} example`}
									height={520}
								/>
							</Card>
						)}
					</>
				)}
			</QueryView>
		</div>
	);
}

function text(value: string | null | undefined): string {
	return value && value.length > 0 ? value : "—";
}
