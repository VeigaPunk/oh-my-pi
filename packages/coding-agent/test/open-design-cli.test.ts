import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { exportByteLimit } from "@oh-my-pi/open-design";
import { formatResult, writeRawResponse } from "@oh-my-pi/pi-coding-agent/commands/open-design";
import { CLI_ENTRY, closedLoopbackUrl, isolatedCliHome, runCli } from "./open-design-e2e/harness";

describe("open-design CLI result formatting", () => {
	test("a preview URL prints its url and file without the daemon's scope metadata", () => {
		// `previewUrl` answers exactly `{ url, file }`; the CSP/sandbox/expiry fields describe the
		// daemon's own scoped route and never reach the proxy, so requiring them silenced this row.
		const output = formatResult("previewUrl", {
			url: "/api/open-design/files/index.html/preview",
			file: "index.html",
		});
		expect(output).toBe("url: /api/open-design/files/index.html/preview\nfile: index.html");
	});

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
			await expect(writeRawResponse(new Response("replacement"), target, exportByteLimit("pdf"))).rejects.toThrow(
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
			await expect(writeRawResponse(new Response(stream), target, exportByteLimit("pdf"))).rejects.toThrow(
				"stream failed",
			);
			expect(await fs.stat(target).catch(() => undefined)).toBeUndefined();
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	});
});

describe("open-design CLI usage validation", () => {
	test("an unknown action lists the valid names", async () => {
		const home = await isolatedCliHome({ daemonUrl: await closedLoopbackUrl() });
		try {
			const result = await runCli(["open-design", "no-such-action"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("no-such-action");
			expect(result.stderr).toContain("known actions:");
			expect(result.stderr).toContain("status");
			expect(result.stderr).toContain("file-preview");
		} finally {
			await home.cleanup();
		}
	}, 60_000);

	test("--json is refused for a raw response action before any request", async () => {
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				requests += 1;
				return new Response("body");
			},
		});
		const home = await isolatedCliHome({ daemonUrl: server.url.origin });
		try {
			const result = await runCli(
				["open-design", "file-preview", "--id", "prj_1", "--name", "index.html", "--json"],
				{ cwd: home.cwd, agentDir: home.agentDir, home: home.home },
			);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("--json");
			expect(result.stderr).toContain("file-preview");
			expect(requests).toBe(0);
		} finally {
			server.stop(true);
			await home.cleanup();
		}
	}, 60_000);
});

describe("open-design CLI prompt templates", () => {
	test("prompt-template requires --surface", async () => {
		const home = await isolatedCliHome({ daemonUrl: await closedLoopbackUrl() });
		try {
			const result = await runCli(["open-design", "prompt-template", "--id", "tpl_1"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("requires --surface");
			expect(result.stderr).toContain("prompt-template");
		} finally {
			await home.cleanup();
		}
	}, 60_000);

	test("prompt-template sends the surface path segment and prints the prompt", async () => {
		const paths: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => {
				paths.push(new URL(request.url).pathname);
				return Response.json({
					promptTemplate: {
						id: "tpl_1",
						surface: "image",
						title: "Amber horizon",
						summary: "warm sunset study",
						category: "cinematic",
						tags: ["sunset"],
						source: { repo: "acme/prompts", license: "MIT" },
						prompt: "A wide amber horizon over cold water, 35mm, shallow focus",
					},
				});
			},
		});
		const home = await isolatedCliHome({ daemonUrl: String(server.url) });
		try {
			const result = await runCli(
				["open-design", "prompt-template", "--surface", "image", "--id", "tpl_1", "--json"],
				{ cwd: home.cwd, agentDir: home.agentDir, home: home.home },
			);
			expect(result.code).toBe(0);
			expect(paths).toEqual(["/api/prompt-templates/image/tpl_1"]);
			expect(result.stdout).toContain("A wide amber horizon over cold water");
		} finally {
			server.stop(true);
			await home.cleanup();
		}
	}, 60_000);

	test("a surface on an action without :surface is refused before any request", async () => {
		let requests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				requests += 1;
				return Response.json({});
			},
		});
		const home = await isolatedCliHome({ daemonUrl: String(server.url) });
		try {
			const result = await runCli(["open-design", "status", "--surface", "video"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("does not take --surface");
			expect(requests).toBe(0);
		} finally {
			server.stop(true);
			await home.cleanup();
		}
	}, 60_000);
});

describe("open-design CLI interrupted export", () => {
	test("SIGINT leaves no target or temp file and a retry is not refused", async () => {
		const encoder = new TextEncoder();
		let endless = true;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 120,
			fetch: request => {
				if (new URL(request.url).pathname.endsWith("/export/manifest")) {
					return Response.json({ entryFile: "index.html", files: [] });
				}
				if (!endless) {
					return new Response("done", { headers: { "content-type": "application/pdf" } });
				}
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("partial"));
						},
					}),
					{ headers: { "content-type": "application/pdf" } },
				);
			},
		});
		const home = await isolatedCliHome({ daemonUrl: "" });
		const env = {
			PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: home.home,
			USERPROFILE: home.home,
			TMPDIR: Bun.env.TMPDIR ?? os.tmpdir(),
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
			PI_CODING_AGENT_DIR: home.agentDir,
			OD_DAEMON_URL: server.url.origin,
		};
		const child = Bun.spawn(
			[
				process.execPath,
				CLI_ENTRY,
				"open-design",
				"export",
				"--id",
				"prj_1",
				"--body",
				'{"format":"pdf"}',
				"--output",
				"out.pdf",
			],
			{ cwd: home.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, 60_000);
		try {
			const partFiles = async (): Promise<string[]> =>
				(await fs.readdir(home.cwd)).filter(name => name.startsWith("out.pdf.part-"));
			let parts: string[] = [];
			for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
				parts = await partFiles();
				if (parts.length > 0) break;
				await Bun.sleep(20);
			}
			expect(parts.length).toBe(1);

			child.kill("SIGINT");
			const code = await child.exited;
			const stderr = await new Response(child.stderr).text();
			await new Response(child.stdout).text();
			expect(timedOut).toBe(false);
			expect({ code, stderr }).toMatchObject({ code: 130, stderr: "" });

			expect(await fs.readdir(home.cwd)).toEqual([]);

			endless = false;
			const retry = await runCli(
				["open-design", "export", "--id", "prj_1", "--body", '{"format":"pdf"}', "--output", "out.pdf"],
				{
					cwd: home.cwd,
					agentDir: home.agentDir,
					home: home.home,
					env: { OD_DAEMON_URL: server.url.origin },
					timeoutMs: 30_000,
				},
			);
			expect(retry.code).toBe(0);
			expect(retry.stderr).not.toContain("Refusing to overwrite");
			expect(await fs.readFile(path.join(home.cwd, "out.pdf"), "utf8")).toBe("done");
		} finally {
			clearTimeout(timer);
			if (child.exitCode === null) child.kill("SIGKILL");
			server.stop(true);
			await home.cleanup();
		}
	}, 90_000);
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
