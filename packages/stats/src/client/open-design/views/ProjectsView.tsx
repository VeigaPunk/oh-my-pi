import { Plus, X } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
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
	Skeleton,
	Table,
	TableSkeleton,
} from "../../ui";
import { createOdProject, getOdDesignSystems, getOdProjects, getOdSkills } from "../api";
import { useOdGeneration } from "../invalidate";
import { matchesQuery, toMillis } from "../model";
import { ActionStatus, Field, type OdViewProps, useAction } from "../shared";
import type { OdProject } from "../types";
import { ProjectDetail, projectStatus, relativeTime } from "./ProjectDetail";
import "./projects.css";

const PROJECT_COLUMNS: readonly Column<OdProject>[] = [
	{
		key: "name",
		header: "Project",
		sort: project => project.name,
		render: project => <LabelCell primary={project.name} secondary={<span className="mono">{project.id}</span>} />,
	},
	{
		key: "skill",
		header: "Skill",
		render: project =>
			project.skillId ? <span className="mono micro">{project.skillId}</span> : <span className="dim">—</span>,
	},
	{
		key: "design-system",
		header: "Design system",
		render: project =>
			project.designSystemId ? (
				<span className="mono micro">{project.designSystemId}</span>
			) : (
				<span className="dim">—</span>
			),
	},
	{
		key: "status",
		header: "Status",
		render: project => {
			const status = projectStatus(project);
			return status ? <Badge tone={status.tone}>{status.text}</Badge> : <span className="dim">—</span>;
		},
	},
	{
		key: "updated",
		header: "Updated",
		sort: project => toMillis(project.updatedAt) ?? 0,
		render: project => relativeTime(project.updatedAt),
	},
	{
		key: "created",
		header: "Created",
		render: project => relativeTime(project.createdAt),
	},
];

/**
 * Projects tab: the create form and the project list. A project id in the
 * URL swaps the whole tab for that project's workspace.
 */
export function ProjectsView(props: OdViewProps) {
	if (props.id) {
		return (
			<ProjectDetail
				key={props.id}
				projectId={props.id}
				active={props.active}
				onBack={() => props.navigate({ tab: "projects", id: null })}
				onNavigate={props.navigate}
			/>
		);
	}
	return <ProjectsList active={props.active} navigate={props.navigate} />;
}

function ProjectsList({ active, navigate }: { active: boolean; navigate: OdViewProps["navigate"] }) {
	const generation = useOdGeneration();
	const projects = useQuery(["od", "projects", generation], ({ signal }) => getOdProjects(signal), {
		enabled: active,
	});
	const [query, setQuery] = useState("");

	const rows = useMemo(() => {
		const all = projects.data ?? [];
		return all.filter(project =>
			matchesQuery(query, project.name, project.id, project.skillId, project.designSystemId),
		);
	}, [projects.data, query]);

	const open = (project: OdProject) => navigate({ tab: "projects", id: project.id });

	return (
		<div className="stack" style={{ gap: 16 }}>
			<NewProjectCard active={active} onCreated={open} />
			<Card
				index={1}
				title="Projects"
				description={
					projects.data
						? `${formatInteger(projects.data.length)} ${projects.data.length === 1 ? "project" : "projects"} on the Open Design daemon.`
						: "Projects on the Open Design daemon."
				}
				actions={
					<SearchInput value={query} onChange={setQuery} placeholder="Search projects…" label="Search projects" />
				}
				flush
			>
				<QueryView
					query={projects}
					skeleton={<TableSkeleton rows={5} />}
					isEmpty={data => data.length === 0}
					empty={<EmptyState title="No projects yet" hint="Create one above, or start a run from the Runs tab." />}
				>
					{() => (
						<Table
							columns={PROJECT_COLUMNS}
							rows={rows}
							rowKey={project => project.id}
							onRowClick={open}
							initialSort={{ key: "updated", dir: "desc" }}
							empty={<EmptyState title="No matching projects" hint="Clear the search to see every project." />}
						/>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

function NewProjectCard({ active, onCreated }: { active: boolean; onCreated: (project: OdProject) => void }) {
	const generation = useOdGeneration();
	const [expanded, setExpanded] = useState(false);
	const [name, setName] = useState("");
	const [skillId, setSkillId] = useState("");
	const [designSystemId, setDesignSystemId] = useState("");
	const create = useAction();

	// Option lists are only read once the form is open.
	const skills = useQuery(["od", "skills", generation], ({ signal }) => getOdSkills(signal), {
		enabled: active && expanded,
	});
	const designSystems = useQuery(["od", "design-systems", generation], ({ signal }) => getOdDesignSystems(signal), {
		enabled: active && expanded,
	});

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmed = name.trim();
		if (!trimmed || create.pending) return;
		void create.run(async () => {
			const project = await createOdProject({
				name: trimmed,
				...(skillId ? { skillId } : {}),
				...(designSystemId ? { designSystemId } : {}),
			});
			onCreated(project);
			return `Created ${project.name}`;
		});
	};

	return (
		<Card
			index={0}
			title="New project"
			description={
				expanded
					? "Scaffold a project with an optional skill and design system."
					: "Create a project to start designing."
			}
			actions={
				<button
					type="button"
					className="btn"
					data-variant={expanded ? "ghost" : "primary"}
					data-size="sm"
					aria-expanded={expanded}
					onClick={() => setExpanded(open => !open)}
				>
					{expanded ? <X size={13} /> : <Plus size={13} />}
					{expanded ? "Cancel" : "New project"}
				</button>
			}
		>
			{!expanded && <p className="micro dim">Name is required; the skill and design system are optional.</p>}
			{expanded && (
				<form className="od-form" onSubmit={submit}>
					<div className="od-form-row">
						<Field label="Name">
							<input
								className="input"
								required
								value={name}
								onChange={event => setName(event.target.value)}
								placeholder="Landing page refresh"
							/>
						</Field>
						<Field label="Skill (optional)">
							<QueryView
								query={skills}
								skeleton={<Skeleton height={34} />}
								isEmpty={data => data.length === 0}
								empty={<EmptyState title="No skills" hint="Install skills in Open Design." />}
							>
								{data => (
									<select className="input" value={skillId} onChange={event => setSkillId(event.target.value)}>
										<option value="">No skill</option>
										{data.map(skill => (
											<option key={skill.id} value={skill.id}>
												{skill.name}
											</option>
										))}
									</select>
								)}
							</QueryView>
						</Field>
						<Field label="Design system (optional)">
							<QueryView
								query={designSystems}
								skeleton={<Skeleton height={34} />}
								isEmpty={data => data.length === 0}
								empty={<EmptyState title="No design systems" hint="Import one in Open Design." />}
							>
								{data => (
									<select
										className="input"
										value={designSystemId}
										onChange={event => setDesignSystemId(event.target.value)}
									>
										<option value="">No design system</option>
										{data.map(system => (
											<option key={system.id} value={system.id}>
												{system.title}
											</option>
										))}
									</select>
								)}
							</QueryView>
						</Field>
					</div>
					<div className="od-actions">
						<button
							type="submit"
							className="btn"
							data-variant="primary"
							disabled={create.pending || name.trim().length === 0}
						>
							<Plus size={13} /> Create project
						</button>
						<ActionStatus action={create} />
					</div>
				</form>
			)}
		</Card>
	);
}
