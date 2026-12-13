/**
 * Shared test isolation for stats Bun tests.
 *
 * The default profile's stats.db is redirected to `$XDG_DATA_HOME/omp/stats.db`
 * by {@link DirResolver} whenever `agentDirOverride === defaultAgent`. Tests
 * that only set `PI_CONFIG_DIR` + `setAgentDir(<home>/<config>/agent)` resolve
 * to that default and silently share `stats.db` across files when an XDG
 * variable is set (e.g. CI's `XDG_DATA_HOME`), producing the cross-test row
 * pollution that fails `db-range`, `behavior-backfill`, `priority-premium-*`,
 * and `agent-type` runs.
 *
 * `installStatsTestIsolation` snapshots and clears `XDG_*_HOME` plus
 * `PI_CONFIG_DIR` for the test, points the agent directory at a fresh
 * `TempDir`, closes the stats DB handle, and tears everything back down in the
 * matching `afterEach`.
 */
import { afterEach, beforeEach } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { getAgentDir, isTestOnRealAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

/** `TempDir` of the running test, so {@link agentConfigPathForTest} can prove the agent dir is inside it. */
let activeIsolation: TempDir | null = null;

export interface StatsTestIsolation {
	/** Active per-test `TempDir`. Null between tests. */
	current(): TempDir | null;
}

export function installStatsTestIsolation(prefix: string): StatsTestIsolation {
	const originalAgentDir = getAgentDir();
	let originalConfigDir: string | undefined;
	const originalXdg: Record<string, string | undefined> = {};
	let tempDir: TempDir | null = null;

	beforeEach(() => {
		tempDir = TempDir.createSync(prefix);
		activeIsolation = tempDir;
		originalConfigDir = process.env.PI_CONFIG_DIR;
		for (const key of XDG_KEYS) {
			originalXdg[key] = process.env[key];
			delete process.env[key];
		}
		const configDir = path.relative(os.homedir(), tempDir.join("config"));
		process.env.PI_CONFIG_DIR = configDir;
		setAgentDir(path.join(os.homedir(), configDir, "agent"));
	});

	afterEach(() => {
		closeDb();
		if (originalConfigDir === undefined) {
			delete process.env.PI_CONFIG_DIR;
		} else {
			process.env.PI_CONFIG_DIR = originalConfigDir;
		}
		for (const key of XDG_KEYS) {
			const prior = originalXdg[key];
			if (prior === undefined) delete process.env[key];
			else process.env[key] = prior;
		}
		setAgentDir(originalAgentDir);
		tempDir?.removeSync();
		tempDir = null;
		activeIsolation = null;
	});

	return {
		current() {
			return tempDir;
		},
	};
}

/**
 * Absolute path of `config.yml` inside the isolated per-test agent dir.
 *
 * A test must never derive that path from `getAgentDir()` alone: `bun test` resolves the default
 * agent dir to the developer's real `~/.omp/agent` until {@link installStatsTestIsolation} moves it,
 * and `Bun.write` truncates the whole file. That is how a stats test replaced the operator's routing
 * config with two `openDesign` keys on 2026-12-12. This helper refuses that write instead of
 * performing it; the preload (`scripts/test-agent-config-guard.ts`, wired into `bunfig.toml`, every
 * package test script and the CI runner) moves the run off the real agent dir and fails any run that
 * reaches that file another way.
 *
 * @throws Error when no isolation is installed, or when the process resolves the real agent dir.
 */
export function agentConfigPathForTest(): string {
	const agentDir = getAgentDir();
	if (isTestOnRealAgentDir()) {
		throw new Error(
			`refusing to write the operator's agent config from a test: the process still resolves the real agent dir (${agentDir}). ` +
				"Call installStatsTestIsolation() at the top of the file before writing agent state.",
		);
	}
	const isolated = activeIsolation;
	if (!isolated) {
		throw new Error(
			`refusing to write the operator's agent config from a test: no per-test agent dir is installed. ` +
				`The process resolves ${agentDir}.`,
		);
	}
	const relative = path.relative(isolated.path(), agentDir);
	if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(
			`refusing to write the operator's agent config from a test: the process resolves ${agentDir}, outside the isolated dir ${isolated.path()}.`,
		);
	}
	return path.join(agentDir, "config.yml");
}
