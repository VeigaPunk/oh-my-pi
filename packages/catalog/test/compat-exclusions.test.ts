import { describe, expect, test } from "bun:test";
import { isExcludedModel } from "../src/compat/behavior";
import { globMatch } from "../src/compat/cascade";
import rules from "../src/compat/rules.json";
import type { CompiledMatchList } from "../src/compat/types";

/** Unindexed reading of the `exclude-models` rules: every rule scanned, matched against the lowercased id. */
function scanAllRules(provider: string, model: string): boolean {
	const lower = model.toLowerCase();
	return rules.behavior.excludeModels.some(rule => {
		if (rule.provider !== "*" && rule.provider !== provider) return false;
		const match: CompiledMatchList = rule.match;
		if (match.exact?.includes(lower)) return true;
		if (match.prefix?.some(prefix => lower.startsWith(prefix))) return true;
		if (match.substring?.some(sub => lower.includes(sub))) return true;
		const parts = lower.split(/[^a-z0-9]+/);
		if (match.token?.some(token => parts.includes(token))) return true;
		return match.glob?.some(pattern => globMatch(pattern, lower)) ?? false;
	});
}

describe("isExcludedModel", () => {
	test("wildcard substring rules drop Gemini and Muse ids on every provider, case-insensitively", () => {
		expect(isExcludedModel("openrouter", "google/gemini-3-pro-preview")).toBe(true);
		expect(isExcludedModel("github-copilot", "Gemini-3.5-Pro")).toBe(true);
		expect(isExcludedModel("some-custom-proxy", "meta/MUSE-spark")).toBe(true);
		expect(isExcludedModel("vertex", "models/gemini")).toBe(true);
	});

	test("wildcard exact rule drops only the ultrafast id itself", () => {
		const ultrafast = "deepseek/deepseek-v4.1-flash-ultrafast";
		expect(isExcludedModel("commandcode", ultrafast)).toBe(true);
		expect(isExcludedModel("any-provider", ultrafast.toUpperCase())).toBe(true);
		expect(isExcludedModel("commandcode", "deepseek/deepseek-v4.1-flash")).toBe(false);
		expect(isExcludedModel("commandcode", `${ultrafast}-2`)).toBe(false);
		expect(isExcludedModel("commandcode", `x/${ultrafast}`)).toBe(false);
	});

	test("whole-provider glob drops every meta and muse-code id; provider ids stay case-sensitive", () => {
		for (const id of ["llama-5-maverick", "anything", "", "A/B:C"]) {
			expect(isExcludedModel("meta", id)).toBe(true);
			expect(isExcludedModel("muse-code", id)).toBe(true);
		}
		expect(isExcludedModel("Meta", "llama-5-maverick")).toBe(false);
		expect(isExcludedModel("meta-proxy", "llama-5-maverick")).toBe(false);
	});

	test("provider-scoped exact, prefix, and glob rules apply only to their provider", () => {
		expect(isExcludedModel("xiaomi", "mimo-v2.5")).toBe(true);
		expect(isExcludedModel("xiaomi", "MiMo-V2.5-Pro")).toBe(true);
		expect(isExcludedModel("xiaomi", "mimo-v2.6")).toBe(false);
		expect(isExcludedModel("openrouter", "mimo-v2.5")).toBe(false);

		expect(isExcludedModel("fireworks", "accounts/fireworks/models/kimi")).toBe(true);
		expect(isExcludedModel("together", "accounts/fireworks/models/kimi")).toBe(false);

		expect(isExcludedModel("zai", "glm-5.1[1m]")).toBe(true);
		expect(isExcludedModel("zai", "GLM-5.1[1M]")).toBe(true);
		expect(isExcludedModel("zai", "glm-5.1")).toBe(false);
		expect(isExcludedModel("anthropic", "glm-5.1[1m]")).toBe(false);
	});

	test("token rules match bounded identifier parts only", () => {
		expect(isExcludedModel("aimlapi", "openai/tts-1")).toBe(true);
		expect(isExcludedModel("aimlapi", "vendor/Text-Embedding_3")).toBe(true);
		expect(isExcludedModel("aimlapi", "vendor/imagery-pro")).toBe(false);
		expect(isExcludedModel("openrouter", "openai/tts-1")).toBe(false);
	});

	test("ordinary chat ids on ordinary providers are kept", () => {
		expect(isExcludedModel("anthropic", "claude-sonnet-4-6")).toBe(false);
		expect(isExcludedModel("openai", "gpt-5.6")).toBe(false);
		expect(isExcludedModel("commandcode", "deepseek/deepseek-v4.1-pro")).toBe(false);
	});

	test("agrees with a full scan of every rule for every authored matcher value", () => {
		const providers = new Set<string>(["unlisted-provider", "Meta"]);
		const ids = new Set<string>(["plain-chat-model", "a-b-c", ""]);
		for (const rule of rules.behavior.excludeModels) {
			providers.add(rule.provider);
			const match: CompiledMatchList = rule.match;
			for (const value of [
				...(match.exact ?? []),
				...(match.prefix ?? []),
				...(match.substring ?? []),
				...(match.token ?? []),
				...(match.glob ?? []),
			]) {
				const concrete = value.replaceAll("*", "x");
				ids.add(concrete);
				ids.add(concrete.toUpperCase());
				ids.add(`${concrete}-suffix`);
				ids.add(`pre/${concrete}`);
			}
		}
		const mismatches: string[] = [];
		for (const provider of providers) {
			for (const id of ids) {
				if (isExcludedModel(provider, id) !== scanAllRules(provider, id)) mismatches.push(`${provider}/${id}`);
			}
		}
		expect(mismatches).toEqual([]);
	});
});
