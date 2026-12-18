import { expect, test } from "bun:test";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import {
	metaModelManagerOptions,
	museCodeModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

// Operator policy (2026-12-15): the Meta and Muse Code providers ship no bundled
// rows and every model they list stays out of the roster.

function roster(ids: string[], subscription = false) {
	const calls: Headers[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		calls.push(new Headers(init?.headers));
		return Response.json({ object: "list", data: ids.map(id => ({ id, object: "model" })) });
	};
	const options = subscription
		? museCodeModelManagerOptions({ apiKey: "LLM|subscription-key", fetch })
		: metaModelManagerOptions({ apiKey: "meta-key", fetch });
	return { calls, options };
}

const listed = [
	"muse-spark-1.3",
	"muse-spark-1.3-contributor",
	"muse-wonder-1.0",
	"muse-ember-1.1",
	"muse-image-1.0",
	// Ids outside the Muse family are dropped too: the whole provider is excluded.
	"llama-5-maverick",
];

test("ships no bundled or seed rows for the Meta and Muse Code providers", () => {
	const bundled: readonly string[] = getBundledProviders();
	for (const provider of ["meta", "muse-code"]) {
		expect(bundled).not.toContain(provider);
		expect(seedModels(provider)).toEqual([]);
	}
});

test("Meta discovery keeps no listed model", async () => {
	const { options } = roster(listed);
	expect((await options.fetchDynamicModels?.()) ?? []).toEqual([]);
});

test("authenticated Muse Code discovery keeps no listed model", async () => {
	const { calls, options } = roster(listed, true);
	expect((await options.fetchDynamicModels?.()) ?? []).toEqual([]);
	expect(calls.map(headers => [headers.get("authorization"), headers.get("x-api-version")])).toEqual([
		["Bearer LLM|subscription-key", "1.0.0"],
	]);
});
