import { Check, Copy, Play, Plus } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { formatInteger, formatRelativeTime } from "../../data/formatters";
import { type QueryResult, useQuery } from "../../data/query";
import { Card, Drawer, EmptyState, KeyValues, QueryView, SearchInput, Segmented, TableSkeleton } from "../../ui";
import { createOdProject, getOdDesignTemplates, getOdPromptTemplates, getOdTemplates, odSkillExampleUrl } from "../api";
import { useOdGeneration } from "../invalidate";
import { matchesQuery, toMillis } from "../model";
import { ActionStatus, MetaChips, type OdViewProps, SandboxFrame, useAction } from "../shared";
import type { OdPromptTemplate, OdSkill, OdTemplate } from "../types";
import "./catalog.css";

type TemplateKind = "design" | "prompt" | "project";

/** Tiles rendered at once; "Show more" adds another page. */
const TILE_LIMIT = 120;

const KIND_OPTIONS = [
	{ value: "design", label: "Design templates" },
	{ value: "prompt", label: "Prompt templates" },
	{ value: "project", label: "Project templates" },
] as const;

const KIND_LABEL: Record<TemplateKind, string> = {
	design: "Design template",
	prompt: "Prompt template",
	project: "Project template",
};

const KIND_DESCRIPTION: Record<TemplateKind, string> = {
	design: "Rendering and layout templates available to Open Design projects.",
	prompt: "Prompt recipes for image and video agents, with reference thumbnails.",
	project: "Project snapshots you can seed a new design from.",
};

export function TemplatesView({ active, id, navigate }: OdViewProps) {
	const generation = useOdGeneration();
	const selection = parseSelection(id);
	const [kind, setKind] = useState<TemplateKind>(selection?.kind ?? "design");
	const selectedKind = selection?.kind ?? null;
	useEffect(() => {
		if (selectedKind !== null) setKind(selectedKind);
	}, [selectedKind]);
	const activeKind = selectedKind ?? kind;
	const [search, setSearch] = useState("");
	const deferredSearch = useDeferredValue(search);
	const [limit, setLimit] = useState(TILE_LIMIT);

	const designs = useQuery(["od", "designTemplates", generation], ({ signal }) => getOdDesignTemplates(signal), {
		enabled: active && activeKind === "design",
	});
	const prompts = useQuery(["od", "promptTemplates", generation], ({ signal }) => getOdPromptTemplates(signal), {
		enabled: active && activeKind === "prompt",
	});
	const projects = useQuery(["od", "templates", generation], ({ signal }) => getOdTemplates(signal), {
		enabled: active && activeKind === "project",
	});

	const selectedDesign =
		selection?.kind === "design" ? (designs.data?.find(item => item.id === selection.itemId) ?? null) : null;
	const selectedPrompt =
		selection?.kind === "prompt" ? (prompts.data?.find(item => item.id === selection.itemId) ?? null) : null;
	const selectedProject =
		selection?.kind === "project" ? (projects.data?.find(item => item.id === selection.itemId) ?? null) : null;

	const drawerTitle =
		selection === null
			? "Template"
			: selection.kind === "design"
				? (selectedDesign?.name ?? selection.itemId)
				: selection.kind === "prompt"
					? (selectedPrompt?.title ?? selection.itemId)
					: (selectedProject?.name ?? selectedProject?.title ?? selection.itemId);

	const updateSearch = (value: string) => {
		setSearch(value);
		setLimit(TILE_LIMIT);
	};
	const changeKind = (next: TemplateKind) => {
		setKind(next);
		setLimit(TILE_LIMIT);
		if (id !== null) navigate({ tab: "templates", id: null });
	};
	const closeDrawer = () => navigate({ tab: "templates", id: null });

	return (
		<div className="stack" style={{ gap: 12 }}>
			<Card
				title="Templates"
				description={KIND_DESCRIPTION[activeKind]}
				actions={
					<div className="od-toolbar">
						<Segmented
							options={KIND_OPTIONS}
							value={activeKind}
							onChange={changeKind}
							size="sm"
							aria-label="Template kind"
						/>
						<SearchInput
							value={search}
							onChange={updateSearch}
							placeholder="Search templates"
							label="Search templates"
							width={220}
						/>
					</div>
				}
			>
				{activeKind === "design" && (
					<DesignTemplates
						query={designs}
						search={deferredSearch}
						selectedId={selectedDesign?.id ?? null}
						limit={limit}
						onShowMore={() => setLimit(value => value + TILE_LIMIT)}
						navigate={navigate}
					/>
				)}
				{activeKind === "prompt" && (
					<PromptTemplates
						query={prompts}
						search={deferredSearch}
						selectedId={selectedPrompt?.id ?? null}
						limit={limit}
						onShowMore={() => setLimit(value => value + TILE_LIMIT)}
						navigate={navigate}
					/>
				)}
				{activeKind === "project" && (
					<ProjectTemplates
						query={projects}
						search={deferredSearch}
						selectedId={selectedProject?.id ?? null}
						limit={limit}
						onShowMore={() => setLimit(value => value + TILE_LIMIT)}
						navigate={navigate}
					/>
				)}
			</Card>

			<Drawer
				open={selection !== null}
				onClose={closeDrawer}
				title={drawerTitle}
				subtitle={selection ? KIND_LABEL[selection.kind] : undefined}
				width={640}
			>
				{selection?.kind === "design" && (
					<DesignTemplateDetail query={designs} id={selection.itemId} navigate={navigate} />
				)}
				{selection?.kind === "prompt" && (
					<PromptTemplateDetail query={prompts} id={selection.itemId} navigate={navigate} />
				)}
				{selection?.kind === "project" && (
					<ProjectTemplateDetail query={projects} id={selection.itemId} navigate={navigate} />
				)}
			</Drawer>
		</div>
	);
}

