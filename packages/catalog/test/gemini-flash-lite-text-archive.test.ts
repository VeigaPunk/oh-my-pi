import { describe, expect, test } from "bun:test";
import { resolveCatalogPolicy } from "../src/compat/catalog-policy";

describe("Gemini 3.5 Flash-Lite snapcompact text archive", () => {
	test("opts Gemini 3.5 Flash-Lite into text archives across hosts without affecting adjacent revisions", () => {
		expect(
			resolveCatalogPolicy({ api: "google-interactions", provider: "google-ai-ultra", id: "gemini-3.5-flash-lite" })
				.snapcompactTextArchive,
		).toBe(true);
		expect(
			resolveCatalogPolicy({
				api: "openai-responses",
				provider: "commandcode",
				id: "google/gemini-3.5-flash-lite",
			}).snapcompactTextArchive,
		).toBe(true);
		// Lower and upper revision bounds and non-lite Gemini lines stay on image frames.
		for (const id of ["gemini-3.1-flash-lite", "gemini-3.6-flash-lite", "gemini-3.5-flash"] as const) {
			expect(
				resolveCatalogPolicy({ api: "google-generative-ai", provider: "google", id }).snapcompactTextArchive,
			).toBeUndefined();
		}
	});
});
