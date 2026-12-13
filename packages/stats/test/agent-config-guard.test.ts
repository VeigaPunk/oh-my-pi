/**
 * Regression guard for the 2026-12-12 escape: a stats test wrote `~/.omp/agent/config.yml` from a
 * process that still resolved the developer's real agent dir, and `Bun.write` replaced the operator's
 * whole routing config with the two keys the test wanted.
 *
 * Every case runs in a child `bun test` process with a sandbox `HOME`, the only way to observe what a
 * test would do to a real home: the write-site guard must refuse, a preloaded run must point the
 * resolved agent dir at a temp dir and still fail on a write that names the real path, and the same
 * unguarded writer must succeed (the control that makes the failures the guard's). The package cases
 * start from `packages/open-design` itself, through its `test` script and as a bare `bun test`, because
 * Bun reads `bunfig.toml` from its working directory only and a package run used to start unguarded.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const HELPER_PATH = path.join(import.meta.dir, "helpers/temp-agent.ts");
const PACKAGE_DIR = path.join(REPO_ROOT, "packages/open-design");
const PACKAGE_PROBE = "test/tmp-guard-probe.test.ts";
const CLOBBER = "openDesign:\n  daemonUrl: http://127.0.0.1:7911\n  apiToken: operator-stats-token\n";

interface ChildRun {
	exitCode: number;
	output: string;
	/** The sandbox home's `config.yml`, the file a runaway test would replace. */
	configPath: string;
}

interface Sandbox {
	home: string;
	env: Record<string, string>;
	configPath: string;
}

/** A temp `HOME` (and `TMPDIR`) with every agent-dir/profile variable removed, so the child starts clean. */
async function sandbox(home: TempDir): Promise<Sandbox> {
	const root = path.join(home.path(), "home");
	await fs.mkdir(path.join(root, "tmp"), { recursive: true });
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	env.HOME = root;
	env.TMPDIR = path.join(root, "tmp");
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE"]) delete env[key];
	for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete env[key];
	return { home: root, env, configPath: path.join(root, ".omp", "agent", "config.yml") };
}

/** `omp-test-agent-*` dirs the guard left in the sandbox `TMPDIR`. */
async function isolatedLeftovers(box: Sandbox): Promise<string[]> {
	const entries = await fs.readdir(box.env.TMPDIR);
	return entries.filter(name => name.startsWith("omp-test-agent-"));
}

/** A test file that asserts the relocated agent dir still exists while it runs and in its own `afterAll`. */
function seesIsolatedDir(name: string): string {
	return `import { afterAll, it } from "bun:test";
import * as fs from "node:fs";

function present(): boolean {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	return agentDir !== undefined && fs.statSync(agentDir, { throwIfNoEntry: false })?.isDirectory() === true;
}

it(${JSON.stringify(`${name} runs inside the relocated agent dir`)}, () => {
	console.log("AGENT_DIR=" + process.env.PI_CODING_AGENT_DIR);
	if (!present()) throw new Error("the relocated agent dir is gone mid-run");
});

afterAll(() => {
	if (!present()) throw new Error("the relocated agent dir is gone before the file's afterAll");
});
`;
}

async function writeEntry(dir: string, name: string, body: string): Promise<string> {
	const entry = path.join(dir, name);
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(entry, body);
	return entry;
}

/**
 * Run `entry` in a child `bun test`. `cwd` decides which runner applies: the repo root loads the
 * root `bunfig.toml` preload, `sandbox.home` loads none, and `PACKAGE_DIR` runs the package script.
 */
