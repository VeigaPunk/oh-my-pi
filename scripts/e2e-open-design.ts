/**
 * One command for the Open Design end-to-end round: `bun run e2e:open-design`.
 *
 * Runs the live-daemon suites in `packages/coding-agent/test/open-design-e2e-*.test.ts` against the
 * daemon `OD_DAEMON_URL` names. Without a reachable daemon it prints how to start one and exits 0, so
 * the command can sit in a pipeline without an external dependency. See `docs/open-design.md`.
 */
import * as path from "node:path";

const SUITES = [
	"packages/coding-agent/test/open-design-e2e-tool.test.ts",
	"packages/coding-agent/test/open-design-e2e-cli.test.ts",
	"packages/coding-agent/test/open-design-e2e-relay.test.ts",
];
const REPO_ROOT = path.resolve(import.meta.dir, "..");

async function reachable(url: string): Promise<boolean> {
	try {
		return (await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(3_000) })).ok;
	} catch {
		return false;
	}
}

const external = Bun.env.OD_DAEMON_URL?.trim() ?? "";
if (external === "" || !(await reachable(external))) {
	console.log(
		[
			external === ""
				? "open-design e2e: skipped — no Open Design daemon."
				: `open-design e2e: skipped — ${external} did not answer /api/version.`,
			"  Start one (isolated data dir, telemetry off, placeholder media on):",
			"    cd <open-design checkout>",
			"    OD_DATA_DIR=<scratch>/daemon OD_PORT=<free port> OD_BIND_HOST=127.0.0.1 \\",
			"    OPEN_DESIGN_VELA_TELEMETRY=0 OD_NEXT_TASK_OBSERVABILITY_MODE=off OD_MEDIA_ALLOW_STUBS=1 \\",
			"    node apps/daemon/dist/cli.js --port <free port> --host 127.0.0.1 --no-open",
			"  Then: OD_DAEMON_URL=http://127.0.0.1:<free port> bun run e2e:open-design",
			"  A daemon without an available `aider` agent skips the run cases; one without",
			"  placeholder providers (OD_MEDIA_ALLOW_STUBS=1) skips the media cases.",
		].join("\n"),
	);
	process.exit(0);
}
{
	console.log(`open-design e2e: using the daemon at ${external}`);
	const started = Date.now();
	const run = Bun.spawn([process.execPath, "test", ...SUITES], {
		cwd: REPO_ROOT,
		env: {
			...Bun.env,
			OD_DAEMON_URL: external,
			// The media cases only submit when the daemon serves placeholders.
			OD_MEDIA_ALLOW_STUBS: "1",
			NO_COLOR: "1",
		},
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await run.exited;
	console.log(`open-design e2e: ${code === 0 ? "passed" : "failed"} in ${Math.round((Date.now() - started) / 1000)}s`);
	process.exitCode = code;
}
