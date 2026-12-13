import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { formatResult, writeRawResponse } from "@oh-my-pi/pi-coding-agent/commands/open-design";
import { closedLoopbackUrl, isolatedCliHome, runCli } from "./open-design-e2e/harness";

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

	test("routine runs identify the agent run to wait on", () => {
		const output = formatResult("runRoutine", {
			routine: { id: "routine_1", name: "Nightly cleanup" },
			run: { id: "routine_run_1", status: "queued" },
			agentRunId: "run_123",
		});
		expect(output).toContain("agent run: run_123");
		expect(output).toContain("routine: Nightly cleanup");
		expect(output).toContain("status: queued");
		expect(output).not.toContain("run: routine_run_1");
	});

	test("deploy preflight prints totals and warnings instead of unnamed file rows", () => {
		const output = formatResult("deployPreflight", {
			providerId: "vercel-self",
			entry: "index.html",
			files: [{ path: "index.html", size: 128 }],
			totalFiles: 1,
			totalBytes: 2048,
			warnings: [{ code: "large-asset", message: "logo.svg is large", path: "logo.svg" }],
		});
		expect(output).toContain("provider: vercel-self");
		expect(output).toContain("entry: index.html");
		expect(output).toContain("files: 1");
		expect(output).toContain("warnings: 1");
		expect(output).toContain("large-asset: logo.svg is large (logo.svg)");
		expect(output).not.toContain("(unnamed)");
	});

	test("deployment lists include the deployment URL", () => {
		const output = formatResult("deployments", {
			deployments: [{ id: "dep_1", status: "ready", url: "https://dep-1.pages.dev" }],
		});
		expect(output).toContain("dep_1");
		expect(output).toContain("https://dep-1.pages.dev");
	});

	test("human-readable lists and fallback JSON stay bounded", () => {
		const projects = Array.from({ length: 60 }, (_, index) => ({ id: `project-${index}` }));
		const list = formatResult("projects", { projects });
		expect(list).toContain("Projects (60)");
		expect(list).toContain("… 10 more (use --json for the full list)");
		expect(list).not.toContain("project-59");
		const fallback = formatResult("brand", { detail: "x".repeat(5_000) });
		expect(fallback.length).toBeLessThan(4_200);
		expect(fallback).toContain("… output truncated; rerun with --json for the full response");
	});

	test("raw file writes refuse to replace an existing destination", async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-cli-"));
		try {
			const target = path.join(scratch, "deck.pdf");
			await fs.writeFile(target, "keep me");
			await expect(writeRawResponse(new Response("replacement"), target)).rejects.toThrow(
				"Refusing to overwrite existing file",
			);
			expect(await fs.readFile(target, "utf8")).toBe("keep me");
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	});

	test("raw file writes remove a partial destination when the body fails", async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-cli-"));
		try {
			const target = path.join(scratch, "deck.pdf");
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("partial"));
					controller.error(new Error("stream failed"));
				},
			});
			await expect(writeRawResponse(new Response(stream), target)).rejects.toThrow("stream failed");
			expect(await fs.stat(target).catch(() => undefined)).toBeUndefined();
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	});
});

describe("open-design CLI against a daemon that is not running", () => {
	test("reports the daemon as unreachable instead of never completing", async () => {
		// Regression: the client's single transient-read retry awaited `AbortSignal.timeout`, whose timer is
		// unref'd. A one-shot CLI command against a closed port had nothing else keeping its event loop
		// alive, so Bun drained the loop inside the pause: `omp open-design status` exited 1 with
		// "ended before completing" instead of printing `reachable: no` and exiting 0.
		const home = await isolatedCliHome({ daemonUrl: await closedLoopbackUrl() });
		try {
			const status = await runCli(["open-design", "status"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			expect({ code: status.code, stderr: status.stderr }).toMatchObject({ code: 0, stderr: "" });
			expect(status.stdout).toContain("reachable: no");
			expect(status.stdout).toContain("(unknown)");

			const projects = await runCli(["open-design", "projects"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			// A real request still fails, with the typed code and a non-zero exit.
			expect(projects.code).toBe(1);
			expect(projects.stderr).toContain("UNREACHABLE");
		} finally {
			await home.cleanup();
		}
	}, 60_000);
});
