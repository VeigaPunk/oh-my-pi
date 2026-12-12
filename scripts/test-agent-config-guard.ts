/**
 * Fail a `bun test` run that writes the operator's own agent config.
 *
 * `bunfig.toml` preloads this file for every `bun test`, so the whole check costs one
 * `readFileSync` per candidate at process start. Tests are supposed to point
 * `setAgentDir()` / `installStatsTestIsolation()` at a temp dir; a test that writes through the
 * process-global `getAgentDir()` instead replaces the developer's whole `config.yml`, because
 * `Bun.write` truncates. That is what happened on 2026-12-12: a stats test overwrote
 * `~/.omp/agent/config.yml` with two `openDesign` keys and the routing config had to be restored
 * from a backup. The write-site guard (`agentConfigPathForTest()` in the stats test helpers)
 * refuses that same write up front; this file is the net for every other writer in every package.
 */
import { afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

/**
 * `config.yml`/`config.yaml` from `MAIN_CONFIG_FILENAMES` in `packages/utils/src/dirs.ts`, which is
 * not imported here: it pulls `@oh-my-pi/pi-natives` into every test process, including checkouts
 * where that addon has not been built yet.
 */
const CONFIG_FILENAMES = ["config.yml", "config.yaml"] as const;

/** Agent dirs a test could reach: the process's own, plus the default one a stale module may hold. */
function watchedAgentDirs(): string[] {
	const home = homedir();
	const configDir = process.env.PI_CONFIG_DIR || ".omp";
	const profile = process.env.OMP_PROFILE || process.env.PI_PROFILE;
	const configRoot = profile ? path.join(home, configDir, "profiles", profile) : path.join(home, configDir);
	const defaultAgentDir = path.join(configRoot, "agent");
	const processAgentDir = process.env.PI_CODING_AGENT_DIR || defaultAgentDir;
	return [...new Set([processAgentDir, defaultAgentDir].map(dir => path.resolve(dir)))];
}

function fingerprint(file: string): string | null {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const watchedFiles = watchedAgentDirs().flatMap(dir => CONFIG_FILENAMES.map(name => path.join(dir, name)));
const before = new Map(watchedFiles.map(file => [file, fingerprint(file)]));

afterAll(() => {
	const changed = watchedFiles.filter(file => fingerprint(file) !== before.get(file));
	if (changed.length === 0) return;
	throw new Error(
		`a test wrote the operator's agent config: ${changed.join(", ")}. ` +
			"Point the test at a temp agent dir first (setAgentDir(), installStatsTestIsolation(), Settings.isolated()) " +
			"and never write through the default getAgentDir().",
	);
});
