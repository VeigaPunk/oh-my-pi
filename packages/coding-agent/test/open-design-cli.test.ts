import { describe, expect, test } from "bun:test";
import { formatResult } from "@oh-my-pi/pi-coding-agent/commands/open-design";

describe("open-design CLI result formatting", () => {
	test("deploy prints the deployment, not the run that produced it", () => {
		const deployment = {
			id: "dep_1",
			projectId: "prj_1",
			status: "ready",
			url: "https://dep-1.pages.dev",
			fileName: "index.html",
			providerId: "cloudflare-pages",
			deploymentCount: 1,
			target: "preview",
			createdAt: 1,
			updatedAt: 2,
		};
		expect(formatResult("deploy", deployment)).toBe("deployment: https://dep-1.pages.dev  [ready]");
	});

	test("a run with a project still formats as a run", () => {
		expect(formatResult("run", { id: "r1", projectId: "p1", status: "succeeded" })).toBe(
			"run: r1  [succeeded]  project p1",
		);
	});

	test("a catalog record that carries id and status is not mistaken for a run", () => {
		// Design systems and brands report a top-level `status`; widening the run shape to `id` + `status`
		// would print them as `run: agentic  [published]`.
		expect(formatResult("designSystem", { id: "agentic", title: "Agentic", status: "published" })).toBe(
			JSON.stringify({ id: "agentic", title: "Agentic", status: "published" }, null, 2),
		);
	});

	test("a failed run with a project omits nothing but keeps its error out of the one-liner", () => {
		expect(formatResult("run", { id: "r1", projectId: "p1", status: "failed" })).toBe(
			"run: r1  [failed]  project p1",
		);
	});

	test("a nested run body goes through formatRun", () => {
		expect(formatResult("run", { run: { id: "r1", projectId: "p1", status: "succeeded" } })).toBe(
			"run: r1  [succeeded]  project p1",
		);
	});
});
