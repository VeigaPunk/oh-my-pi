/**
 * End-to-end coverage for the browser-relay side panel's Open Design mode.
 *
 * The real unpacked extension is loaded into headless Chromium and pairs with the relay the omp native host serves
 * for it (`pairing.ts` documents the three steps that are not obvious). The relay's `/api/open-design` mount is
 * pointed at a real Open Design daemon, so the panel's Projects, Library and Create surfaces render live data, and
 * the mount's per-extension bearer is proven on a write the panel itself sends.
 *
 * Skips when `OMP_E2E_OD_URL` is unset, when there is no Chromium at `OMP_E2E_CHROME` (default
 * `/usr/bin/chromium`), or when `OMP_E2E_RELAY_EXTENSION` does not name an unpacked extension. It does NOT skip
 * when the extension loads but never publishes a relay endpoint: that is a broken pairing, not an absent
 * dependency, so the paired suite fails after `PAIR_DEADLINE_MS` (60 s) instead of hiding it. The
 * "relay pairing failure" suite below proves that failure path with a deliberately non-pairing extension.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { click } from "./cdp";
import { type PairedPanel, pairPanel } from "./pairing";

const daemonUrl = process.env.OMP_E2E_OD_URL?.trim() ?? "";
const daemonToken = process.env.OMP_E2E_OD_TOKEN?.trim();
const chromiumPath = process.env.OMP_E2E_CHROME?.trim() || "/usr/bin/chromium";
const shotsDir = process.env.OMP_E2E_SHOTS?.trim() || path.join(os.tmpdir(), "omp-open-design-e2e");
const extensionDir = process.env.OMP_E2E_RELAY_EXTENSION?.trim() ?? "";

const missing: string | null =
	daemonUrl === ""
		? "OMP_E2E_OD_URL is unset"
		: !(await Bun.file(chromiumPath).exists())
			? `no Chromium at ${chromiumPath}`
			: extensionDir === "" || !(await Bun.file(path.join(extensionDir, "manifest.json")).exists())
				? "OMP_E2E_RELAY_EXTENSION does not name an unpacked extension"
				: null;
if (missing !== null) console.log(`relay panel e2e SKIPPED: ${missing}`);

/** The Open Design switch is an icon button, so it is found by its accessible name. */
const OPEN_DESIGN_SWITCH = "button[aria-label='Open Design'], button[title='Open Design']";

interface MountRequest {
	method: string;
	url: string;
	authorization: string | null;
}

