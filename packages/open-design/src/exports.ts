/**
 * Export adapter for `POST /projects/:id/export`.
 *
 * `html` / `pdf` / `pptx` / `image` stream the daemon's rendered export;
 * `zip` streams the whole-project archive; `mp4` delivers an already-rendered
 * video from the project's raw files — no daemon video-export endpoint exists.
 * Every branch returns the daemon's streaming `Response` untouched.
 */

import { OpenDesignError, type OpenDesignClient, type OpenDesignRequest } from "./client";
import type { ExportFormat } from "./contract";
import { isProjectRelativePath, isRecord } from "./validation";

const EXPORT_FORMATS = ["html", "pdf", "pptx", "mp4", "zip", "image"] as const satisfies readonly ExportFormat[];

export async function handleExport(client: OpenDesignClient, options: OpenDesignRequest): Promise<Response> {
	const projectId = options.id;
	if (typeof projectId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(projectId) || /^\.+$/.test(projectId)) {
		throw badRequest("invalid project id");
	}
	const body = options.body;
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw badRequest("export body must be a JSON object");
	}
	const record = body as Record<string, unknown>;
	const format = record.format;
	if (typeof format !== "string" || !(EXPORT_FORMATS as readonly string[]).includes(format)) {
		throw badRequest(`format must be one of ${EXPORT_FORMATS.join(", ")}`);
	}
	let requested: string | undefined;
	if (record.fileName !== undefined) {
		if (typeof record.fileName !== "string") throw badRequest("fileName must be a string");
		requireProjectFilePath(record.fileName);
		requested = record.fileName;
	}

	const basePath = `/api/projects/${encodeURIComponent(projectId)}`;
	const signal = options.signal;

	if (format === "zip") {
		return client.send(`${basePath}/archive`, { method: "GET", signal });
	}
	if (format === "mp4") {
		let video = requested;
		if (video === undefined) {
			const manifest = requireManifest(await client.request("exportManifest", { id: projectId, signal }));
			video = selectRenderedVideo(projectId, manifest);
		} else if (!/\.mp4$/i.test(video)) {
			throw badRequest(`format mp4 delivers a rendered .mp4 file; "${video}" is not one`);
		}
		requireProjectFilePath(video);
		const encodedPath = video
			.split("/")
			.map(segment => encodeURIComponent(segment))
			.join("/");
		try {
			return await client.send(`${basePath}/raw/${encodedPath}`, { method: "GET", signal });
		} catch (error) {
			if (requested !== undefined && error instanceof OpenDesignError && error.status === 404) {
				throw new OpenDesignError(
					"NOT_FOUND",
					`project ${projectId} has no rendered .mp4 named "${requested}"; render a video first or list the project files`,
					404,
				);
			}
			throw error;
		}
	}

	const manifest =
		requested === undefined
			? requireManifest(await client.request("exportManifest", { id: projectId, signal }))
			: null;
	const fileName = requested ?? manifest?.entryFile;
	if (!fileName) throw badRequest(`project ${projectId} has no entry file to export; pass fileName`);
	requireProjectFilePath(fileName);
	return client.send(`${basePath}/export`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...record, fileName }),
		signal,
	});
}

/** The manifest fields export selection consumes; a malformed payload never reaches selection. */
interface ExportManifestFile {
	name: string;
	mtime?: number;
	role?: string;
	kind?: string;
}

interface ExportManifestArtifact {
	file: string;
	supportingFiles: string[];
}

interface ExportManifest {
	entryFile: string | null;
	files: ExportManifestFile[];
	artifacts: ExportManifestArtifact[];
}

/**
 * Validate the daemon's export manifest before any selection reads it: `files` must list
 * project-relative names, `entryFile` must be a string or null, and every artifact must
 * reference project-relative paths. Optional `mtime`, `role` and `kind` are kept only when
 * correctly typed, so selection never loses a value to a bare `TypeError`.
 */