async function runChild(
	entry: string,
	options: { box: Sandbox; cwd: string; scriptArgs?: string[]; env?: Record<string, string> },
): Promise<ChildRun> {
	const command =
		options.scriptArgs === undefined
			? [process.execPath, "test", entry]
			: [process.execPath, "run", "test", "--", ...options.scriptArgs];
	const proc = Bun.spawnSync(command, {
		cwd: options.cwd,
		env: { ...options.box.env, ...options.env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode ?? -1,
		output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
		configPath: options.box.configPath,
	};
}

/** A test that clobbers the agent dir the process resolves, i.e. what a real writer does. */
const WRITE_THROUGH_ENV = `import { it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

it("writes the agent config the process resolves", async () => {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (agentDir === undefined) throw new Error("the run has no agent dir override");
	console.log("AGENT_DIR=" + agentDir);
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(path.join(agentDir, "config.yml"), ${JSON.stringify(CLOBBER)});
});
`;

/** A test that names the operator's config by path, bypassing the resolved agent dir. */
function writeNamedConfig(relativePath: string): string {
	return `import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

it("writes one named agent config", async () => {
	const configPath = path.join(process.env.HOME as string, ${JSON.stringify(relativePath)});
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await Bun.write(configPath, ${JSON.stringify(CLOBBER)});
	expect(await Bun.file(configPath).text()).toContain("openDesign");
});
`;
}

describe("agent config writes from tests", () => {
	it("refuses the write-site path when the process resolves the real agent dir", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			`import { expect, it } from "bun:test";
import { agentConfigPathForTest } from ${JSON.stringify(HELPER_PATH)};

it("refuses the real agent dir", () => {
	expect(() => agentConfigPathForTest()).toThrow(/refusing to write the operator's agent config/);
});
`,
		);

		const run = await runChild(entry, { box, cwd: box.home });

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
		expect(await Bun.file(run.configPath).exists()).toBe(false);
	});

	it("prevents the resolved agent dir from reaching the operator's config", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(path.join(home.path(), "entry"), "escape.test.ts", WRITE_THROUGH_ENV);

		const run = await runChild(entry, { box, cwd: REPO_ROOT });

		expect(run.exitCode).toBe(0);
		expect(run.output).toContain("1 pass");
		const relocated = /AGENT_DIR=(.+)/.exec(run.output)?.[1] ?? "";
		expect(relocated.length).toBeGreaterThan(0);
		expect(relocated.startsWith(path.join(box.home, ".omp"))).toBe(false);
		expect(await Bun.file(run.configPath).exists()).toBe(false);
		expect(path.dirname(relocated)).toBe(box.env.TMPDIR);
		expect(await isolatedLeftovers(box)).toEqual([]);
	});

	it("keeps the relocated agent dir for every file of a run and removes it afterwards", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entryDir = path.join(home.path(), "entry");
		await writeEntry(entryDir, "first.test.ts", seesIsolatedDir("first"));
		await writeEntry(entryDir, "second.test.ts", seesIsolatedDir("second"));

		const run = await runChild(entryDir, { box, cwd: REPO_ROOT });

		expect(run.output).toContain("2 pass");
		expect(run.exitCode).toBe(0);
		const relocated = new Set([...run.output.matchAll(/AGENT_DIR=(.+)/g)].map(match => match[1]));
		expect(relocated.size).toBe(1);
		expect(await isolatedLeftovers(box)).toEqual([]);
	});

	it("fails the run when a test writes the real agent config anyway", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			writeNamedConfig(path.join(".omp", "agent", "config.yml")),
		);

		const run = await runChild(entry, { box, cwd: REPO_ROOT });

		expect(run.output).toContain("wrote the operator's agent config");
		expect(run.exitCode).not.toBe(0);
		expect(await Bun.file(run.configPath).text()).toBe(CLOBBER);
		expect(await isolatedLeftovers(box)).toEqual([]);
	});

	it("passes the same write without the guard, so the failures above are the guard", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			writeNamedConfig(path.join(".omp", "agent", "config.yml")),
		);

		const run = await runChild(entry, { box, cwd: box.home });

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
		expect(await Bun.file(run.configPath).text()).toBe(CLOBBER);
	});

	it("guards a package-cwd run started through the package test script", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		await Bun.write(path.join(PACKAGE_DIR, PACKAGE_PROBE), WRITE_THROUGH_ENV);

		try {
			const run = await runChild(path.join(PACKAGE_DIR, PACKAGE_PROBE), {
				box,
				cwd: PACKAGE_DIR,
				scriptArgs: [PACKAGE_PROBE],
			});

			expect(run.exitCode).toBe(0);
			expect(run.output).toContain("1 pass");
			expect(await Bun.file(run.configPath).exists()).toBe(false);
		} finally {
			await fs.rm(path.join(PACKAGE_DIR, PACKAGE_PROBE), { force: true });
		}
	});

	it("guards a bare package-cwd run through the package bunfig", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		await Bun.write(path.join(PACKAGE_DIR, PACKAGE_PROBE), WRITE_THROUGH_ENV);

		try {
			const run = await runChild(path.join(PACKAGE_DIR, PACKAGE_PROBE), { box, cwd: PACKAGE_DIR });

			expect(run.exitCode).toBe(0);
			expect(run.output).toContain("1 pass");
			expect(await Bun.file(run.configPath).exists()).toBe(false);
		} finally {
			await fs.rm(path.join(PACKAGE_DIR, PACKAGE_PROBE), { force: true });
		}
	});

	it("fails a bare package-cwd run that writes the real agent config", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		await Bun.write(
			path.join(PACKAGE_DIR, PACKAGE_PROBE),
			writeNamedConfig(path.join(".omp", "agent", "config.yml")),
		);

		try {
			const run = await runChild(path.join(PACKAGE_DIR, PACKAGE_PROBE), { box, cwd: PACKAGE_DIR });

			expect(run.output).toContain("wrote the operator's agent config");
			expect(run.exitCode).not.toBe(0);
		} finally {
			await fs.rm(path.join(PACKAGE_DIR, PACKAGE_PROBE), { force: true });
		}
	});

	it("fails a package-cwd run that writes the real agent config", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		await Bun.write(
			path.join(PACKAGE_DIR, PACKAGE_PROBE),
			writeNamedConfig(path.join(".omp", "agent", "config.yml")),
		);

		try {
			const run = await runChild(path.join(PACKAGE_DIR, PACKAGE_PROBE), {
				box,
				cwd: PACKAGE_DIR,
				scriptArgs: [PACKAGE_PROBE],
			});

			expect(run.output).toContain("wrote the operator's agent config");
			expect(run.exitCode).not.toBe(0);
		} finally {
			await fs.rm(path.join(PACKAGE_DIR, PACKAGE_PROBE), { force: true });
		}
	});

	it("keeps the resolved agent dir for a suite that opts out of the relocation", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			`import { expect, it } from "bun:test";

it("keeps the real agent dir", () => {
	expect(process.env.PI_CODING_AGENT_DIR).toBeUndefined();
});
`,
		);

		const run = await runChild(entry, {
			box,
			cwd: REPO_ROOT,
			env: { OMP_TEST_AGENT_DIR_ISOLATION: "off" },
		});

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
	});

	it("does not watch an agent dir the caller sandboxed outside the real config root", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const agentDir = path.join(home.path(), "sandbox-agent");
		const entry = await writeEntry(path.join(home.path(), "entry"), "escape.test.ts", WRITE_THROUGH_ENV);

		const run = await runChild(entry, { box, cwd: REPO_ROOT, env: { PI_CODING_AGENT_DIR: agentDir } });

		expect(run.output).toContain("1 pass");
		expect(run.exitCode).toBe(0);
		expect(run.output).not.toContain("wrote the operator's agent config");
		expect(await Bun.file(path.join(agentDir, "config.yml")).text()).toBe(CLOBBER);
	});

	it("watches the profile dir a padded OMP_PROFILE resolves to", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			writeNamedConfig(path.join(".omp", "profiles", "work", "agent", "config.yml")),
		);

		const run = await runChild(entry, { box, cwd: REPO_ROOT, env: { OMP_PROFILE: " work " } });

		expect(run.output).toContain("wrote the operator's agent config");
		expect(run.exitCode).not.toBe(0);
	});

	it("watches the default agent dir when OMP_PROFILE is unusable", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			writeNamedConfig(path.join(".omp", "agent", "config.yml")),
		);

		const run = await runChild(entry, { box, cwd: REPO_ROOT, env: { OMP_PROFILE: "BAD NAME" } });

		expect(run.output).toContain("wrote the operator's agent config");
		expect(run.exitCode).not.toBe(0);
	});

	it("watches the config root PI_CONFIG_DIR selects", async () => {
		using home = TempDir.createSync("pi-stats-agent-config-guard-");
		const box = await sandbox(home);
		const entry = await writeEntry(
			path.join(home.path(), "entry"),
			"escape.test.ts",
			writeNamedConfig(path.join(".omp-guard-test", "agent", "config.yml")),
		);

		const run = await runChild(entry, {
			box,
			cwd: REPO_ROOT,
			env: { PI_CONFIG_DIR: ".omp-guard-test" },
		});

		expect(run.output).toContain("wrote the operator's agent config");
		expect(run.exitCode).not.toBe(0);
	});
});
