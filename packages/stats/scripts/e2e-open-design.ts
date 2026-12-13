#!/usr/bin/env bun
/**
 * One-command entry for the stats leg of the Open Design e2e round.
 *
 *   bun packages/stats/scripts/e2e-open-design.ts
 *
 * Drives the real dashboard against a real Open Design daemon: the proxy
 * contract over HTTP (`test/e2e/open-design.test.ts`) and every tab of the page
 * in headless Chromium (`test/e2e/dashboard.test.ts`).
 *
 * Environment:
 *   OMP_E2E_OD_URL          Open Design daemon (default http://127.0.0.1:17521)
 *   OMP_E2E_MEDIA_STUBS=1   the daemon was started with OD_MEDIA_ALLOW_STUBS=1, so the
 *                           media pass may run a placeholder generation (free, no provider call)
 *   OMP_E2E_CHROME          Chromium binary (default /usr/bin/chromium)
 *   OMP_E2E_SHOTS           screenshot directory (default <tmp>/omp-open-design-e2e)
 *   OMP_E2E_DASHBOARD_PORT  fixed dashboard port (default 17523)
 *   OMP_E2E_RESTART_PORT    port for the restart scenario (default 17522)
 *   OMP_E2E_REQUIRE_DAEMON=1  a missing daemon is a failure (exit 2) instead of a SKIPPED line
 *
 * Exits 0 with a SKIPPED line when the daemon is not running, so a checkout
 * without Open Design still passes. The browser pass is skipped, and reported,
 * when no Chromium is installed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const packageRoot = path.join(import.meta.dir, "..");
/** No trailing slash, the same rule the suites and the repo-root runner apply. */
const daemonUrl = (process.env.OMP_E2E_OD_URL ?? "http://127.0.0.1:17521").trim().replace(/\/+$/, "");
const chromium = (process.env.OMP_E2E_CHROME ?? "/usr/bin/chromium").trim();
const shots = (process.env.OMP_E2E_SHOTS ?? path.join(os.tmpdir(), "omp-open-design-e2e")).trim();
const mediaStubs = process.env.OMP_E2E_MEDIA_STUBS === "1";
const requireDaemon = process.env.OMP_E2E_REQUIRE_DAEMON === "1";

async function daemonReachable(): Promise<{ ok: boolean; detail: string }> {
	try {
		const response = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(5_000) });
		if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
		const body = (await response.json()) as { version?: { version?: string } };
		return { ok: true, detail: body.version?.version ?? "unknown version" };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
}

const daemon = await daemonReachable();
if (!daemon.ok) {
	console.log(`SKIPPED (Open Design daemon at ${daemonUrl}): ${daemon.detail}`);
	if (requireDaemon) {
		console.error("OMP_E2E_REQUIRE_DAEMON=1 is set, so a missing daemon is a failure.");
		process.exit(2);
	}
	process.exit(0);
}
console.log(`Open Design daemon ${daemon.detail} at ${daemonUrl}`);
console.log(
	mediaStubs
		? "Media pass: placeholder generation enabled"
		: "Media pass: generation skipped (set OMP_E2E_MEDIA_STUBS=1)",
);

const files = ["test/e2e/open-design.test.ts"];
if (fs.existsSync(chromium)) {
	files.push("test/e2e/dashboard.test.ts");
	console.log(`Browser pass: ${chromium}; screenshots in ${shots}`);
} else {
	console.log(`Browser pass SKIPPED: no Chromium at ${chromium} (set OMP_E2E_CHROME)`);
}

const child = Bun.spawn([process.execPath, "test", ...files], {
	cwd: packageRoot,
	env: {
		...process.env,
		OMP_E2E_OD_URL: daemonUrl,
		OMP_E2E_SHOTS: shots,
	},
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(await child.exited);
