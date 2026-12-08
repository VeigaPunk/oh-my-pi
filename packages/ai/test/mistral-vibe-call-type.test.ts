import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withEnv } from "./helpers";
import { diskAuthFixture } from "./helpers/uai1";

const model = getBundledModel("mistral", "devstral-medium-latest");

function chunk(delta: Record<string, unknown>, finishReason?: string): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-mistral",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

/** Answers the user turn with a tool call and the tool-result follow-up with text, recording every request body. */
function mistralServer(bodies: Array<Record<string, unknown>>): FetchImpl {
	return Object.assign(
		async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			bodies.push(JSON.parse(String(init?.body)));
			const events =
				bodies.length === 1
					? [
							chunk(
								{
									tool_calls: [
										{
											index: 0,
											id: "abcdefghi",
											type: "function",
											function: { name: "read", arguments: "{}" },
										},
									],
								},
								"tool_calls",
							),
						]
					: [chunk({ content: "done" }, "stop")];
			return new Response(`${events.join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
		{ preconnect: fetch.preconnect },
	);
}

describe("Mistral Vibe sign-in billing attribution", () => {
	const fixture = diskAuthFixture();

	/** One user turn plus its tool-result follow-up through the real resolver-driven request path. */
	async function toolTurn(target: Model = model): Promise<Array<Record<string, unknown>>> {
		const bodies: Array<Record<string, unknown>> = [];
		const options = {
			apiKey: fixture.auth.keys.resolver("mistral", { modelId: target.id }),
			fetch: mistralServer(bodies),
			maxRetryDelayMs: 1,
		};
		const context: Context = { messages: [{ role: "user", content: "read it", timestamp: 0 }] };
		const first = await streamSimple(target, context, options).result();
		expect(first.stopReason).toBe("toolUse");
		context.messages.push(first, {
			role: "toolResult",
			toolCallId: "abcdefghi",
			toolName: "read",
			content: [{ type: "text", text: "body" }],
			isError: false,
			timestamp: 1,
		});
		const second = await streamSimple(target, context, options).result();
		expect(second.stopReason).toBe("stop");
		return bodies;
	}

	it("tags a login key's user turn as the main call and its tool follow-up as a secondary call", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		await withEnv({ MISTRAL_API_KEY: undefined, PI_MISTRAL_API_BILLING: undefined }, async () => {
			const bodies = await toolTurn();
			expect(bodies.map(body => body.metadata)).toEqual([
				{ call_type: "main_call" },
				{ call_type: "secondary_call" },
			]);
		});
	});

	it("leaves pasted and environment keys on the metered API without metadata", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "pasted-key" });
		await withEnv({ MISTRAL_API_KEY: undefined, PI_MISTRAL_API_BILLING: undefined }, async () => {
			const bodies = await toolTurn();
			expect(bodies).toHaveLength(2);
			for (const body of bodies) expect(body).not.toHaveProperty("metadata");
		});

		await fixture.auth.credentials.remove("mistral");
		await withEnv({ MISTRAL_API_KEY: "env-key", PI_MISTRAL_API_BILLING: undefined }, async () => {
			const bodies = await toolTurn();
			expect(bodies).toHaveLength(2);
			for (const body of bodies) expect(body).not.toHaveProperty("metadata");
		});
	});

	it("does not tag a login key when Vibe attribution is opted out", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		try {
			await withEnv({ MISTRAL_API_KEY: undefined, PI_MISTRAL_API_BILLING: "1" }, async () => {
				const bodies = await toolTurn();
				expect(bodies).toHaveLength(2);
				for (const body of bodies) expect(body).not.toHaveProperty("metadata");
			});
		} finally {
			await fixture.auth.credentials.remove("mistral");
		}
	});

	it("does not tag a login key sent to a base URL other than HTTPS api.mistral.ai", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		try {
			await withEnv({ MISTRAL_API_KEY: undefined, PI_MISTRAL_API_BILLING: undefined }, async () => {
				for (const baseUrl of [
					"https://api.mistral.ai.proxy.example/v1",
					"https://evilmistral.ai/v1",
					"http://api.mistral.ai/v1",
				]) {
					const bodies = await toolTurn({ ...model, baseUrl });
					expect(bodies).toHaveLength(2);
					for (const body of bodies) expect(body).not.toHaveProperty("metadata");
				}
			});
		} finally {
			await fixture.auth.credentials.remove("mistral");
		}
	});
});
