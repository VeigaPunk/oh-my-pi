/**
 * Keep a `bun test` run out of the operator's own agent config.
 *
 * Bun reads `bunfig.toml` from its working directory only, so the root preload does not reach a
 * `bun test` started inside a package: that is how a stats test replaced the developer's whole
 * `~/.omp/agent/config.yml` with two `openDesign` keys on 2026-12-12 (`Bun.write` truncates, and the
 * process still resolved the real agent dir). Every package that has a test suite carries its own
 * `bunfig.toml` preloading this file, and the write-site guard (`agentConfigPathForTest()` in the
 * stats test helpers) refuses that same write up front. This file is the net for every other writer.
 *
 * Two layers:
 *
 * - Preventive: when the process would resolve the operator's agent dir, `PI_CODING_AGENT_DIR` is
 *   pointed at a fresh temp dir before any test module loads, so a stray writer that goes through
 *   `getAgentDir()` lands there instead of the real file; the directory is removed after the last test.
 *   A suite that must observe the default or profile resolution opts out with
 *   `OMP_TEST_AGENT_DIR_ISOLATION=off`; a process already started with a sandbox agent dir, and a
 *   named profile (whose agent dir cannot be moved by the environment), keep what they resolve.
 * - Detective: the operator's `config.yml`/`config.yaml` are fingerprinted at process start and
 *   compared in `afterAll`, so a write that names the real path directly still fails the run.
 */
import { afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";

/**
 * `config.yml`/`config.yaml` from `MAIN_CONFIG_FILENAMES` in `packages/utils/src/dirs.ts`, which is
 * not imported here: it pulls `@oh-my-pi/pi-natives` into every test process, including checkouts
 * where that addon has not been built yet.
 */
const CONFIG_FILENAMES = ["config.yml", "config.yaml"] as const;

/** Opt-out for a suite that must resolve the operator's real agent dir. */
const ISOLATION_ENV = "OMP_TEST_AGENT_DIR_ISOLATION";

/** `PROFILE_NAME_RE` and the Windows device aliases from `normalizeProfileName` in `packages/utils/src/dirs.ts`. */
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i;

/**
 * Profile the process resolves, reproduced from `resolveProfileEnv`/`normalizeProfileName` in
 * `packages/utils/src/dirs.ts` (not imported here, same reason as above): `OMP_PROFILE` wins over the
 * legacy `PI_PROFILE`, whitespace and the `default` sentinel select the default profile, and an
 * unusable name falls back to the default profile as the module-load resolver does.
 */
function resolvedProfile(): string | undefined {
	const raw = process.env.OMP_PROFILE !== undefined ? process.env.OMP_PROFILE : process.env.PI_PROFILE;
	const name = raw?.trim();
	if (!name || name === "default") return undefined;
	if (
		name === "." ||
		name === ".." ||
		name.endsWith(".") ||
		!PROFILE_NAME_RE.test(name) ||
		WINDOWS_RESERVED_BASENAME_RE.test(name)
	) {
		return undefined;
	}
	return name;
}

/** `$HOME/$PI_CONFIG_DIR` — the operator's own config tree, everything this guard protects. */
function realConfigRoot(): string {
	return path.resolve(path.join(homedir(), process.env.PI_CONFIG_DIR || ".omp"));
}

/**
 * `config.yml`/`config.yaml` files a test could reach: the agent dir the process resolves now, plus
 * the default-profile one a stale module or a literal path can still name.
 */
function watchedFiles(): string[] {
	const root = realConfigRoot();
	const profile = resolvedProfile();
	const agentDirs = [
		path.join(profile === undefined ? root : path.join(root, "profiles", profile), "agent"),
		path.join(root, "agent"),
	];
	const override = process.env.PI_CODING_AGENT_DIR;
	if (override !== undefined) {
		// An override outside the operator tree is a sandbox the caller chose on purpose; watching it
		// would fail a run over a file the operator never owned.
		const relative = path.relative(root, path.resolve(override));
		if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
			agentDirs.push(path.resolve(override));
		}
	}
	return [...new Set(agentDirs)].flatMap(dir => CONFIG_FILENAMES.map(name => path.join(dir, name)));
}

/**
 * Point the run at a throwaway agent dir when it would otherwise resolve the operator's, so a test
 * writing `getAgentDir()` cannot reach the real file. Returns the directory it created, which the
 * `afterAll` below removes once every test has run (`bun test` never fires `process.on("exit")`).
 */
function isolateAgentDir(root: string): string | undefined {
	if (process.env[ISOLATION_ENV] === "off") return undefined;
	// A named profile derives its agent dir from the config root, so this variable cannot move it;
	// the fingerprint check below still reports a write.
	if (resolvedProfile() !== undefined) return undefined;
	const override = process.env.PI_CODING_AGENT_DIR;
	if (override !== undefined) {
		const relative = path.relative(root, path.resolve(override));
		const outside = relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative));
		if (outside) return undefined;
	}
	const isolated = mkdtempSync(path.join(tmpdir(), "omp-test-agent-"));
	process.env.PI_CODING_AGENT_DIR = isolated;
	return isolated;
}

function fingerprint(file: string): string | null {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const watched = watchedFiles();
const before = new Map(watched.map(file => [file, fingerprint(file)]));
const isolated = isolateAgentDir(realConfigRoot());

afterAll(() => {
	const changed = watched.filter(file => fingerprint(file) !== before.get(file));
	if (isolated !== undefined) rmSync(isolated, { recursive: true, force: true });
	if (changed.length === 0) return;
	throw new Error(
		`a test wrote the operator's agent config: ${changed.join(", ")}. ` +
			"Point the test at a temp agent dir first (setAgentDir(), installStatsTestIsolation(), Settings.isolated()) " +
			"and never write through the default getAgentDir().",
	);
});
