#!/usr/bin/env bun
/**
 * One-command entry for the browser-relay leg of the Open Design e2e round.
 *
 *   bun packages/browser-relay/scripts/e2e-open-design.ts
 *
 * Builds the unpacked extension, loads it into headless Chromium, waits for the relay the omp native host serves
 * for it, and drives the side panel's Open Design mode against a real Open Design daemon.
 *
 * Environment:
 *   OMP_E2E_OD_URL            Open Design daemon (default http://127.0.0.1:17521)
 *   OMP_E2E_OD_TOKEN          bearer the daemon expects, when it expects one
 *   OMP_E2E_CHROME            Chromium binary (default /usr/bin/chromium)
 *   OMP_E2E_SHOTS             screenshot directory (default <tmp>/omp-open-design-e2e)
 *   OMP_E2E_RELAY_EXTENSION   reuse an already built unpacked extension instead of building one
 *
 * Exits 0 with a SKIPPED line when the daemon or Chromium is absent, so a checkout without either stays green.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const packageRoot = path.join(import.meta.dir, "..");
const daemonUrl = (process.env.OMP_E2E_OD_URL ?? "http://127.0.0.1:17521").trim();
const chromium = (process.env.OMP_E2E_CHROME ?? "/usr/bin/chromium").trim();
const shots = (process.env.OMP_E2E_SHOTS ?? path.join(os.tmpdir(), "omp-open-design-e2e")).trim();

/** `/api/version` answers `{ version: { version } }`; anything parseable still counts as reachable. */
function versionOf(body: unknown): string {
	if (body && typeof body === "object" && "version" in body) {
		const version = body.version;
		if (version && typeof version === "object" && "version" in version && typeof version.version === "string") {
			return version.version;
		}
	}
	return "unknown version";
}

const daemon = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(5_000) })
	.then(async response =>
		response.ok
			? { ok: true, detail: versionOf(await response.json()) }
			: { ok: false, detail: `HTTP ${response.status}` },
	)
	.catch((error: unknown) => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }));
if (!daemon.ok) {
	console.log(`SKIPPED (Open Design daemon at ${daemonUrl}): ${daemon.detail}`);
	process.exit(0);
}
if (!(await Bun.file(chromium).exists())) {
	console.log(`SKIPPED (no Chromium at ${chromium}): set OMP_E2E_CHROME`);
	process.exit(0);
}
console.log(`Open Design daemon ${daemon.detail} at ${daemonUrl}`);
console.log(`Browser pass: ${chromium}; screenshots in ${shots}`);

let extensionDir = process.env.OMP_E2E_RELAY_EXTENSION?.trim() ?? "";
if (extensionDir === "") {
	extensionDir = path.join(os.tmpdir(), "omp-relay-e2e-extension");
	await fs.rm(extensionDir, { recursive: true, force: true });
	const built = await $`${process.execPath} scripts/build-extension.ts --out-dir ${extensionDir}`
		.cwd(packageRoot)
		.quiet()
		.nothrow();
	if (built.exitCode !== 0) {
		console.error(
			`Building the unpacked extension failed (exit ${built.exitCode}):\n${built.stderr.toString().trim()}`,
		);
		process.exit(1);
	}
	console.log(`Unpacked extension: ${extensionDir}`);
}

const child = Bun.spawn([process.execPath, "test", "test/e2e/open-design-panel.test.ts"], {
	cwd: packageRoot,
	env: {
		...process.env,
		OMP_E2E_OD_URL: daemonUrl,
		OMP_E2E_CHROME: chromium,
		OMP_E2E_SHOTS: shots,
		OMP_E2E_RELAY_EXTENSION: extensionDir,
	},
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(await child.exited);
