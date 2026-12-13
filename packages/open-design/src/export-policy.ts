/**
 * Export download policy: the single source of truth for how large an export may be.
 *
 * Browser-safe by design. The agent tool, the CLI, the stats dashboard and the relay extension all
 * import this module instead of carrying private copies of the limits.
 */

import type { ExportFormat } from "./workspace";

const MIB = 1024 * 1024;

/** Maximum bytes accepted per export format: rendered documents 100 MiB, video and archives 1 GiB. */
export const EXPORT_BYTE_LIMITS = {
	html: 100 * MIB,
	pdf: 100 * MIB,
	pptx: 100 * MIB,
	image: 100 * MIB,
	mp4: 1024 * MIB,
	zip: 1024 * MIB,
} as const satisfies Record<ExportFormat, number>;

/** Maximum bytes for `format`; unknown names take the default 100 MiB document budget. */
export function exportByteLimit(format: string): number {
	return Object.hasOwn(EXPORT_BYTE_LIMITS, format)
		? EXPORT_BYTE_LIMITS[format as ExportFormat]
		: EXPORT_BYTE_LIMITS.html;
}
