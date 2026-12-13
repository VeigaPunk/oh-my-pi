/**
 * Every `bun test` cwd must be able to reach the agent-config guard.
 *
 * `scripts/test-agent-config-guard.ts` moves a run off the operator's real agent directory and
 * fails the run if it writes there anyway. Bun reads `bunfig.toml` from the process working
 * directory only and never looks upward, so the repo-root preload does not reach a run started
 * inside a package: each such root has to name the guard itself, either in its own `bunfig.toml`
 * (`[test] preload`) or in its `test` script (`--preload`).
 *
 * This walks the directories a human or CI job is documented to run tests from — every workspace
 * member that holds test files, plus the non-workspace test roots — and asserts the guard is
 * reachable from that cwd with a path that resolves the way Bun resolves it: relative to the cwd.
 * A package added without guard wiring, or a `bunfig.toml` that forgets the preload while
 * shadowing the root one, turns this red before it can touch the real config.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const guardPath = path.join(repoRoot, "scripts/test-agent-config-guard.ts");
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
/** Test roots that no workspace glob covers, but that the docs allow running `bun test` from. */
const extraTestRoots = [".", "scripts", "tools/vibe-acp-orchestrator"];
const skippedDirs: Record<string, true> = {
	node_modules: true,
	".git": true,
	dist: true,
	"dist-chrome": true,
	"dist-firefox": true,
	target: true,
	bun: true,
};

interface TestRoot {
	/** Absolute directory a test run may use as cwd. */
	dir: string;
	/** Repo-relative label used in failure messages. */
	label: string;
}

async function statKind(target: string): Promise<"file" | "dir" | undefined> {
	try {
		const stats = await fs.stat(target);
		return stats.isDirectory() ? "dir" : "file";
	} catch {
		return undefined;
	}
}

/** True once any test file is found at or below `dir`; stops at the first hit. */
async function holdsTests(dir: string): Promise<boolean> {
	const entries = await fs.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isFile()) {
			if (TEST_FILE_RE.test(entry.name)) return true;
			continue;
		}
		if (!entry.isDirectory() || skippedDirs[entry.name]) continue;
		if (await holdsTests(path.join(dir, entry.name))) return true;
	}
	return false;
}

/** Workspace patterns from the root manifest, in the shape both bun and npm accept. */
async function workspaceGlobs(): Promise<string[]> {
	const manifest: unknown = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
	if (manifest === null || typeof manifest !== "object" || !("workspaces" in manifest)) {
		throw new Error("root package.json declares no workspaces");
	}
	const workspaces = manifest.workspaces;
	if (Array.isArray(workspaces)) {
		return workspaces.filter((entry): entry is string => typeof entry === "string");
	}
	if (workspaces !== null && typeof workspaces === "object" && "packages" in workspaces) {
		const { packages } = workspaces;
		if (Array.isArray(packages)) return packages.filter((entry): entry is string => typeof entry === "string");
	}
	throw new Error("root package.json declares no workspace package patterns");
}

/**
 * The roots this test polices: workspace members (globs expanded the way the package manager
 * expands them) that contain tests, plus the extra roots. Roots without tests are skipped — a
 * `bun test` there collects nothing, so no bunfig can matter.
 */
async function testRoots(): Promise<TestRoot[]> {
	const candidates: TestRoot[] = [];
	for (const pattern of await workspaceGlobs()) {
		if (pattern.endsWith("/*")) {
			const parent = path.join(repoRoot, pattern.slice(0, -2));
			if ((await statKind(parent)) !== "dir") continue;
			const entries = await fs.readdir(parent, { withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const dir = path.join(parent, entry.name);
				if ((await statKind(path.join(dir, "package.json"))) !== "file") continue;
				candidates.push({ dir, label: path.relative(repoRoot, dir) });
			}
			continue;
		}
		const dir = path.join(repoRoot, pattern);
		if ((await statKind(dir)) !== "dir") continue;
		candidates.push({ dir, label: pattern });
	}
	for (const label of extraTestRoots) {
		candidates.push({ dir: path.resolve(repoRoot, label), label });
	}

	const roots: TestRoot[] = [];
	for (const candidate of candidates) {
		if ((await statKind(candidate.dir)) !== "dir") continue;
		if (await holdsTests(candidate.dir)) roots.push(candidate);
	}
	return roots.sort((a, b) => a.label.localeCompare(b.label));
}

/** Preload entries a `bunfig.toml` in `dir` would hand a test run started there. */
async function bunfigPreloads(dir: string): Promise<string[]> {
	let text: string;
	try {
		text = await fs.readFile(path.join(dir, "bunfig.toml"), "utf8");
	} catch {
		return [];
	}
	const config: unknown = Bun.TOML.parse(text);
	if (config === null || typeof config !== "object" || !("test" in config)) return [];
	const { test } = config;
	if (test === null || typeof test !== "object" || !("preload" in test)) return [];
	const { preload } = test;
	if (typeof preload === "string") return [preload];
	if (Array.isArray(preload)) return preload.filter((entry): entry is string => typeof entry === "string");
	return [];
}

/** Preload entries the package's own `test` script passes, e.g. `bun test --preload <guard>`. */
async function scriptPreloads(dir: string): Promise<string[]> {
	let text: string;
	try {
		text = await fs.readFile(path.join(dir, "package.json"), "utf8");
	} catch {
		return [];
	}
	const manifest: unknown = JSON.parse(text);
	if (manifest === null || typeof manifest !== "object" || !("scripts" in manifest)) return [];
	const { scripts } = manifest;
	if (scripts === null || typeof scripts !== "object" || !("test" in scripts)) return [];
	const { test } = scripts;
	if (typeof test !== "string") return [];
	const preloads: string[] = [];
	const tokens = test.split(/\s+/).filter(Boolean);
	for (const [index, token] of tokens.entries()) {
		if (token === "--preload") {
			const value = tokens[index + 1];
			if (value !== undefined) preloads.push(value);
			continue;
		}
		if (token.startsWith("--preload=")) preloads.push(token.slice("--preload=".length));
	}
	return preloads;
}

describe("agent-config guard wiring", () => {
	it("finds the test roots it is supposed to police", async () => {
		const roots = await testRoots();
		// A broken workspace-glob walk would turn every assertion below into a vacuous pass.
		expect(roots.length).toBeGreaterThanOrEqual(16);
		const labels = roots.map(root => root.label);
		expect(labels).toContain("packages/stats");
		expect(labels).toContain("python/robomp/web");
		expect(labels).toContain("scripts");
	});

	it("reaches the guard from every root a `bun test` may start in", async () => {
		const roots = await testRoots();
		const unwired: string[] = [];
		for (const root of roots) {
			// Bun resolves a preload entry against the cwd that loaded the config, i.e. `root.dir`.
			const preloads = [...(await bunfigPreloads(root.dir)), ...(await scriptPreloads(root.dir))];
			if (preloads.some(entry => path.resolve(root.dir, entry) === guardPath)) continue;
			const guardRelative = path.relative(root.dir, guardPath).split(path.sep).join("/");
			unwired.push(
				`${root.label}: no bunfig \`[test] preload\` or \`test\` script \`--preload\` resolving to scripts/test-agent-config-guard.ts (from there: "${guardRelative}")`,
			);
		}
		expect(unwired).toEqual([]);
	});
});
