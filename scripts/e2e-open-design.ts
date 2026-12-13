/**
 * One command for the Open Design end-to-end round: `bun run e2e:open-design`.
 *
 * Runs every live leg against the daemon `OD_DAEMON_URL` names, in the order a failure is easiest to attribute:
 *
 *   suites  packages/coding-agent/test/open-design-e2e-{tool,cli,relay}.test.ts, one `bun test` process
 *   smoke   packages/open-design/scripts/smoke.ts
 *   stats   packages/stats/scripts/e2e-open-design.ts (HTTP proxy pass, then the dashboard in Chromium)
 *   panel   packages/browser-relay/scripts/e2e-open-design.ts (unpacked extension, native messaging, side panel)
 *   export  packages/collab-web/scripts/e2e-open-design.ts (the offline export, in Chromium)
 *
 * `OMP_E2E_LEGS=suites,stats` narrows the round; the default runs all five. Legs run sequentially because the stats
 * leg binds fixed ports (17520-17529) and the browser legs each start a Chromium.
 *
 * Media: the daemon, not this script, decides whether placeholder generation is allowed — it reads
 * `OD_MEDIA_ALLOW_STUBS` from *its own* environment at start. Set `OMP_E2E_MEDIA_STUBS=1` here to assert that the
 * daemon you point at serves placeholders; without it the media cases skip and this script never forwards an ambient
 * copy of the variable, because forwarding one would make the suites claim a daemon capability nobody checked.
 *
 * Without a reachable daemon the command prints how to start one and exits 0, so it can sit in a pipeline without an
 * external dependency. `OMP_E2E_REQUIRE_DAEMON=1` turns that into a hard failure (exit 2) for a gate that must not
 * go green while skipping. See `docs/open-design.md`.
 */
import * as path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "..");

export interface Leg {
	/** What the leg covers, printed when it starts. */
	summary: string;
	/** argv after the Bun executable, resolved against {@link REPO_ROOT}. */
	args: readonly string[];
	/** Environment this leg needs on top of the shared one. */
	env?: Readonly<Record<string, string>>;
}

/** The legs, in the order a failure is easiest to attribute. */
export const LEGS = {
	suites: {
		summary: "coding-agent tool, CLI and relay suites",
		args: [
			"test",
			"packages/coding-agent/test/open-design-e2e-tool.test.ts",
			"packages/coding-agent/test/open-design-e2e-cli.test.ts",
			"packages/coding-agent/test/open-design-e2e-relay.test.ts",
		],
	},
	smoke: {
		summary: "open-design client smoke (projects, clips, preview, HTML and ZIP exports)",
		args: ["packages/open-design/scripts/smoke.ts"],
	},
	stats: {
		summary: "stats dashboard proxy pass and Chromium page pass",
		args: ["packages/stats/scripts/e2e-open-design.ts"],
	},
	panel: {
		summary: "browser-relay side panel through the real unpacked extension",
		args: ["packages/browser-relay/scripts/e2e-open-design.ts"],
	},
	export: {
		summary: "collab export of every Open Design card, offline, in Chromium",
		args: ["packages/collab-web/scripts/e2e-open-design.ts"],
		// The export suite is opt-in so an ordinary `bun test` in that package stays hermetic; this leg is the opt-in.
		env: { OMP_E2E: "1" },
	},
} as const satisfies Record<string, Leg>;

export type LegName = keyof typeof LEGS;

export const LEG_NAMES = Object.keys(LEGS) as LegName[];

/**
 * Variables that must describe this run, never the operator's shell. The agent-dir guard re-points an absent
 * `PI_CODING_AGENT_DIR` at a temp dir; its two escape hatches would switch that protection off, a named profile
 * would move the run onto the operator's config, and an ambient `OD_MEDIA_ALLOW_STUBS` would assert a daemon
 * capability this run never checked.
 */
export const SCRUBBED = [
	"PI_CODING_AGENT_DIR",
	"OMP_TEST_AGENT_DIR_ISOLATION",
	"OMP_PROFILE",
	"PI_PROFILE",
	"OD_MEDIA_ALLOW_STUBS",
] as const;

/** The daemon URL as the suites compare it: no trailing slash (the same rule `harness.ts` applies). */
export function normalizeDaemonUrl(raw: string | undefined): string {
	return (raw ?? "").trim().replace(/\/+$/, "");
}

/**
 * One leg's environment: the caller's, minus {@link SCRUBBED}, plus one daemon and this run's flags.
 *
 * One daemon input drives every leg. The browser legs call it `OMP_E2E_OD_URL`; the panel leg wants the bearer the
 * CLI already takes from `OD_API_TOKEN`, so that is carried over under the panel's name.
 */
export function composeEnv(
	base: Readonly<Record<string, string | undefined>>,
	daemonUrl: string,
	mediaStubs: boolean,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
	for (const key of SCRUBBED) delete env[key];
	env.NO_COLOR = "1";
	env.PI_TEST_RUNTIME = "1";
	env.OD_DAEMON_URL = daemonUrl;
	env.OMP_E2E_OD_URL = daemonUrl;
	const token = env.OD_API_TOKEN?.trim() ?? "";
	if (token !== "") env.OMP_E2E_OD_TOKEN = token;
	if (mediaStubs) {
		env.OMP_E2E_MEDIA_STUBS = "1";
		// The coding-agent suite's own switch; only ever set from the explicit opt-in above.
		env.OD_MEDIA_ALLOW_STUBS = "1";
	}
	return env;
}