function requireManifest(payload: unknown): ExportManifest {
	if (!isRecord(payload)) invalidManifest("export manifest is not a JSON object");
	if (!Array.isArray(payload.files)) invalidManifest("export manifest is missing its files list");
	const files = payload.files.map(entry => {
		if (!isRecord(entry) || !isProjectRelativePath(entry.name)) {
			invalidManifest("export manifest has an invalid file entry");
		}
		const file: ExportManifestFile = { name: entry.name };
		if (typeof entry.mtime === "number" && Number.isFinite(entry.mtime)) file.mtime = entry.mtime;
		if (typeof entry.role === "string") file.role = entry.role;
		if (typeof entry.kind === "string") file.kind = entry.kind;
		return file;
	});
	let entryFile: string | null = null;
	if (payload.entryFile !== undefined && payload.entryFile !== null) {
		if (typeof payload.entryFile !== "string") {
			invalidManifest("export manifest entryFile must be a string or null");
		}
		entryFile = payload.entryFile;
	}
	let artifacts: ExportManifestArtifact[] = [];
	if (payload.artifacts !== undefined) {
		if (!Array.isArray(payload.artifacts)) invalidManifest("export manifest artifacts must be an array");
		artifacts = payload.artifacts.map(artifact => {
			if (!isRecord(artifact) || !isProjectRelativePath(artifact.file) || !Array.isArray(artifact.supportingFiles)) {
				invalidManifest("export manifest has an invalid artifact entry");
			}
			return {
				file: artifact.file,
				supportingFiles: artifact.supportingFiles.map(name => {
					if (!isProjectRelativePath(name)) invalidManifest("export manifest has an invalid artifact file");
					return name;
				}),
			};
		});
	}
	return { entryFile, files, artifacts };
}

/**
 * Choose the rendered video without an explicit `fileName`: the first non-empty tier wins —
 * artifact references, artifact-role files, video-kind files, then every `.mp4`. A tier with
 * one member decides; several are resolved by the newest unique finite `mtime`, else the
 * caller must name one.
 */
function selectRenderedVideo(projectId: string, manifest: ExportManifest): string {
	const videos = manifest.files.filter(file => /\.mp4$/i.test(file.name));
	if (videos.length === 0) {
		throw new OpenDesignError(
			"NOT_FOUND",
			`project ${projectId} has no rendered .mp4 file; render a video first, or pass fileName of an existing .mp4`,
			404,
		);
	}
	const referenced = new Set<string>();
	for (const artifact of manifest.artifacts) {
		referenced.add(artifact.file);
		for (const name of artifact.supportingFiles) referenced.add(name);
	}
	const tiers = [
		videos.filter(file => referenced.has(file.name)),
		videos.filter(file => file.role === "artifact"),
		videos.filter(file => file.kind === "video"),
		videos,
	];
	return requireUniqueCandidate(projectId, tiers.find(tier => tier.length > 0) ?? videos);
}

function requireUniqueCandidate(projectId: string, candidates: ExportManifestFile[]): string {
	if (candidates.length === 1) return candidates[0]!.name;
	const newest = candidates.reduce(
		(latest, file) => (file.mtime !== undefined && file.mtime >= latest ? file.mtime : latest),
		Number.NEGATIVE_INFINITY,
	);
	const winners = candidates.filter(file => file.mtime !== undefined && file.mtime === newest);
	if (winners.length === 1) return winners[0]!.name;
	throw badRequest(
		`project ${projectId} has several rendered .mp4 files (${candidates.map(file => file.name).join(", ")}); pass fileName to choose one`,
	);
}

function invalidManifest(message: string): never {
	throw new OpenDesignError("INVALID_RESPONSE", message, 502);
}

/**
 * Enforce a project-relative file path: no absolute paths, backslashes, NULs,
 * or `.` / `..` / empty segments. Legitimate names (spaces, Unicode, `#`) pass.
 */
function requireProjectFilePath(value: string): void {
	const invalid = 'export file must be a project-relative path without "." or ".." segments';
	if (value.length === 0 || value.includes("\0") || value.includes("\\") || value.startsWith("/")) {
		throw badRequest(invalid);
	}
	for (const segment of value.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") throw badRequest(invalid);
	}
}

function badRequest(message: string): OpenDesignError {
	return new OpenDesignError("BAD_REQUEST", message, 400);
}
