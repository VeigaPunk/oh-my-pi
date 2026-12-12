/**
 * Regression guard for the 2026-12-12 escape: a stats test wrote `~/.omp/agent/config.yml` from a
 * process that still resolved the developer's real agent dir, and `Bun.write` replaced the operator's
 * whole routing config with the two keys the test wanted.
 *
 * Both layers are exercised in child `bun test` processes with a sandbox `HOME`, because that is the
 * only way to observe what a test would do to a real home: the write-site guard must refuse, and the
 * `bunfig.toml` preload must fail the run when something writes the file anyway.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const HELPER_PATH = path.join(import.meta.dir, "helpers/temp-agent.ts");
const CLOBBER = "openDesign:\n  daemonUrl: http://127.0.0.1:7911\n  apiToken: operator-stats-token\n";

interface ChildRun {
	exitCode: number;
	output: string;
	configPath: string;
}

/** Run `entry` under a sandbox home, optionally from the repo root so the preload applies. */
async function runChildTest(entry: string, options: { preload: boolean; home: TempDir }): Promise<ChildRun> {
	const home = options.home.path();
	const shallowHome = path.join(home, "home");
	await fs.mkdir(path.join(shallowHome, "tmp"), { recursive: true });
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	env.HOME = shallowHome;
	env.TMPDIR = path.join(shallowHome, "tmp");
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE"]) delete env[key];
	for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[key];
	const proc = Bun.spawnSync([process.execPath, "test", entry], {
		cwd: options.preload ? REPO_ROOT : shallowHome,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode ?? -1,
		output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
		configPath: path.join(shallowHome, ".omp", "agent", "config.yml"),
	};
}

async function writeEntry(dir: string, body: string): Promise<string> {
	const entry = path.join(dir, "escape.test.ts");
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(entry, body);
	return entry;
}

describe("agent config writes from tests", () => {
	it("refuses the write-site path when the process resolves the real agent dir", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			`import { expect, it } from "bun:test";
import { agentConfigPathForTest } from ${JSON.stringify(HELPER_PATH)};

it("refuses the real agent dir", () => {
	expect(() => agentConfigPathForTest()).toThrow(/refusing to write the operator's agent config/);
});
`,
		);

		const run = await runChildTest(entry, { preload: false, home });

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
		expect(await Bun.file(run.configPath).exists()).toBe(false);
	});

	it("fails the run when a test writes the real agent config anyway", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			`import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

it("clobbers the operator config", async () => {
	const configPath = path.join(process.env.HOME as string, ".omp", "agent", "config.yml");
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await Bun.write(configPath, ${JSON.stringify(CLOBBER)});
	expect(await Bun.file(configPath).text()).toContain("openDesign");
});
`,
		);

		const run = await runChildTest(entry, { preload: true, home });

		expect(run.output).toContain("wrote the operator's agent config");
		expect(run.exitCode).not.toBe(0);
		expect(await Bun.file(run.configPath).text()).toBe(CLOBBER);
	});

	it("passes the same write without the guard, so the failure above is the guard", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			`import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

it("writes without complaint", async () => {
	const configPath = path.join(process.env.HOME as string, ".omp", "agent", "config.yml");
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await Bun.write(configPath, ${JSON.stringify(CLOBBER)});
	expect(await Bun.file(configPath).text()).toContain("openDesign");
});
`,
		);

		const run = await runChildTest(entry, { preload: false, home });

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
	});
});