/**
 * `OMP_E2E_LEGS` selection. Blank means every leg; names are returned in the order the caller wrote them, without
 * duplicates. An unknown name throws with the valid ones, so a typo cannot silently narrow a gate.
 */
export function selectLegs(raw: string | undefined): LegName[] {
	const names = (raw ?? "")
		.split(",")
		.map(name => name.trim())
		.filter(name => name !== "");
	if (names.length === 0) return [...LEG_NAMES];
	const selected: LegName[] = [];
	for (const name of names) {
		if (!(LEG_NAMES as string[]).includes(name)) {
			throw new Error(`unknown leg ${JSON.stringify(name)}; known legs: ${LEG_NAMES.join(", ")}`);
		}
		if (!selected.includes(name as LegName)) selected.push(name as LegName);
	}
	return selected;
}

/** `/api/version` within three seconds: the daemon is up and past its migrations. */
export async function reachable(url: string, timeoutMs = 3_000): Promise<boolean> {
	try {
		return (await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(timeoutMs) })).ok;
	} catch {
		return false;
	}
}

/** How to get a daemon for this run, printed when there is none. */
function recipe(daemonUrl: string): string[] {
	const port = daemonUrl === "" ? "<free port>" : (/:(\d+)$/.exec(daemonUrl)?.[1] ?? "<free port>");
	return [
		"  Start one (isolated data dir, telemetry off, placeholder media on):",
		"    cd <open-design checkout>",
		`    OD_DATA_DIR=<scratch>/daemon OD_PORT=${port} OD_BIND_HOST=127.0.0.1 \\`,
		"    OPEN_DESIGN_VELA_TELEMETRY=0 OD_NEXT_TASK_OBSERVABILITY_MODE=off OD_MEDIA_ALLOW_STUBS=1 \\",
		`    node apps/daemon/dist/cli.js --port ${port} --host 127.0.0.1 --no-open`,
		`  Then: OD_DAEMON_URL=${daemonUrl === "" ? "http://127.0.0.1:<free port>" : daemonUrl} bun run e2e:open-design`,
		"  A daemon without an available `aider` agent (set AIDER_BIN to any executable stub) skips the run cases;",
		"  one started without placeholder providers (OD_MEDIA_ALLOW_STUBS=1) skips the media cases — pass",
		"  OMP_E2E_MEDIA_STUBS=1 to assert placeholders instead of skipping. OMP_E2E_REQUIRE_DAEMON=1 makes a",
		"  missing daemon a failure (exit 2) instead of a skip; OMP_E2E_LEGS names the legs to run.",
	];
}

async function main(): Promise<number> {
	const daemonUrl = normalizeDaemonUrl(Bun.env.OD_DAEMON_URL);
	const requireDaemon = Bun.env.OMP_E2E_REQUIRE_DAEMON === "1";
	const mediaStubs = Bun.env.OMP_E2E_MEDIA_STUBS === "1";

	let legs: LegName[];
	try {
		legs = selectLegs(Bun.env.OMP_E2E_LEGS);
	} catch (error) {
		console.error(`open-design e2e: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}

	if (daemonUrl === "" || !(await reachable(daemonUrl))) {
		console.log(
			[
				daemonUrl === ""
					? "open-design e2e: no daemon — OD_DAEMON_URL is unset."
					: `open-design e2e: no daemon — ${daemonUrl} did not answer /api/version.`,
				...recipe(daemonUrl),
			].join("\n"),
		);
		if (requireDaemon) {
			console.error("open-design e2e: OMP_E2E_REQUIRE_DAEMON=1 is set, so a missing daemon is a failure.");
			return 2;
		}
		return 0;
	}

	const env = composeEnv(Bun.env, daemonUrl, mediaStubs);
	console.log(`open-design e2e: daemon ${daemonUrl}${mediaStubs ? " (placeholder media asserted)" : ""}`);
	const started = Date.now();
	const failures: Array<{ leg: LegName; code: number }> = [];
	for (const leg of legs) {
		const definition = LEGS[leg];
		console.log(`\nopen-design e2e: ${leg} — ${definition.summary}`);
		const legStarted = Date.now();
		const run = Bun.spawn([process.execPath, ...definition.args], {
			cwd: REPO_ROOT,
			env: { ...env, ...definition.env },
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		const code = await run.exited;
		const seconds = Math.round((Date.now() - legStarted) / 1000);
		console.log(`open-design e2e: ${leg} ${code === 0 ? "passed" : `failed (exit ${code})`} in ${seconds}s`);
		if (code !== 0) failures.push({ leg, code });
	}

	const seconds = Math.round((Date.now() - started) / 1000);
	if (failures.length > 0) {
		console.log(
			`\nopen-design e2e: failed in ${seconds}s — ${failures.map(entry => `${entry.leg} (exit ${entry.code})`).join(", ")}`,
		);
		return 1;
	}
	console.log(`\nopen-design e2e: ${legs.length} leg${legs.length === 1 ? "" : "s"} passed in ${seconds}s`);
	return 0;
}

if (import.meta.main) process.exit(await main());
