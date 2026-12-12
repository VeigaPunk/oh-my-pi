import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const packageDir = path.resolve(import.meta.dir, "..");
const savedHome = process.env.HOME;

let scratch: string;
let realHome: string;
let homeLink: string;
let elsewhere: string;

// Bun snapshots `$HOME` at startup: reassigning `process.env.HOME` after boot does not move
// `os.homedir()`. Each guard call therefore runs in a child spawned with the HOME under test.
const GUARD_PROBE = `
const { assertSafeOutputDirectory } = await import(process.env.GUARD_MODULE);
if (typeof assertSafeOutputDirectory !== "function") {
	console.error("missing export: assertSafeOutputDirectory");
	process.exitCode = 2;
} else {
	try {
		await assertSafeOutputDirectory(process.env.GUARD_TARGET);
		console.log("ACCEPT");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes("Refusing to clear")) {
			console.error(message);
			process.exitCode = 2;
		} else {
			console.error(message);
			console.log("REJECT");
		}
	}
}
`;

interface GuardRun {
	stdout: string;
	stderr: string;
	exitCode: number | null;
}

function runGuard(target: string, home: string | undefined): GuardRun {
	const env: Record<string, string | undefined> = {
		...process.env,
		GUARD_MODULE: pathToFileURL(path.join(packageDir, "scripts/build-extension.ts")).href,
		GUARD_TARGET: target,
	};
	if (home === undefined) delete env.HOME;
	else env.HOME = home;
	const result = Bun.spawnSync({
		cmd: [process.execPath, "-e", GUARD_PROBE],
		cwd: packageDir,
		env,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	return { stdout: result.stdout.toString().trim(), stderr: result.stderr.toString(), exitCode: result.exitCode };
}

function expectRefusal(target: string, home: string | undefined): void {
	const run = runGuard(target, home);
	expect(run.stdout).toBe("REJECT");
	expect(run.stderr).toContain("Refusing to clear");
}

beforeAll(async () => {
	// Respect the host's TMPDIR (and platform temp overrides) rather than assuming a machine-specific /fast mount.
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-relay-build-test-"));
	realHome = path.join(scratch, "real-home");
	homeLink = path.join(scratch, "home-link");
	elsewhere = path.join(scratch, "elsewhere");
	await fs.mkdir(realHome);
	await fs.mkdir(elsewhere);
	await fs.writeFile(path.join(realHome, "marker"), "keep");
	await fs.symlink(realHome, homeLink, "dir");
});

afterAll(async () => {
	if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});

// Finding L12: the guard compared a canonical `--out-dir` against the literal `os.homedir()`. Passing
// the real directory behind a symlinked home slipped through, and `fs.rm` then cleared the real home.
it("refuses the canonical directory behind a symlinked home", async () => {
	const canonicalHome = await fs.realpath(realHome);
	expect(canonicalHome).toBe(await fs.realpath(homeLink));
	expectRefusal(canonicalHome, homeLink);
});

// The guard protects the home directory itself, not everything below it: `--out-dir ~/scratch/extension`
// stays legitimate. A directory inside the canonically-resolved home is observed as accepted, not asserted.
it("accepts an unrelated output directory outside home and the checkout", async () => {
	const run = runGuard(elsewhere, homeLink);
	expect(run.stdout).toBe("ACCEPT");
});

it("refuses targets inside or containing the checkout, including a ..-prefixed child", () => {
	expectRefusal(packageDir, homeLink);
	expectRefusal(path.resolve(packageDir, "../.."), homeLink);
	expectRefusal(path.join(path.dirname(packageDir), "..extension"), homeLink);
});

// The same symlinked home through the real `--out-dir` entry point: the guard must refuse before
// `fs.rm` runs, so the fake home (and its marker) must survive. Pre-fix this wiped the real directory.
it("refuses --out-dir through a symlinked HOME before clearing anything", async () => {
	const marker = path.join(realHome, "marker");
	const result = Bun.spawnSync({
		cmd: [process.execPath, path.join(packageDir, "scripts/build-extension.ts"), "--out-dir", homeLink],
		cwd: packageDir,
		env: { ...process.env, HOME: homeLink },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 60_000,
	});
	const stderr = result.stderr.toString();
	expect(result.exitCode).not.toBe(0);
	expect(stderr).toContain("Refusing to clear");
	expect(await fs.readFile(marker, "utf8")).toBe("keep");
}, 70_000);

// Non-symlink regression guard: the plain home directory is still rejected.
it("still refuses the real home directory when it is not behind a symlink", () => {
	expectRefusal(os.homedir(), savedHome);
});

it("refuses a non-empty directory without an omp build marker without deleting anything", async () => {
	const foreign = path.join(scratch, "foreign");
	await fs.mkdir(foreign);
	const marker = path.join(foreign, "keep-me.txt");
	await fs.writeFile(marker, "keep");
	const result = Bun.spawnSync({
		cmd: [process.execPath, path.join(packageDir, "scripts/build-extension.ts"), "--out-dir", foreign],
		cwd: packageDir,
		env: { ...process.env, HOME: homeLink },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	expect(result.exitCode).not.toBe(0);
	expect(result.stderr.toString()).toContain("needs an omp build marker");
	expect(await fs.readFile(marker, "utf8")).toBe("keep");
});

it("accepts --out-dir=<path> and writes a marked, loadable extension", async () => {
	const output = path.join(scratch, "unpacked-equals");
	const result = Bun.spawnSync({
		cmd: [process.execPath, path.join(packageDir, "scripts/build-extension.ts"), `--out-dir=${output}`],
		cwd: packageDir,
		env: { ...process.env, HOME: homeLink },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 70_000,
	});
	expect(result.exitCode).toBe(0);
	expect(JSON.parse(await fs.readFile(path.join(output, "manifest.json"), "utf8"))).toHaveProperty("manifest_version");
	expect(await fs.readFile(path.join(output, ".omp-relay-build"), "utf8")).toContain("unpacked build");
}, 70_000);
