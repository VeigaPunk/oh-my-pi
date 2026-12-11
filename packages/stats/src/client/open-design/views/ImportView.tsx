import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { FolderOpen, Upload } from "lucide-react";
import { type DragEvent, type FormEvent, useId, useState } from "react";
import { importOdClaudeDesign, importOdFolder } from "../api";
import { formatBytes } from "../../data/formatters";
import { ActionStatus, Field, type OdViewProps, useAction } from "../shared";
import { Card, JsonBlock } from "../../ui";
import "./brands.css";

/** Narrow the daemon's import response to the created project id, if any. */
function importedProjectId(body: unknown): string | null {
	if (!isRecord(body)) return null;
	const project = body.project;
	if (isRecord(project) && typeof project.id === "string" && project.id.length > 0) return project.id;
	if (typeof body.id === "string" && body.id.length > 0) return body.id;
	if (typeof body.projectId === "string" && body.projectId.length > 0) return body.projectId;
	return null;
}

function OpenProjectButton({ navigate, projectId }: { navigate: OdViewProps["navigate"]; projectId: string }) {
	return (
		<div className="od-actions">
			<button
				type="button"
				className="btn"
				data-variant="primary"
				data-size="sm"
				onClick={() => navigate({ tab: "projects", id: projectId })}
			>
				<FolderOpen size={13} /> Open project
			</button>
		</div>
	);
}

function ClaudeDesignImport({ navigate }: { navigate: OdViewProps["navigate"] }) {
	const inputId = useId();
	const action = useAction();
	const [file, setFile] = useState<File | null>(null);
	const [result, setResult] = useState<unknown>(null);
	const projectId = importedProjectId(result);

	const pickFile = (next: File | null) => {
		setResult(null);
		setFile(next);
	};
	const onDrop = (event: DragEvent<HTMLLabelElement>) => {
		event.preventDefault();
		pickFile(event.dataTransfer.files[0] ?? null);
	};
	const importFile = () => {
		if (file === null) return;
		setResult(null);
		void action.run(async () => {
			const response = await importOdClaudeDesign(file);
			setResult(response);
			return "Import complete";
		});
	};

	return (
		<Card
			index={0}
			title="Claude Design export"
			description="Upload a .zip export to create a new project you can keep editing."
		>
			<div className="od-form">
				<input
					id={inputId}
					type="file"
					accept=".zip,application/zip"
					className="sr-only"
					onChange={event => pickFile(event.currentTarget.files?.[0] ?? null)}
				/>
				<label
					className="od-dropzone"
					htmlFor={inputId}
					onDragOver={event => event.preventDefault()}
					onDrop={onDrop}
				>
					<Upload size={18} className="od-dropzone-icon" />
					<span>Drop a Claude Design .zip here, or choose a file.</span>
					<span className="od-dropzone-hint">Only .zip archives are imported.</span>
				</label>
				{file !== null && (
					<div className="od-picked">
						<span className="truncate">{file.name}</span>
						<span className="micro dim">{formatBytes(file.size)}</span>
					</div>
				)}
				<div className="od-actions">
					<button
						type="button"
						className="btn"
						data-variant="primary"
						data-size="sm"
						onClick={importFile}
						disabled={file === null || action.pending}
					>
						<Upload size={13} /> Import
					</button>
					<ActionStatus action={action} />
				</div>
				{projectId !== null && <OpenProjectButton navigate={navigate} projectId={projectId} />}
				{result !== null && <JsonBlock data={result} title="Import response" />}
			</div>
		</Card>
	);
}

function FolderImport({ navigate }: { navigate: OdViewProps["navigate"] }) {
	const action = useAction();
	const [path, setPath] = useState("");
	const [name, setName] = useState("");
	const [formError, setFormError] = useState<string | null>(null);
	const [result, setResult] = useState<unknown>(null);
	const projectId = importedProjectId(result);

	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmedPath = path.trim();
		if (!trimmedPath) {
			setFormError("Enter the absolute path of the folder to import.");
			return;
		}
		if (!trimmedPath.startsWith("/")) {
			setFormError("Enter an absolute path, starting with /.");
			return;
		}
		setFormError(null);
		setResult(null);
		void action.run(async () => {
			const response = await importOdFolder(trimmedPath, name.trim() || undefined);
			setResult(response);
			return "Folder imported";
		});
	};

	return (
		<Card index={1} title="Local folder" description="Work directly in an existing folder on this machine.">
			<form className="od-form" onSubmit={onSubmit}>
				<div className="od-form-row">
					<Field label="Folder path" hint="The folder path is read by the Open Design daemon on this machine.">
						<input
							className="input"
							value={path}
							onChange={event => setPath(event.target.value)}
							placeholder="/home/you/Projects/site"
							required
						/>
					</Field>
					<Field label="Project name" hint="Optional; defaults to the folder name.">
						<input
							className="input"
							value={name}
							onChange={event => setName(event.target.value)}
							placeholder="My site"
						/>
					</Field>
				</div>
				{formError !== null && (
					<div className="tone-bad micro" role="alert">
						{formError}
					</div>
				)}
				<div className="od-actions">
					<button type="submit" className="btn" data-variant="primary" data-size="sm" disabled={action.pending}>
						<Upload size={13} /> Import folder
					</button>
					<ActionStatus action={action} />
				</div>
				{projectId !== null && <OpenProjectButton navigate={navigate} projectId={projectId} />}
				{result !== null && <JsonBlock data={result} title="Import response" />}
			</form>
		</Card>
	);
}

export function ImportView({ navigate }: OdViewProps) {
	return (
		<div className="stack">
			<ClaudeDesignImport navigate={navigate} />
			<FolderImport navigate={navigate} />
		</div>
	);
}