interface TemplateListProps<T> {
	query: QueryResult<T[]>;
	search: string;
	selectedId: string | null;
	limit: number;
	onShowMore: () => void;
	navigate: OdViewProps["navigate"];
}

function DesignTemplates({ query, search, selectedId, limit, onShowMore, navigate }: TemplateListProps<OdSkill>) {
	const matching = useMemo(
		() =>
			(query.data ?? []).filter(template =>
				matchesQuery(
					search,
					template.name,
					template.id,
					template.description,
					template.category,
					(template.triggers ?? []).join(" "),
				),
			),
		[query.data, search],
	);

	return (
		<QueryView
			query={query}
			skeleton={<TableSkeleton rows={8} />}
			isEmpty={data => data.length === 0}
			empty={
				<EmptyState
					title="No design templates found"
					hint="The Open Design daemon did not report any design templates for this workspace."
				/>
			}
		>
			{() =>
				matching.length === 0 ? (
					<EmptyState title="No matching design templates" hint="Clear the search to see the full catalog." />
				) : (
					<>
						<div className="od-tile-grid">
							{matching.slice(0, limit).map(template => (
								<button
									key={template.id}
									type="button"
									className="od-tile"
									data-selected={template.id === selectedId}
									onClick={() => navigate({ tab: "templates", id: `design:${template.id}` })}
								>
									<span className="od-tile-title">{template.name}</span>
									{template.description && <span className="od-tile-body">{template.description}</span>}
									<MetaChips
										items={[template.category, template.surface, template.mode, template.previewType]}
									/>
								</button>
							))}
						</div>
						{matching.length > limit && (
							<div className="od-catalog-more">
								<button type="button" className="btn" data-variant="ghost" data-size="sm" onClick={onShowMore}>
									Show more ({formatInteger(matching.length - limit)} remaining)
								</button>
							</div>
						)}
					</>
				)
			}
		</QueryView>
	);
}

function PromptTemplates({
	query,
	search,
	selectedId,
	limit,
	onShowMore,
	navigate,
}: TemplateListProps<OdPromptTemplate>) {
	const matching = useMemo(
		() =>
			(query.data ?? []).filter(template =>
				matchesQuery(
					search,
					template.title,
					template.id,
					template.summary,
					template.category,
					template.surface,
					(template.tags ?? []).join(" "),
					template.model,
					template.aspect,
				),
			),
		[query.data, search],
	);

	return (
		<QueryView
			query={query}
			skeleton={<TableSkeleton rows={8} />}
			isEmpty={data => data.length === 0}
			empty={
				<EmptyState
					title="No prompt templates found"
					hint="The Open Design daemon did not report any prompt templates."
				/>
			}
		>
			{() =>
				matching.length === 0 ? (
					<EmptyState title="No matching prompt templates" hint="Clear the search to see the full catalog." />
				) : (
					<>
						<div className="od-tile-grid">
							{matching.slice(0, limit).map(template => {
								const image = safeImageUrl(template.previewImageUrl);
								return (
									<button
										key={template.id}
										type="button"
										className="od-tile"
										data-selected={template.id === selectedId}
										onClick={() => navigate({ tab: "templates", id: `prompt:${template.id}` })}
									>
										{image && (
											<img
												className="od-template-thumb"
												src={image}
												alt=""
												loading="lazy"
												referrerPolicy="no-referrer"
											/>
										)}
										<span className="od-tile-title">{template.title}</span>
										{template.summary && <span className="od-tile-body">{template.summary}</span>}
										<MetaChips
											items={[template.category, template.surface, template.model, template.aspect]}
										/>
										{template.tags && template.tags.length > 0 && <MetaChips items={template.tags} />}
									</button>
								);
							})}
						</div>
						{matching.length > limit && (
							<div className="od-catalog-more">
								<button type="button" className="btn" data-variant="ghost" data-size="sm" onClick={onShowMore}>
									Show more ({formatInteger(matching.length - limit)} remaining)
								</button>
							</div>
						)}
					</>
				)
			}
		</QueryView>
	);
}

