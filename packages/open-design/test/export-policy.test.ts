import { describe, expect, it } from "bun:test";
import { EXPORT_BYTE_LIMITS, exportByteLimit } from "../src/export-policy";

const MIB = 1024 * 1024;

describe("export byte limits", () => {
	it("caps rendered documents at 100 MiB and video and archives at 1 GiB", () => {
		expect(EXPORT_BYTE_LIMITS).toEqual({
			html: 100 * MIB,
			pdf: 100 * MIB,
			pptx: 100 * MIB,
			image: 100 * MIB,
			mp4: 1024 * MIB,
			zip: 1024 * MIB,
		});
	});

	it("resolves the per-format budget and defaults unknown names to the document limit", () => {
		expect(exportByteLimit("mp4")).toBe(1024 * MIB);
		expect(exportByteLimit("zip")).toBe(1024 * MIB);
		expect(exportByteLimit("pdf")).toBe(100 * MIB);
		expect(exportByteLimit("nope")).toBe(100 * MIB);
	});
});
