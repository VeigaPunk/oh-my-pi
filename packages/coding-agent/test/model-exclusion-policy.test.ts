import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const KEPT = "acme-chat-1";
const EXCLUDED = ["gemini-3-pro-preview", "vendor/Muse-Spark", "deepseek/deepseek-v4.1-flash-ultrafast"];

function ids(registry: ModelRegistry, provider: string): string[] {
	return registry
		.getAll()
		.filter(model => model.provider === provider)
		.map(model => model.id);
}

function runtimeModel(id: string) {
	return { id, name: id, input: ["text" as const], cost: ZERO_COST, contextWindow: 128_000, maxTokens: 8_192 };
}

describe("ModelRegistry roster exclusion policy", () => {
	let tempDir: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `pi-test-model-exclusion-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(":memory:", { copilotBillingProbe: false });
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	async function createFromYaml(providers: Record<string, unknown>): Promise<ModelRegistry> {
		const modelsPath = path.join(tempDir, "models.yml");
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers }));
		return new ModelRegistry(authStorage, modelsPath, { cacheDbPath: path.join(tempDir, "models.db") });
	}

	test("explicit models.yml rows matching an exclusion never reach the roster", async () => {
		const registry = await createFromYaml({
			acme: {
				baseUrl: "https://acme.example.com/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				models: [KEPT, ...EXCLUDED].map(id => ({ id })),
			},
			meta: {
				baseUrl: "https://meta.example.com/v1",
				apiKey: "TEST_KEY",
				api: "openai-completions",
				models: [{ id: "llama-5-maverick" }],
			},
		});
		// Lazy lookups first, then the materialized roster.
		expect(registry.find("acme", KEPT)?.id).toBe(KEPT);
		for (const id of EXCLUDED) expect(registry.find("acme", id)).toBeUndefined();
		expect(registry.find("meta", "llama-5-maverick")).toBeUndefined();
		expect(ids(registry, "acme")).toEqual([KEPT]);
		expect(ids(registry, "meta")).toEqual([]);
	});

	for (const materialized of [false, true]) {
		test(`extension-registered provider rows matching an exclusion are dropped (${materialized ? "after" : "before"} materialization)`, () => {
			const registry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				cacheDbPath: path.join(tempDir, "models.db"),
			});
			if (materialized) registry.getAll();
			registry.registerProvider("ext-acme", {
				api: "openai-completions",
				baseUrl: "https://ext.example.com/v1",
				apiKey: "test-key",
				models: [KEPT, ...EXCLUDED].map(runtimeModel),
			});
			registry.registerProvider("meta", {
				api: "openai-completions",
				baseUrl: "https://meta.example.com/v1",
				apiKey: "test-key",
				models: [runtimeModel("llama-5-maverick")],
			});
			expect(registry.find("ext-acme", KEPT)?.id).toBe(KEPT);
			for (const id of EXCLUDED) expect(registry.find("ext-acme", id)).toBeUndefined();
			expect(registry.find("meta", "llama-5-maverick")).toBeUndefined();
			expect(ids(registry, "ext-acme")).toEqual([KEPT]);
			expect(ids(registry, "meta")).toEqual([]);
		});
	}
});