function ProjectTemplates({ query, search, selectedId, limit, onShowMore, navigate }: TemplateListProps<OdTemplate>) {
	const matching = useMemo(
		() =>
			(query.data ?? []).filter(template =>
				matchesQuery(
					search,
					template.name,
					template.title,
					template.id,
					template.description,
					template.summary,
					template.category,
				),
			),
		[query.data, search],
	);

	return (
		<QueryView
			query={query}
			skeleton={<TableSkeleton rows={8} />}
			isEmpty={data => data.length === 0}
			empty={
				<EmptyState
					title="No project templates found"
					hint="Save a project as a template in Open Design to see it here."
				/>
			}
		>
			{() =>
				matching.length === 0 ? (
					<EmptyState title="No matching project templates" hint="Clear the search to see the full catalog." />
				) : (
					<>
						<div className="od-tile-grid">
							{matching.slice(0, limit).map(template => {
								const created = createdLabel(template.createdAt);
								return (
									<button
										key={template.id}
										type="button"
										className="od-tile"
										data-selected={template.id === selectedId}
										onClick={() => navigate({ tab: "templates", id: `project:${template.id}` })}
									>
										<span className="od-tile-title">{template.name ?? template.title ?? template.id}</span>
										{(template.description ?? template.summary) && (
											<span className="od-tile-body">{template.description ?? template.summary}</span>
										)}
										<MetaChips items={[template.category, created]} />
									</button>
								);
							})}
						</div>
						{matching.length > limit && (
							<div className="od-catalog-more">
								<button type="button" className="btn" data-variant="ghost" data-size="sm" onClick={onShowMore}>
									Show more ({formatInteger(matching.length - limit)} remaining)
								</button>
							</div>
						)}
					</>
				)
			}
		</QueryView>
	);
}

function DesignTemplateDetail({
	query,
	id,
	navigate,
}: {
	query: QueryResult<OdSkill[]>;
	id: string;
	navigate: OdViewProps["navigate"];
}) {
	const action = useAction();
	return (
		<QueryView query={query} skeleton={<TableSkeleton rows={8} />}>
			{data => {
				const template = data.find(item => item.id === id);
				if (!template) {
					return <EmptyState title="Design template not found" hint={`No design template has the id “${id}”.`} />;
				}
				const createProject = (startRun: boolean) => {
					if (action.pending) return;
					void action.run(async () => {
						const project = await createOdProject({
							name: template.name || template.id,
							skillId: template.id,
						});
						navigate(startRun ? { tab: "runs", id: `new:${project.id}` } : { tab: "projects", id: project.id });
						return startRun ? `Created ${project.name}; open the run form to start.` : `Created ${project.name}`;
					});
				};
				return (
					<div className="stack" style={{ gap: 16 }}>
						<div className="od-actions">
							<button
								type="button"
								className="btn"
								data-variant="primary"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(false)}
							>
								<Plus size={13} /> Create project
							</button>
							<button
								type="button"
								className="btn"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(true)}
							>
								<Play size={13} /> Create &amp; open run form
							</button>
							<ActionStatus action={action} />
						</div>
						<KeyValues
							items={[
								{ key: "id", label: "ID", value: <span className="mono">{template.id}</span> },
								{ key: "category", label: "Category", value: template.category ?? "—" },
								{ key: "mode", label: "Mode", value: template.mode ?? "—" },
								{ key: "surface", label: "Surface", value: template.surface ?? "—" },
								{ key: "scenario", label: "Scenario", value: template.scenario ?? "—" },
								{ key: "source", label: "Source", value: template.source ?? "—" },
								{ key: "previewType", label: "Preview", value: template.previewType ?? "—" },
								{
									key: "designSystemRequired",
									label: "Design system required",
									value: template.designSystemRequired ? "Yes" : "No",
								},
							]}
						/>
						{template.triggers && template.triggers.length > 0 && (
							<div>
								<div className="section-label">Triggers</div>
								<MetaChips items={template.triggers} />
							</div>
						)}
						{template.description && <p className="od-long-text">{template.description}</p>}
						{template.examplePrompt && (
							<div className="stack" style={{ gap: 6 }}>
								<div className="section-label">Example prompt</div>
								<pre className="code-block">{template.examplePrompt}</pre>
							</div>
						)}
						{template.previewType && (
							<div className="stack" style={{ gap: 6 }}>
								<div className="section-label">Example</div>
								<SandboxFrame
									src={odSkillExampleUrl(template.id)}
									title={`${template.name} example`}
									height={520}
								/>
							</div>
						)}
					</div>
				);
			}}
		</QueryView>
	);
}

