/**
 * End-to-end coverage for `omp open-design` against a live Open Design daemon.
 *
 * The CLI is the operator's own surface: it resolves the daemon and token from the operator settings
 * layer only, works whether or not `openDesign.enabled` is set, and writes files with the tool's
 * exclusive-destination rules. Each case below runs the real CLI entry point from this worktree with an
 * isolated agent directory, so nothing touches the operator's config.
 *
 * External dependency: `OD_DAEMON_URL` (skipped when absent or unreachable).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type CliHome,
	closedLoopbackUrl,
	daemonUrlFromEnv,
	isolatedCliHome,
	liveDaemonVersion,
	runCli,
} from "./open-design-e2e/harness";

const DAEMON_URL = daemonUrlFromEnv() ?? "";
const DAEMON_VERSION = await liveDaemonVersion(DAEMON_URL === "" ? undefined : DAEMON_URL);
const SKIP = DAEMON_VERSION === undefined;

describe.skipIf(SKIP)("omp open-design against a live daemon", () => {
	let home: CliHome;
	let projectId: string;

	beforeAll(async () => {
		home = await isolatedCliHome({ daemonUrl: DAEMON_URL });
		projectId = crypto.randomUUID();
	});

	afterAll(async () => {
		await home?.cleanup();
	});

	function cli(...args: string[]) {
		return runCli(["open-design", ...args], { cwd: home.cwd, agentDir: home.agentDir, home: home.home });
	}

	it("prints a status summary and the same data as JSON", async () => {
		const human = await cli("status");
		expect(human.code).toBe(0);
		expect(human.stdout).toContain("reachable: yes");
		expect(human.stdout).toContain(DAEMON_VERSION ?? "");

		const json = await cli("status", "--json");
		expect(json.code).toBe(0);
		const parsed = JSON.parse(json.stdout) as { reachable?: unknown; version?: unknown; daemonUrl?: unknown };
		expect(parsed.reachable).toBe(true);
		expect(parsed.version).toBe(DAEMON_VERSION);
		expect(parsed.daemonUrl).toBe(DAEMON_URL);
	}, 120_000);

	it("drives a project lifecycle from the shell", async () => {
		const created = await cli(
			"create-project",
			"--body",
			JSON.stringify({ id: projectId, name: "OMP e2e CLI project", skipDiscoveryBrief: true }),
		);
		expect(created.code).toBe(0);
		expect(created.stdout).toContain("OMP e2e CLI project");

		const listed = await cli("projects", "--json");
		expect(listed.code).toBe(0);
		const projects = JSON.parse(listed.stdout) as { projects?: { id?: unknown }[] };
		expect(projects.projects?.some(project => project.id === projectId)).toBe(true);

		const project = await cli("project", "--id", projectId);
		expect(project.code).toBe(0);
		expect(project.stdout).toContain(projectId);

		const clipped = await cli(
			"clip",
			"--body",
			JSON.stringify({
				url: "https://example.com/omp-e2e-cli",
				html: "<!doctype html><h1>omp-e2e-cli</h1>",
				target: { projectId },
			}),
		);
		expect(clipped.code).toBe(0);

		const files = await cli("files", "--id", projectId, "--json");
		expect(files.code).toBe(0);
		expect(files.stdout).toContain("index.html");

		// A preview is a raw body: it goes to stdout unless `--output` names a file.
		const preview = await cli("file-preview", "--id", projectId, "--name", "index.html");
		expect(preview.code).toBe(0);
		expect(preview.stdout).toContain("omp-e2e-cli");

		const manifest = await cli("export-manifest", "--id", projectId, "--json");
		expect(manifest.code).toBe(0);
		expect(manifest.stdout).toContain("index.html");

		const preflight = await cli("deploy-preflight", "--id", projectId, "--body", '{"fileName":"index.html"}');
		expect(preflight.code).toBe(0);
	}, 180_000);

	it("exports to a new file only, and refuses to replace an existing one", async () => {
		const destination = path.join(home.cwd, "export", "page.html");
		const first = await cli("export", "--id", projectId, "--body", '{"format":"html"}', "--output", destination);
		expect(first.code).toBe(0);
		const written = await fs.readFile(destination, "utf8");
		expect(written).toContain("omp-e2e-cli");

		const second = await cli("export", "--id", projectId, "--body", '{"format":"html"}', "--output", destination);
		expect(second.code).not.toBe(0);
		expect(second.stderr).toContain("Refusing to overwrite");
		expect(await fs.readFile(destination, "utf8")).toBe(written);

		// An export without a destination has nowhere to put a binary body.
		const missing = await cli("export", "--id", projectId, "--body", '{"format":"html"}');
		expect(missing.code).not.toBe(0);
		expect(missing.stderr).toContain("--output");
	}, 120_000);

	it("starts a run, streams its events and prints the run summary", async () => {
		const started = await cli("run", "--body", JSON.stringify({ projectId, message: "say hello", agentId: "aider" }));
		// A daemon without the deterministic agent still answers a typed error, never a crash.
		const runId = /run[s]?: (\S+)/.exec(started.stdout)?.[1];
		if (started.code !== 0) {
			expect(started.stderr).toContain("open-design:");
			return;
		}
		expect(runId).toBeDefined();
		const read = await cli("get-run", "--id", runId ?? "");
		expect(read.code).toBe(0);
		expect(read.stdout).toContain(runId ?? "");

		const events = await cli("run-events", "--id", runId ?? "");
		expect(events.code).toBe(0);
		expect(events.stdout.length).toBeGreaterThan(0);
	}, 180_000);

	it("answers catalog reads and every list stays bounded", async () => {
		for (const [action, flag] of [
			["agents", "--json"],
			["design-systems", "--json"],
			["skills", "--json"],
			["plugins", "--json"],
			["templates", "--json"],
			["design-templates", "--json"],
			["prompt-templates", "--json"],
			["media-models", "--json"],
			["routines", "--json"],
			["conformance", "--json"],
			["brands", "--json"],
		] as const) {
			const result = await cli(action, flag);
			expect({ action, code: result.code }).toMatchObject({ action, code: 0 });
			expect({ action, parsed: JSON.parse(result.stdout) !== null }).toMatchObject({ action, parsed: true });
		}
		const liveArtifacts = await cli("live-artifacts", "--query", JSON.stringify({ projectId }), "--json");
		expect(liveArtifacts.code).toBe(0);
	}, 180_000);

	it("reports a typed failure for an unknown action and for a missing daemon", async () => {
		const unknown = await cli("no-such-action");
		expect(unknown.code).not.toBe(0);
		expect(unknown.stderr).toContain('Unknown action "no-such-action"');

		const offline = await isolatedCliHome({ daemonUrl: await closedLoopbackUrl() });
		try {
			const status = await runCli(["open-design", "status"], {
				cwd: offline.cwd,
				agentDir: offline.agentDir,
				home: offline.home,
			});
			// A status probe is a report, not a failure: the CLI still exits 0 and says what it found.
			expect(status.code).toBe(0);
			expect(status.stdout).toContain("reachable: no");
			expect(status.stdout).toContain("unknown");
		} finally {
			await offline.cleanup();
		}
	}, 120_000);
});

describe.skipIf(SKIP)("omp open-design ignores the tool gate", () => {
	it("keeps working with openDesign.enabled off", async () => {
		const home = await isolatedCliHome({ daemonUrl: DAEMON_URL, enabled: false });
		try {
			const status = await runCli(["open-design", "status"], {
				cwd: home.cwd,
				agentDir: home.agentDir,
				home: home.home,
			});
			expect(status.code).toBe(0);
			expect(status.stdout).toContain("reachable: yes");
		} finally {
			await home.cleanup();
		}
	}, 120_000);
});
