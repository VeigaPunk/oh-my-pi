/**
 * Units for the Open Design e2e runner: the environment a leg inherits, the leg table, and the two ways the command
 * refuses to go green while skipping (an unknown leg, `OMP_E2E_REQUIRE_DAEMON=1` without a daemon).
 *
 * The environment contract is the part with teeth: the live suites branch on these variables, so an inherited
 * `OMP_TEST_AGENT_DIR_ISOLATION=off` or an ambient `OD_MEDIA_ALLOW_STUBS=1` would change what "passed" means.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { composeEnv, LEG_NAMES, LEGS, normalizeDaemonUrl, REPO_ROOT, SCRUBBED, selectLegs } from "./e2e-open-design";

/** Spawn the runner with only the variables a gate may see, so the test never reads the operator's shell. */
async function run(overrides: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([process.execPath, "scripts/e2e-open-design.ts"], {
		cwd: REPO_ROOT,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			TMPDIR: process.env.TMPDIR ?? "/tmp",
			NO_COLOR: "1",
			...overrides,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}

describe("normalizeDaemonUrl", () => {
	it("trims and strips every trailing slash, and maps absent to empty", () => {
		expect(normalizeDaemonUrl("  http://127.0.0.1:7456///  ")).toBe("http://127.0.0.1:7456");
		expect(normalizeDaemonUrl("http://127.0.0.1:7456")).toBe("http://127.0.0.1:7456");
		expect(normalizeDaemonUrl("")).toBe("");
		expect(normalizeDaemonUrl(undefined)).toBe("");
	});
});

describe("composeEnv", () => {
	const base = {
		PATH: "/usr/bin",
		OD_DAEMON_URL: "http://127.0.0.1:9",
		OMP_E2E_OD_URL: "http://stale:7456",
		OMP_TEST_AGENT_DIR_ISOLATION: "off",
		OMP_PROFILE: "work",
		PI_PROFILE: "work",
		PI_CODING_AGENT_DIR: "/home/someone/.omp/agent",
		OD_MEDIA_ALLOW_STUBS: "1",
	};

	it("drops the agent-dir escape hatches and the daemon's media flag", () => {
		const env = composeEnv(base, "http://127.0.0.1:17531", false);
		for (const key of SCRUBBED) expect(env[key]).toBeUndefined();
		expect(env.PATH).toBe("/usr/bin");
	});

	it("declares this run's daemon under both names, without a trailing slash", () => {
		const env = composeEnv(base, normalizeDaemonUrl("http://127.0.0.1:17531/"), false);
		expect(env.OD_DAEMON_URL).toBe("http://127.0.0.1:17531");
		expect(env.OMP_E2E_OD_URL).toBe("http://127.0.0.1:17531");
		expect(env.NO_COLOR).toBe("1");
		expect(env.PI_TEST_RUNTIME).toBe("1");
	});

	it("carries the daemon bearer to the panel leg's name, and invents none", () => {
		expect(
			composeEnv({ ...base, OD_API_TOKEN: " bearer-value " }, "http://127.0.0.1:17531", false).OMP_E2E_OD_TOKEN,
		).toBe("bearer-value");
		expect(composeEnv(base, "http://127.0.0.1:17531", false).OMP_E2E_OD_TOKEN).toBeUndefined();
		expect(
			composeEnv({ ...base, OD_API_TOKEN: "   " }, "http://127.0.0.1:17531", false).OMP_E2E_OD_TOKEN,
		).toBeUndefined();
	});

	it("asserts placeholder media only on the explicit opt-in", () => {
		// The daemon reads OD_MEDIA_ALLOW_STUBS from its own environment; a forwarded copy would claim a capability
		// this run never checked, so without the opt-in the media cases must see nothing at all.
		const without = composeEnv(base, "http://127.0.0.1:17531", false);
		expect(without.OD_MEDIA_ALLOW_STUBS).toBeUndefined();
		expect(without.OMP_E2E_MEDIA_STUBS).toBeUndefined();

		const withStubs = composeEnv(base, "http://127.0.0.1:17531", true);
		expect(withStubs.OD_MEDIA_ALLOW_STUBS).toBe("1");
		expect(withStubs.OMP_E2E_MEDIA_STUBS).toBe("1");
	});

	it("does not copy undefined values", () => {
		expect(
			"NULL_LEFTOVER" in composeEnv({ PATH: "/usr/bin", NULL_LEFTOVER: undefined }, "http://127.0.0.1:1", false),
		).toBe(false);
	});
});

describe("selectLegs", () => {
	it("runs every leg, in declaration order, when nothing is selected", () => {
		expect(selectLegs(undefined)).toEqual(LEG_NAMES);
		expect(selectLegs("  ")).toEqual(LEG_NAMES);
		expect(LEG_NAMES).toEqual(["suites", "smoke", "stats", "panel", "export"]);
	});

	it("honours the caller's order, trims, and de-duplicates", () => {
		expect(selectLegs("stats, stats ,export")).toEqual(["stats", "export"]);
		expect(selectLegs("export,suites")).toEqual(["export", "suites"]);
	});

	it("refuses an unknown leg by name instead of silently narrowing the gate", () => {
		expect(() => selectLegs("suites,bogus")).toThrow(/unknown leg "bogus".*suites, smoke, stats, panel, export/);
	});
});

describe("leg table", () => {
	it("points every leg at a file this checkout has", async () => {
		for (const name of LEG_NAMES) {
			const { args } = LEGS[name];
			expect(args.length).toBeGreaterThan(0);
			for (const arg of args) {
				if (!arg.startsWith("packages/") && !arg.startsWith("scripts/")) continue;
				expect({ leg: name, arg, exists: await Bun.file(path.join(REPO_ROOT, arg)).exists() }).toEqual({
					leg: name,
					arg,
					exists: true,
				});
			}
		}
	});
});

describe("command exit codes", () => {
	it("exits 0 with the start recipe when no daemon answers", async () => {
		const result = await run({ OD_DAEMON_URL: "http://127.0.0.1:9" });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("no daemon");
		expect(result.stdout).toContain("OD_DATA_DIR");
	});

	it("exits 2 when OMP_E2E_REQUIRE_DAEMON=1 and no daemon answers", async () => {
		const result = await run({ OD_DAEMON_URL: "http://127.0.0.1:9", OMP_E2E_REQUIRE_DAEMON: "1" });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("OMP_E2E_REQUIRE_DAEMON=1");
	});

	it("exits 2 and names the valid legs when OMP_E2E_LEGS is misspelt", async () => {
		const result = await run({ OD_DAEMON_URL: "http://127.0.0.1:9", OMP_E2E_LEGS: "bogus" });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("unknown leg");
		expect(result.stderr).toContain("panel");
	});
});
