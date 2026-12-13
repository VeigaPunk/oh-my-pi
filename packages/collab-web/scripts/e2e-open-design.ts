#!/usr/bin/env bun
/**
 * One-command entry for the collab leg of the Open Design e2e round.
 *
 *   bun packages/collab-web/scripts/e2e-open-design.ts
 *
 * Exports the canned session (all 13 Open Design details kinds) through the real
 * exporter and this checkout's viewer bundle, makes it fully offline, and checks
 * it in headless Chromium: `test/e2e/export.test.ts`.
 *
 * Environment:
 *   OMP_E2E_CHROME  Chromium binary (default /usr/bin/chromium)
 *   OMP_E2E_SHOTS   screenshot directory (default <tmp>/omp-open-design-e2e)
 *
 * Exits 0 with a SKIPPED line when no Chromium is installed, so a checkout
 * without a browser stays green. Once Chromium is present the leg is opted in:
 * the two SRI-pinned export libraries must be fetchable once for inlining, and
 * a failed offline export build (no network, integrity mismatch) fails the leg.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const packageRoot = path.join(import.meta.dir, "..");
const chromium = (process.env.OMP_E2E_CHROME ?? "/usr/bin/chromium").trim();
const shots = (process.env.OMP_E2E_SHOTS ?? path.join(os.tmpdir(), "omp-open-design-e2e")).trim();

if (!fs.existsSync(chromium)) {
	console.log(`SKIPPED (no Chromium at ${chromium}): set OMP_E2E_CHROME`);
	process.exit(0);
}
console.log(`Browser pass: ${chromium}; screenshots in ${shots}`);
console.log("The export build fetches the two SRI-pinned libraries once; a failed fetch fails this leg.");

const child = Bun.spawn([process.execPath, "test", "test/e2e/export.test.ts"], {
	cwd: packageRoot,
	env: { ...process.env, OMP_E2E: "1", OMP_E2E_CHROME: chromium, OMP_E2E_SHOTS: shots },
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(await child.exited);
