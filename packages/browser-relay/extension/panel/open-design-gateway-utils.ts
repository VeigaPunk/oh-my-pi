/** Pure filename and document-preview helpers for the panel's Open Design gateway. */
import type { DocumentPreview } from "@oh-my-pi/open-design/contract";
import type { OpenDesignExportFormat } from "./open-design-model";

/** Fallback extension per export format; the daemon's `image` export is a PNG. */
const FALLBACK_EXTENSIONS: Record<OpenDesignExportFormat, string> = {
	html: "html",
	pdf: "pdf",
	pptx: "pptx",
	mp4: "mp4",
	zip: "zip",
	image: "png",
};

/**
 * Name an export download: RFC 6266 `filename*` (UTF-8) first, then the quoted
 * or bare `filename`, reduced to one plain file name. Control characters and
 * both path separators are removed, so `..` and absolute paths cannot escape
 * the download directory. A missing or unusable name falls back to
 * `open-design.<format extension>`.
 */
export function parseExportFilename(
	contentDisposition: string | null | undefined,
	format: OpenDesignExportFormat,
): string {
	const disposition = contentDisposition ?? "";
	let name = "";

	const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(disposition);
	if (extended) {
		const encoded = extended[2]?.trim().replace(/^"|"$/g, "") ?? "";
		try {
			name = decodeURIComponent(encoded);
		} catch {
			name = "";
		}
	}

	if (name === "") {
		const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(disposition);
		// Only `\"` and `\\` are quoted-pair escapes here; other backslashes stay
		// separators so the basename step below still sees them.
		if (plain) name = (plain[1]?.replace(/\\(["\\])/g, "$1") ?? plain[2] ?? "").trim();
	}

	const lastSeparator = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
	const basename = (lastSeparator === -1 ? name : name.slice(lastSeparator + 1))
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
		.trim()
		.slice(0, 120);

	if (basename === "" || basename === "." || basename === "..") {
		return `open-design.${FALLBACK_EXTENSIONS[format]}`;
	}
	return basename;
}

/**
 * Render a daemon document preview as a static, script-free HTML page. Every
 * string that comes from the daemon is HTML-escaped before interpolation.
 */
export function documentPreviewHtml(preview: DocumentPreview): string {
	const title = escapeHtml(preview.title);
	const sections = preview.sections
		.map(section => {
			const heading = escapeHtml(section.title);
			if (section.lines.length === 0) return `\t\t<section>\n\t\t\t<h2>${heading}</h2>\n\t\t</section>`;
			const lines = section.lines.map(line => `\t\t\t\t<li>${escapeHtml(line)}</li>`).join("\n");
			return `\t\t<section>\n\t\t\t<h2>${heading}</h2>\n\t\t\t<ul>\n${lines}\n\t\t\t</ul>\n\t\t</section>`;
		})
		.join("\n");

	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'\t<meta charset="utf-8">',
		"\t<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
		`\t<title>${title}</title>`,
		"\t<style>",
		"\t\t:root { color-scheme: light dark; }",
		"\t\tbody { margin: 0; padding: 24px; font: 14px/1.5 system-ui, sans-serif; }",
		"\t\th1 { font-size: 20px; margin: 0 0 20px; }",
		"\t\th2 { font-size: 14px; letter-spacing: 0.04em; margin: 20px 0 8px; text-transform: uppercase; }",
		"\t\tul { margin: 0; padding-left: 20px; }",
		"\t\tli { margin: 2px 0; }",
		"\t</style>",
		"</head>",
		"<body>",
		`\t<h1>${title}</h1>`,
		...(preview.sections.length === 0 ? ["\t<p>No preview sections.</p>"] : []),
		sections,
		"</body>",
		"</html>",
	].join("\n");
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}
