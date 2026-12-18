import { expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { expectBearerProbe, inspectPayload, loginAttempt, userContext } from "./helpers/uai9";

// The catalog no longer seeds Meta models; the provider's wire rules still apply to any id it serves.
const model = buildModel({
	id: "muse-spark-1.3",
	name: "Muse Spark 1.3",
	api: "openai-responses",
	provider: "meta",
	baseUrl: "https://api.meta.ai/v1",
	reasoning: true,
	thinking: {
		mode: "effort",
		efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
	},
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 131_072,
});

test.each([Effort.XHigh, Effort.Minimal])(
	"sends Meta native %s effort and requests encrypted replay state",
	async reasoning => {
		const { payload } = await inspectPayload<{ reasoning: unknown; include: unknown }>(observer =>
			streamOpenAIResponses(model, userContext("hello"), { ...observer, apiKey: "meta-test-key", reasoning }),
		);
		expect(payload.reasoning).toEqual({ effort: reasoning, summary: "auto" });
		expect(payload.include).toEqual(["reasoning.encrypted_content"]);
	},
);

test("validates Meta keys against the models endpoint without running inference", async () => {
	const { login, requests } = loginAttempt("meta", " meta-test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("meta-test-key");
	expectBearerProbe(requests, "https://api.meta.ai/v1/models", "meta-test-key");
});