function PromptTemplateDetail({
	query,
	id,
	navigate,
}: {
	query: QueryResult<OdPromptTemplate[]>;
	id: string;
	navigate: OdViewProps["navigate"];
}) {
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState<string | null>(null);
	const copyTimer = useRef(0);
	const action = useAction();
	useEffect(() => () => window.clearTimeout(copyTimer.current), []);
	useEffect(() => {
		setCopied(false);
		setCopyError(null);
	}, [id]);

	return (
		<QueryView query={query} skeleton={<TableSkeleton rows={8} />}>
			{data => {
				const template = data.find(item => item.id === id);
				if (!template) {
					return <EmptyState title="Prompt template not found" hint={`No prompt template has the id “${id}”.`} />;
				}
				const image = safeImageUrl(template.previewImageUrl);
				const source = sourceLabel(template.source);
				const prompt = readPromptBody(template);
				const createProject = (startRun: boolean) => {
					if (action.pending) return;
					void action.run(async () => {
						const project = await createOdProject({ name: template.title || template.id });
						navigate(startRun ? { tab: "runs", id: `new:${project.id}` } : { tab: "projects", id: project.id });
						return startRun ? `Created ${project.name}; open the run form to start.` : `Created ${project.name}`;
					});
				};
				const copy = async () => {
					setCopied(false);
					setCopyError(null);
					window.clearTimeout(copyTimer.current);
					if (prompt === null) return;
					if (!navigator.clipboard?.writeText) {
						setCopyError(
							"Clipboard copy is unavailable in this browser context. Select and copy the prompt manually.",
						);
						return;
					}
					try {
						await navigator.clipboard.writeText(prompt);
						setCopied(true);
						copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
					} catch (err) {
						setCopied(false);
						setCopyError(
							err instanceof Error && err.message
								? err.message
								: "Clipboard copy failed. Select and copy the prompt manually.",
						);
					}
				};
				return (
					<div className="stack" style={{ gap: 16 }}>
						<div className="od-actions">
							<button
								type="button"
								className="btn"
								data-variant="primary"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(false)}
							>
								<Plus size={13} /> Create project
							</button>
							<button
								type="button"
								className="btn"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(true)}
							>
								<Play size={13} /> Create &amp; open run form
							</button>
							{(template.surface === "image" || template.surface === "video") && (
								<button
									type="button"
									className="btn"
									data-size="sm"
									onClick={() => navigate({ tab: "media", id: null })}
								>
									Open in Media
								</button>
							)}
							<ActionStatus action={action} />
						</div>
						<KeyValues
							items={[
								{ key: "id", label: "ID", value: <span className="mono">{template.id}</span> },
								{ key: "category", label: "Category", value: template.category ?? "—" },
								{ key: "surface", label: "Surface", value: template.surface ?? "—" },
								{ key: "model", label: "Model", value: template.model ?? "—" },
								{ key: "aspect", label: "Aspect", value: template.aspect ?? "—" },
								{ key: "source", label: "Source", value: source ?? "—" },
							]}
						/>
						{template.summary && <p className="od-long-text">{template.summary}</p>}
						{template.tags && template.tags.length > 0 && (
							<div>
								<div className="section-label">Tags</div>
								<MetaChips items={template.tags} />
							</div>
						)}
						{image && (
							<img
								className="od-template-preview"
								src={image}
								alt={template.title}
								loading="lazy"
								referrerPolicy="no-referrer"
							/>
						)}
						{prompt !== null && (
							<div className="stack" style={{ gap: 8 }}>
								<div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
									<div className="section-label">Prompt</div>
									<button type="button" className="btn" data-variant="primary" data-size="sm" onClick={copy}>
										{copied ? <Check size={13} /> : <Copy size={13} />}
										{copied ? "Copied" : "Copy prompt"}
									</button>
								</div>
								{copyError && (
									<span className="od-action-status tone-bad" role="alert">
										{copyError}
									</span>
								)}
								<pre className="code-block">{prompt}</pre>
							</div>
						)}
					</div>
				);
			}}
		</QueryView>
	);
}

