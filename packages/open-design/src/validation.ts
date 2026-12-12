/** JSON request bodies are capped at 16 MiB. */
export const JSON_BODY_LIMIT = 16 * 1024 * 1024;

/** Shared JSON object guard for the daemon adapters; callers validate each field they consume. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate a project-relative path, including its percent-encoded form. */
export function isProjectRelativePath(name: unknown): name is string {
	const control = /[\u0000-\u001f\u007f]/;
	if (
		typeof name !== "string" ||
		name.length === 0 ||
		name.length > 1024 ||
		name.startsWith("/") ||
		name.includes("\\") ||
		control.test(name)
	) {
		return false;
	}
	for (const segment of name.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") return false;
		if (!segment.includes("%")) continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			continue;
		}
		if (
			decoded.includes("\\") ||
			control.test(decoded) ||
			decoded.split("/").some(part => part.length === 0 || part === "." || part === "..")
		) {
			return false;
		}
	}
	return true;
}

/** Absolute POSIX paths (two or more segments), Windows paths, file URLs and home-relative paths. */
export function redactPaths(message: string): string {
	return message
		.replace(/\bfile:\/\/[^\s"']+/gi, "[path]")
		.replace(/\b[A-Za-z]:\\[^\s"']+/g, "[path]")
		.replace(/~\/[^\s"']*/g, "[path]")
		.replace(/\/(?:[A-Za-z0-9._@%+~-]+\/)+[A-Za-z0-9._@%+~-]*/g, "[path]");
}
