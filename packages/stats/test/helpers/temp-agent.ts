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
 * matching `afterEach`. It fails closed: a test whose agent directory, config
 * root, stats database or sessions directory would resolve outside its own
 * `TempDir` (or inside the developer's own omp state) does not run, and
 * {@link StatsTestIsolation.agentPath} refuses to hand out a write target once
 * the process agent directory has drifted from the test's own.
 */
import { afterEach, beforeEach } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import {
	__saveDirsForTests,
	getAgentDir,
	getConfigRootDir,
	getSessionsDir,
	getStatsDbPath,
	setAgentDir,
	TempDir,
} from "@oh-my-pi/pi-utils";

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

/** The omp state this process would use without isolation, captured before any test redirects it. */
const UNISOLATED_STATE_ROOTS = [
	path.join(os.homedir(), ".omp"),
	getConfigRootDir(),
	getAgentDir(),
	path.dirname(getStatsDbPath()),
	getSessionsDir(),
].map(root => path.resolve(root));

function isWithin(child: string, parent: string): boolean {
	const relative = path.relative(parent, child);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Throw unless every omp state location this process resolves sits inside `root` and the agent dir is `agentDir`. */
function assertIsolated(root: string, agentDir: string): void {
	const resolvedAgentDir = path.resolve(getAgentDir());
	if (resolvedAgentDir !== path.resolve(agentDir)) {
		throw new Error(`stats test isolation refused: agent dir is ${resolvedAgentDir}, not this test's ${agentDir}`);
	}
	const locations: Record<string, string> = {
		"agent dir": resolvedAgentDir,
		"config root": getConfigRootDir(),
		"stats database": getStatsDbPath(),
		"sessions dir": getSessionsDir(),
	};
	for (const [name, location] of Object.entries(locations)) {
		const resolved = path.resolve(location);
		if (!isWithin(resolved, root)) {
			throw new Error(`stats test isolation refused: ${name} resolves to ${resolved}, outside ${root}`);
		}
		const shared = UNISOLATED_STATE_ROOTS.find(state => isWithin(resolved, state));
		if (shared) {
			throw new Error(
				`stats test isolation refused: ${name} resolves to ${resolved}, inside the developer's own ${shared}`,
			);
		}
	}
}

export interface StatsTestIsolation {
	/** Active per-test `TempDir`. Null between tests. */
	current(): TempDir | null;
	/**
	 * `name` inside the current test's own agent directory. Throws when no test is active or when the
	 * process agent directory no longer is that directory, so a write can never land in another agent
	 * dir (the developer's own `config.yml` included). Resolve it right before writing; never reuse a
	 * path across an `await` that may change the agent directory.
	 */
	agentPath(name: string): string;
}

export function installStatsTestIsolation(prefix: string): StatsTestIsolation {
	let originalConfigDir: string | undefined;
	const originalXdg: Record<string, string | undefined> = {};
	let restoreDirs: (() => void) | null = null;
	let tempDir: TempDir | null = null;
	let agentDir: string | null = null;

	beforeEach(() => {
		tempDir = TempDir.createSync(prefix);
		// Exact restore point for the resolver and the `PI_CODING_AGENT_DIR`/profile env: re-setting the
		// original agent dir instead would leave `PI_CODING_AGENT_DIR` exported for every later file and child.
		restoreDirs = __saveDirsForTests();
		originalConfigDir = process.env.PI_CONFIG_DIR;
		for (const key of XDG_KEYS) {
			originalXdg[key] = process.env[key];
			delete process.env[key];
		}
		const configDir = path.relative(os.homedir(), tempDir.join("config"));
		process.env.PI_CONFIG_DIR = configDir;
		agentDir = path.join(os.homedir(), configDir, "agent");
		setAgentDir(agentDir);
		assertIsolated(tempDir.path(), agentDir);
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
		restoreDirs?.();
		restoreDirs = null;
		agentDir = null;
		tempDir?.removeSync();
		tempDir = null;
	});

	return {
		current() {
			return tempDir;
		},
		agentPath(name) {
			if (!tempDir || !agentDir) throw new Error("stats test isolation refused: no isolated test is running");
			assertIsolated(tempDir.path(), agentDir);
			return path.join(agentDir, name);
		},
	};
}