function ProjectTemplateDetail({
	query,
	id,
	navigate,
}: {
	query: QueryResult<OdTemplate[]>;
	id: string;
	navigate: OdViewProps["navigate"];
}) {
	const action = useAction();
	return (
		<QueryView query={query} skeleton={<TableSkeleton rows={8} />}>
			{data => {
				const template = data.find(item => item.id === id);
				if (!template) {
					return (
						<EmptyState title="Project template not found" hint={`No project template has the id “${id}”.`} />
					);
				}
				const name = template.name ?? template.title ?? template.id;
				const description = template.description ?? template.summary;
				const createProject = (startRun: boolean) => {
					if (action.pending) return;
					void action.run(async () => {
						// `kind: "template"` + `templateId` is what makes the daemon copy the
						// saved snapshot's files into the new project; without it the project
						// is created empty and the template's design is silently lost.
						const project = await createOdProject({
							name,
							metadata: { kind: "template", templateId: template.id, templateLabel: name },
						});
						navigate(startRun ? { tab: "runs", id: `new:${project.id}` } : { tab: "projects", id: project.id });
						return startRun ? `Created ${project.name}; open the run form to start.` : `Created ${project.name}`;
					});
				};
				return (
					<div className="stack" style={{ gap: 16 }}>
						<div className="od-actions">
							<button
								type="button"
								className="btn"
								data-variant="primary"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(false)}
							>
								<Plus size={13} /> Create project
							</button>
							<button
								type="button"
								className="btn"
								data-size="sm"
								disabled={action.pending}
								onClick={() => createProject(true)}
							>
								<Play size={13} /> Create &amp; open run form
							</button>
							<ActionStatus action={action} />
						</div>
						<KeyValues
							items={[
								{ key: "id", label: "ID", value: <span className="mono">{template.id}</span> },
								{ key: "name", label: "Name", value: name },
								{ key: "category", label: "Category", value: template.category ?? "—" },
								{ key: "created", label: "Created", value: createdLabel(template.createdAt) ?? "—" },
							]}
						/>
						{description && <p className="od-long-text">{description}</p>}
					</div>
				);
			}}
		</QueryView>
	);
}

function parseSelection(id: string | null): { kind: TemplateKind; itemId: string } | null {
	if (!id) return null;
	const colon = id.indexOf(":");
	if (colon <= 0) return null;
	const prefix = id.slice(0, colon);
	const itemId = id.slice(colon + 1);
	if (itemId.length === 0) return null;
	if (prefix === "design" || prefix === "prompt" || prefix === "project") return { kind: prefix, itemId };
	return null;
}

/** Prompt bodies are stripped from the list; tolerate both names when a proxy includes them. */
function readPromptBody(template: OdPromptTemplate): string | null {
	if ("prompt" in template && typeof template.prompt === "string" && template.prompt.length > 0) {
		return template.prompt;
	}
	if ("body" in template && typeof template.body === "string" && template.body.length > 0) return template.body;
	return null;
}

/** Source is a string in the DTO but the daemon sends `{ repo, url, … }` for prompt templates. */
function sourceLabel(value: unknown): string | null {
	if (typeof value === "string") return value.length > 0 ? value : null;
	if (value === null || typeof value !== "object") return null;
	if ("repo" in value && typeof value.repo === "string") return value.repo;
	if ("url" in value && typeof value.url === "string") return value.url;
	return null;
}

/** Relative, proxied paths and HTTPS only; protocol-relative `//host` URLs are dropped too. */
function safeImageUrl(value: string | undefined): string | null {
	const url = value?.trim();
	if (!url) return null;
	if (url.startsWith("https://") || (url.startsWith("/") && !url.startsWith("//"))) return url;
	return null;
}

function createdLabel(value: number | undefined): string | null {
	const ms = toMillis(value);
	return ms === null ? null : formatRelativeTime(ms);
}
