/** JSON request bodies are capped at 16 MiB. */
export const JSON_BODY_LIMIT = 16 * 1024 * 1024;

/** Longest daemon-provided external link (for example a media `rechargeUrl`) the proxy carries. */
export const EXTERNAL_LINK_MAX_LENGTH = 2048;

/**
 * A daemon-provided link a human may open: absolute `https:` (or `http:` on a loopback host only), no
 * embedded credentials, at most {@link EXTERNAL_LINK_MAX_LENGTH} characters. Returns the normalized
 * `URL#href`, or `undefined` so the caller drops the field instead of forwarding an unsafe value.
 */
export function externalLinkUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0 || value.length > EXTERNAL_LINK_MAX_LENGTH) return undefined;
	const url = URL.parse(value);
	if (url === null || url.username.length > 0 || url.password.length > 0) return undefined;
	const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	const allowed = url.protocol === "https:" || (url.protocol === "http:" && loopback);
	if (!allowed || url.href.length > EXTERNAL_LINK_MAX_LENGTH) return undefined;
	return url.href;
}

/** Shared JSON object guard for the daemon adapters; callers validate each field they consume. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The pinned daemon's project-id grammar (`apps/daemon/src/projects.ts#isSafeId`). */
export function isSafeProjectId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 128 &&
		!/^\.+$/.test(value) &&
		/^[A-Za-z0-9._-]+$/.test(value)
	);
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
			return false;
		}
		if (
			decoded.includes("\\") ||
			control.test(decoded) ||
			/%[0-9a-f]{2}/i.test(decoded) ||
			decoded.split("/").some(part => part.length === 0 || part === "." || part === "..")
		) {
			return false;
		}
	}
	return true;
}

/**
 * Absolute POSIX paths (quoted ones survive spaces), Windows paths, UNC paths,
 * file URLs and home-relative paths. Proxy URL paths (`/api/…`, `/preview/…`)
 * are not filesystem paths and stay readable for diagnostics.
 */
export function redactPaths(message: string): string {
	const text = message
		.replace(/\bfile:\/\/[^\s"']+/gi, "[path]")
		// Quoted paths keep their spaces: daemon errors quote absolute paths.
		.replace(/(['"])([^'"\n]*\/[^'"\n]*)\1/g, (match, quote: string, inner: string) =>
			inner.startsWith("/") || inner.startsWith("~/") || /^[A-Za-z]:\\/.test(inner) || inner.startsWith("\\\\")
				? `${quote}[path]${quote}`
				: match,
		)
		.replace(/\b[A-Za-z]:\\[^\s"']+/g, "[path]")
		.replace(/\\\\[^\s"'`\\]+(?:\\[^\s"'`\\]+)+/g, "[path]")
		.replace(
			/\/(?:etc|tmp|root|home|Users|var|usr|opt|mnt|media|srv|private|System|Volumes|fast|scratch)\b[^\s"'`]*/g,
			"[path]",
		)
		.replace(/~\/[^\s"'`]+/g, "[path]");
	return text.replace(/\/(?:[^\s"'`]+\/)+[^\s"'`]*/g, token =>
		token === "/api" || token.startsWith("/api/") || token.startsWith("/preview/") ? token : "[path]",
	);
}
