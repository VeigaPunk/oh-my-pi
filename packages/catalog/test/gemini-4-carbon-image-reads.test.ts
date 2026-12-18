import { describe, expect, test } from "bun:test";
import { resolveCatalogPolicy } from "../src/compat/catalog-policy";

describe("Gemini 4 Carbon snapcompact-image-reads", () => {
	test("opts Google AI Ultra Gemini 4 Carbon in without opting sibling models or unmeasured hosts in", () => {
		const ultra = (id: string) => ({ api: "google-interactions" as const, provider: "google-ai-ultra", id });
		expect(resolveCatalogPolicy(ultra("gemini-4-carbon")).snapcompactImageReads).toBe("catalog-endpoint");
		// Sibling models, prefixed Carbon ids, and unmeasured routes stay opted out.
		for (const id of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-3.5-flash-lite", "acme/gemini-4-carbon"]) {
			expect(resolveCatalogPolicy(ultra(id)).snapcompactImageReads).toBeUndefined();
		}
		expect(
			resolveCatalogPolicy({ api: "openai-completions", provider: "google-ai-ultra", id: "gemini-4-carbon" })
				.snapcompactImageReads,
		).toBeUndefined();
		expect(
			resolveCatalogPolicy({ api: "antigravity-acp", provider: "antigravity-cli", id: "gemini-4-carbon" })
				.snapcompactImageReads,
		).toBeUndefined();
		expect(
			resolveCatalogPolicy({ api: "devin-agent", provider: "devin", id: "gemini-4-carbon" }).snapcompactImageReads,
		).toBeUndefined();
	});
});
