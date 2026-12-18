import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { FactoryDroidOptions } from "../src/providers/factory-droid";
import type { Context, ProviderSessionState } from "../src/types";
import { factoryModel, responsesChunks, workosJwt } from "./helpers/factory-droid";
import { factoryTurn } from "./helpers/tai6";

/** Responses-wire request facts the native parity projection cannot see: OpenAI-Platform, session ids, overrides. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLATFORM_ORG = "org-bHuLtG1fGmYk5YaOihAAXFBw";

const context = (): Context => ({
	systemPrompt: ["OMP prompt"],
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
	tools: [{ name: "Read", description: "Read a file", parameters: type({ path: "string" }) }],
});

/** Session-scoped options, with a credential carrying the WorkOS user id (`sub`) and org claims. */
const sessionOptions = (options: FactoryDroidOptions = {}): FactoryDroidOptions => ({
	apiKey: workosJwt({ sub: "user_123", external_org_id: "org-1" }),
	sessionId: "sess-1",
	reasoning: Effort.Medium,
	...options,
});

async function capture(id: string, options: FactoryDroidOptions = {}, upstream?: string) {
	const model = factoryModel(id, upstream ? [upstream] : undefined);
	return (await factoryTurn(model, responsesChunks("GPT_OK"), sessionOptions(options), context())).request;
}

describe("Factory Droid responses wire", () => {
	it.each([
		["gpt-5.2", "openai", PLATFORM_ORG],
		["gpt-5.6-sol", "azure_openai", PLATFORM_ORG],
		["gpt-5.6-terra", "bedrock_openai", undefined],
		["grok-4.7", "xai", undefined],
	] as const)("%s via %s sends OpenAI-Platform %s", async (id, upstream, platform) => {
		const request = await capture(id, {}, upstream);
		expect(request.headers["x-api-provider"]).toBe(upstream);
		expect(request.headers["openai-platform"] as string | undefined).toBe(platform);
	});

	it("derives safety_identifier from the session, never the token's user or org claims", async () => {
		const request = await capture("gpt-5.6-sol", {}, "openai");
		// Native computes userId ?? sessionId but never passes userId: the wire value is the session id
		// mapped to a v4-shaped uuid (shape pinned; exact bytes are algorithm-internal).
		expect(request.body.safety_identifier).toMatch(UUID);
		expect(request.body.safety_identifier).toBe(request.body.prompt_cache_key);
	});

	it("forwards an explicit caller toolChoice as-is but never the caller temperature", async () => {
		const request = await capture("gpt-5.2", { toolChoice: "none", temperature: 0.3 });
		expect(request.body.tool_choice).toBe("none");
		expect(request.body.temperature).toBeUndefined();
	});

	it.each([
		["gpt-5.2", "openai"],
		["gpt-5.2", "azure_openai"],
		["gpt-5.6-sol", "azure_openai"],
		["gpt-6-luna", "openai"],
	] as const)("%s via %s sends the literal none tier when reasoning is off", async (id, upstream) => {
		const request = await capture(id, { reasoning: undefined, disableReasoning: true }, upstream);
		expect(request.body.reasoning).toEqual({ effort: "none" });
		expect(request.body.include).toBeUndefined();
	});

	it.each([
		["gpt-6-luna", "openai", true],
		["gpt-6-luna", "bedrock_openai", false],
		["gpt-6-astra", "snowflake", false],
	] as const)(
		"%s via %s carries a mid-session effort change as configuration_update: %p",
		async (id, upstream, carried) => {
			const model = factoryModel(id, [upstream]);
			const ctx = context();
			const providerSessionState = new Map<string, ProviderSessionState>();
			const turn = (reasoning: Effort) =>
				factoryTurn(model, responsesChunks("GPT_OK"), sessionOptions({ providerSessionState, reasoning }), ctx);
			ctx.messages.push((await turn(Effort.Low)).result, { role: "user", content: "again", timestamp: 2 });
			const second = (await turn(Effort.High)).request.body;
			const items = (second.input as Record<string, unknown>[]).filter(item => item.type === "configuration_update");
			expect(second.reasoning).toMatchObject({ effort: carried ? "low" : "high" });
			expect(items).toEqual(carried ? [{ type: "configuration_update", reasoning: { effort: "high" } }] : []);
		},
	);
});
