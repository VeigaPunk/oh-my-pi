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
			const manifest = await client.request("exportManifest", { id: projectId, signal });
			video = manifest.files.find(file => /\.mp4$/i.test(file.name))?.name;
			if (video === undefined) {
				throw new OpenDesignError(
					"NOT_FOUND",
					`project ${projectId} has no rendered .mp4 file; render a video first, or pass fileName of an existing .mp4`,
					404,
				);
			}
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

	const manifest = requested === undefined ? await client.request("exportManifest", { id: projectId, signal }) : null;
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