describe.skipIf(missing !== null)("relay side-panel Open Design e2e", () => {
	let paired: PairedPanel;
	let scratch: TempDir;
	const mountRequests: MountRequest[] = [];
	const mountResponses: Array<{ url: string; status: number }> = [];

	async function shot(name: string): Promise<void> {
		await fs.mkdir(shotsDir, { recursive: true });
		expect(await paired.page.screenshot(path.join(shotsDir, `${name}.png`))).toBeGreaterThan(2_000);
	}

	function panelText(): Promise<string> {
		return paired.page.evaluate<string>(`document.querySelector(".od-panel")?.innerText ?? ""`);
	}

	/** Click a section tab and wait for its marker; the tab row re-renders, so find and click in one tick. */
	async function openSection(label: string, marker: string): Promise<string> {
		const deadline = Date.now() + 60_000;
		while (Date.now() < deadline) {
			await paired.page.evaluate(`(() => {
	const node = [...document.querySelectorAll(".od-panel button")].find(candidate => (candidate.textContent ?? "").trim() === ${JSON.stringify(label)});
	if (node) node.click();
	return node !== undefined;
})()`);
			const text = await panelText();
			if (text.includes(marker)) return text;
			await Bun.sleep(250);
		}
		throw new Error(`the ${label} section never rendered ${JSON.stringify(marker)}`);
	}

	beforeAll(async () => {
		const probe = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
		if (probe?.ok !== true) throw new Error(`OMP_E2E_OD_URL is not a reachable daemon: ${daemonUrl}`);
		scratch = TempDir.createSync("omp-relay-e2e-");
		paired = await pairPanel({
			extensionDir,
			chromium: chromiumPath,
			scratch,
			daemonUrl,
			...(daemonToken ? { daemonToken } : {}),
		});
		paired.browser.on(event => {
			if (event.method === "Network.requestWillBeSent") {
				const request = event.params.request as
					| { url?: string; method?: string; headers?: Record<string, string> }
					| undefined;
				const url = String(request?.url ?? "");
				if (!url.includes("/api/open-design")) return;
				const headers = request?.headers ?? {};
				const authorization =
					Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1] ?? null;
				mountRequests.push({ method: String(request?.method ?? "GET"), url, authorization });
			}
			if (event.method === "Network.responseReceived") {
				const response = event.params.response as { url?: string; status?: number } | undefined;
				const url = String(response?.url ?? "");
				if (url.includes("/api/open-design")) mountResponses.push({ url, status: Number(response?.status ?? 0) });
			}
		});
		// One panel page for the whole pass: it is the surface a user gets from the side panel, and the
		// assertions below never need a second one.
		await paired.page.waitFor<boolean>(`document.querySelector(".pn-app") !== null`, "the side panel", 60_000);
		expect(await paired.page.evaluate<boolean>(click(OPEN_DESIGN_SWITCH))).toBe(true);
		await paired.page.waitFor<boolean>(
			`document.querySelector(".od-panel") !== null`,
			"the Open Design view",
			90_000,
		);
	}, 240_000);

	afterAll(async () => {
		await paired?.close();
		scratch?.removeSync();
	});

	it("pairs with the host's relay and reads the daemon it proxies", async () => {
		// The mount is live and gated: an unauthenticated read is refused by the relay itself.
		const unauthenticated = await fetch(`${paired.relayUrl}/api/open-design/status`, {
			signal: AbortSignal.timeout(5_000),
		});
		expect(unauthenticated.status).toBe(401);
		expect(unauthenticated.headers.get("x-omp-open-design-auth")).toBe("relay");

		// The panel got through: its header carries the daemon version once the status read succeeds.
		await paired.page.waitFor<boolean>(
			`/v\\d+\\.\\d+\\.\\d+/.test(document.querySelector(".od-panel")?.innerText ?? "")`,
			"the panel to read the daemon status",
			60_000,
		);
		const header = await panelText();
		expect(header).toMatch(/v\d+\.\d+\.\d+/);
		expect(header).not.toContain("Loading projects");
		await shot("relay-panel-open-design");
	}, 120_000);

	it("lists the daemon's projects and library through the mount", async () => {
		const projects = await openSection("Projects", "Projects");
		await paired.page.waitFor<boolean>(
			`!((document.querySelector(".od-panel")?.innerText ?? "").includes("Loading projects"))`,
			"the project list to finish loading",
			60_000,
		);
		const loaded = await panelText();
		expect(loaded).not.toContain("did not load");
		expect(loaded).not.toContain("Could not load");
		expect(projects.length).toBeGreaterThan(40);
		await shot("relay-panel-projects");

		const library = await openSection("Library", "Design systems");
		expect(library).toMatch(/design systems|skills|plugins/i);
		// The library tabs exist; opening one proves the catalog behind them loaded.
		await paired.page.evaluate(`(() => {
	const node = [...document.querySelectorAll(".od-panel button")].find(candidate => (candidate.textContent ?? "").trim() === "Design systems");
	if (node) node.click();
	return node !== undefined;
})()`);
		await paired.page.waitFor<boolean>(
			`!((document.querySelector(".od-panel")?.innerText ?? "").includes("Loading"))`,
			"the design-system catalog to load",
			60_000,
		);
		const systems = await panelText();
		expect(systems.length).toBeGreaterThan(60);
		await shot("relay-panel-library");
	}, 180_000);

	it("offers the clip and quick-run surfaces", async () => {
		const create = await openSection("Create", "Clip this page");
		// Clipping needs an attached tab, so the control explains itself instead of offering a silent no-op.
		expect(create).toContain("Clip this page");
		expect(create).toContain("Quick design run");
		const controls = await paired.page.evaluate<string[]>(
			`[...document.querySelectorAll(".od-panel button")].map(node => (node.getAttribute("aria-label") ?? node.textContent ?? "").trim()).filter(Boolean)`,
		);
		expect(controls).toContain("Clip this page");
		expect(controls).toContain("Start run");
		await shot("relay-panel-create");
	}, 180_000);

	it("writes through the mount behind the per-extension bearer, and refuses without it", async () => {
		// The bearer the panel itself uses: every request it makes to the mount carries it.
		const panelBearer = await (async () => {
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline) {
				const candidates = mountRequests
					.filter(entry => entry.url.includes("/api/open-design/"))
					.map(entry => entry.authorization)
					.filter((value): value is string => value !== null);
				if (candidates.length > 0) return candidates[0];
				await Bun.sleep(200);
			}
			return null;
		})();
		expect(panelBearer).toMatch(/^Bearer [A-Za-z0-9_-]{10,}$/);

		// The panel's own bearer writes through the mount: the relay forwards it to the daemon.
		const created = await fetch(`${paired.relayUrl}/api/open-design/projects`, {
			method: "POST",
			headers: { authorization: String(panelBearer), "content-type": "application/json" },
			body: JSON.stringify({ name: `relay panel e2e ${crypto.randomUUID().slice(0, 8)}` }),
			signal: AbortSignal.timeout(30_000),
		});
		expect(created.status).toBe(200);
		const body = (await created.json()) as { project?: { id?: string } };
		expect(String(body.project?.id).length).toBeGreaterThan(10);

		// The same route without a bearer is refused by the relay itself, with the relay's own marker.
		const refused = await fetch(`${paired.relayUrl}/api/open-design/projects`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "unauthorized" }),
			signal: AbortSignal.timeout(10_000),
		});
		expect(refused.status).toBe(401);
		expect(refused.headers.get("x-omp-open-design-auth")).toBe("relay");

		// A bearer the relay never minted is refused the same way: no anonymous or daemon-token fallback.
		const invented = await fetch(`${paired.relayUrl}/api/open-design/projects`, {
			headers: { authorization: "Bearer not-a-paired-bearer" },
			signal: AbortSignal.timeout(10_000),
		});
		expect(invented.status).toBe(401);
		await shot("relay-panel-run");
	}, 180_000);
});

describe.skipIf(missing !== null)("relay pairing failure", () => {
	it("fails loudly when the extension never publishes a relay endpoint, instead of skipping", async () => {
		// A valid unpacked extension that simply never dials the native host: pairing must time out and throw,
		// not turn into a skip that would hide a broken native-messaging chain.
		const dummy = TempDir.createSync("omp-relay-e2e-nopair-");
		const scratch = TempDir.createSync("omp-relay-e2e-nopair-");
		try {
			await Bun.write(
				dummy.join("manifest.json"),
				JSON.stringify({
					manifest_version: 3,
					name: "omp e2e non-pairing",
					version: "1.0.0",
					background: { service_worker: "worker.js" },
				}),
			);
			await Bun.write(dummy.join("worker.js"), "// deliberately never calls chrome.runtime.connectNative\n");
			await expect(
				pairPanel({
					extensionDir: dummy.path(),
					chromium: chromiumPath,
					scratch,
					daemonUrl,
					deadlineMs: 5_000,
				}),
			).rejects.toThrow(/never published a relay endpoint/);
		} finally {
			dummy.removeSync();
			scratch.removeSync();
		}
	}, 180_000);
});
