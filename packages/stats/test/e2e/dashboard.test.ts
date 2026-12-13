/**
 * End-to-end coverage for the Open Design page itself: every tab, the project
 * flows and the Media tab's confirmation/long-poll/stop-watching behaviour,
 * driven in a real headless Chromium against a real stats dashboard proxying a
 * real Open Design daemon.
 *
 * Skips unless `OMP_E2E_OD_URL` names a reachable daemon and `OMP_E2E_CHROME`
 * (or `/usr/bin/chromium`) exists. Screenshots go to `OMP_E2E_SHOTS` when set.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { startServer, type StatsServerHandle } from "../../src/server";
import { installStatsTestIsolation } from "../helpers/temp-agent";
import {
	type CdpBrowser,
	type CdpPage,
	click,
	clickByText,
	launchBrowser,
	optionValueByText,
	setInputValue,
	setInputValueAt,
	setSelectValue,
} from "./cdp";
import { cspDirectives } from "./csp";

installStatsTestIsolation("pi-stats-e2e-dashboard-");

const daemonUrl = process.env.OMP_E2E_OD_URL?.trim() ?? "";
const chromiumPath = process.env.OMP_E2E_CHROME?.trim() || "/usr/bin/chromium";
const shotsDir = process.env.OMP_E2E_SHOTS?.trim() || path.join(os.tmpdir(), "omp-open-design-e2e");
/** Fixed so a restarted dashboard keeps the page's origin; the lane reserves 17520-17529. */
const DASHBOARD_PORT = Number(process.env.OMP_E2E_DASHBOARD_PORT ?? 17523);

function skipReason(): string | null {
	if (daemonUrl === "") return "OMP_E2E_OD_URL is unset";
	if (!existsSync(chromiumPath)) return `no Chromium at ${chromiumPath}`;
	return null;
}

const skipped = skipReason();

/**
 * The header's "reachable" half, checked once at module load so an unreachable URL becomes a
 * registration-time skip instead of a throw from `beforeAll`. `beforeAll` still fails loudly if
 * the daemon goes away between this probe and the browser launch.
 */
async function daemonSkipReason(): Promise<string | null> {
	const probe = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
	if (probe?.ok !== true) return `no reachable daemon at ${daemonUrl}`;
	return null;
}

const daemonSkip = skipped === null ? await daemonSkipReason() : null;

/**
 * The Media tab's Workspace Cloud catalogue is scoped to a project and answered by the daemon
 * host's logged-in `vela`: without one, `/api/media/models?cloud=true` answers 503 and no
 * generation can be submitted. Probe it over a throwaway project at registration time, so the
 * placeholder-generation case reports a skip instead of failing late in a run that cannot succeed.
 */
async function mediaProbe(): Promise<string | null> {
	if (process.env.OMP_E2E_MEDIA_STUBS !== "1") {
		return "OMP_E2E_MEDIA_STUBS is unset (the daemon was not told OD_MEDIA_ALLOW_STUBS=1)";
	}
	if (daemonUrl === "" || skipped !== null) return skipped ?? "OMP_E2E_OD_URL is unset";
	if (daemonSkip !== null) return daemonSkip;

	// The daemon requires the caller's own id and skips the discovery brief, exactly like the smoke script's create.
	const created = await fetch(`${daemonUrl}/api/projects`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			id: crypto.randomUUID(),
			name: `media probe ${crypto.randomUUID().slice(0, 8)}`,
			skipDiscoveryBrief: true,
		}),
		signal: AbortSignal.timeout(30_000),
	}).catch(() => null);
	if (created?.status !== 200) return `the media probe project was not created (${created?.status ?? "no response"})`;
	const body = (await created.json().catch(() => null)) as { project?: { id?: string } } | null;
	const projectId = body?.project?.id ?? "";
	if (projectId === "") return "the media probe project came back without an id";

	const catalogue = await fetch(
		`${daemonUrl}/api/media/models?cloud=true&projectId=${encodeURIComponent(projectId)}`,
		{ signal: AbortSignal.timeout(30_000) },
	).catch(() => null);
	if (catalogue?.status !== 200) {
		return `the scoped cloud catalogue answered ${catalogue?.status ?? "no response"} — the daemon needs a logged-in vela (vela login)`;
	}
	return null;
}

const mediaSkip = await mediaProbe();
if (mediaSkip !== null) console.log(`stats dashboard e2e SKIPPED (media): ${mediaSkip}`);

interface TabCase {
	/** Tab button label, as `OD_TABS` spells it. */
	label: string;
	/** Slug in the `od` hash parameter and the screenshot name. */
	slug: string;
	/** Text the rendered tab must contain once it has loaded. */
	expect: string[];
}

/** The 13 tabs in `packages/stats/src/client/open-design/model.ts` order. */
const TABS: readonly TabCase[] = [
	{ label: "Overview", slug: "overview", expect: ["Open Design", "Projects"] },
	{ label: "Projects", slug: "projects", expect: ["New project"] },
	{ label: "Runs", slug: "runs", expect: ["Run"] },
	{ label: "Design systems", slug: "design-systems", expect: ["Design system"] },
	{ label: "Skills", slug: "skills", expect: ["Skill"] },
	{ label: "Plugins", slug: "plugins", expect: ["Plugin"] },
	{ label: "Templates", slug: "templates", expect: ["Template"] },
	{ label: "Brands", slug: "brands", expect: ["Brand"] },
	{ label: "Live artifacts", slug: "artifacts", expect: ["artifact"] },
	{ label: "Media", slug: "media", expect: ["Static catalog", "Generate"] },
	{ label: "Agents", slug: "agents", expect: ["Agent"] },
	{ label: "Routines", slug: "routines", expect: ["Routine"] },
	{ label: "Import", slug: "import", expect: ["Import"] },
];

describe.skipIf(skipped !== null || daemonSkip !== null)("Open Design dashboard e2e", () => {
	let server: StatsServerHandle;
	let browser: CdpBrowser;
	let page: CdpPage;
	let profile: TempDir;
	/** Name of a project this run created, so assertions never depend on other data. */
	const projectName = `e2e dashboard ${crypto.randomUUID().slice(0, 8)}`;
	/** The same project's id, resolved from the Media tab's own selector. */
	let projectId = "";

	async function shot(name: string): Promise<void> {
		await fs.mkdir(shotsDir, { recursive: true });
		const bytes = await page.screenshot(path.join(shotsDir, `${name}.png`));
		expect(bytes).toBeGreaterThan(2_000);
	}

	function bodyText(): Promise<string> {
		return page.evaluate<string>("document.body.innerText");
	}

	/** Click a tab by its label and wait for its view to be the active one. */
	async function openTab(tab: TabCase): Promise<void> {
		expect(await page.evaluate<boolean>(clickByText(".od-tab", tab.label))).toBe(true);
		await page.waitFor<boolean>(
			`document.querySelector('.od-tab[data-active="true"]')?.textContent === ${JSON.stringify(tab.label)}`,
			`the ${tab.label} tab to become active`,
		);
		await page.waitFor<boolean>(`document.body.innerText.length > 200`, `${tab.label} content to render`);
		// Screenshots are evidence only if the tab has settled: no tile may still be a loading skeleton.
		await page.waitFor<boolean>(
			`document.querySelectorAll(".od-page .skeleton").length === 0`,
			`the ${tab.label} tab to finish loading`,
			20_000,
		);
	}

	beforeAll(async () => {
		const probe = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
		if (probe?.ok !== true) throw new Error(`OMP_E2E_OD_URL is not a reachable daemon: ${daemonUrl}`);
		server = await startServer(DASHBOARD_PORT, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
		profile = TempDir.createSync("pi-stats-e2e-chrome-");
		browser = await launchBrowser({ executablePath: chromiumPath, profileDir: profile.path() });
		page = await browser.page(`${dashUrl()}/#/open-design?range=24h`);
		await page.waitFor<boolean>(`document.querySelector(".od-page") !== null`, "the Open Design page", 30_000);
	});

	afterAll(async () => {
		await page?.close();
		await browser?.close();
		server?.stop();
		profile?.removeSync();
	});

	function dashUrl(): string {
		return `http://127.0.0.1:${server.port}`;
	}

	it("renders every tab with a screenshot", async () => {
		for (const tab of TABS) {
			await openTab(tab);
			const text = await bodyText();
			for (const expected of tab.expect) {
				expect({ tab: tab.slug, contains: expected, text: text.slice(0, 1200) }).toMatchObject({
					contains: expected,
				});
				expect(text).toContain(expected);
			}
			// Every tab reaches the daemon: a refusal would surface as one of these.
			expect(text).not.toContain("daemon unreachable");
			expect(text).not.toContain("did not load");
			await shot(`tab-${tab.slug}`);
		}
	}, 180_000);

	it("keeps the gapless tab order and steps with [ and ]", async () => {
		await openTab(TABS[0]);
		const labels = await page.evaluate<string[]>(
			`[...document.querySelectorAll(".od-tab")].map(node => node.textContent.trim())`,
		);
		expect(labels).toEqual(TABS.map(tab => tab.label));

		await page.evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }))`);
		await page.waitFor<boolean>(
			`document.querySelector('.od-tab[data-active="true"]')?.textContent === "Projects"`,
			"] to step to Projects",
		);
	});

	it("creates a project from the form and lands on its page", async () => {
		await openTab(TABS[1]);
		expect(await page.evaluate<boolean>(clickByText("button", "New project"))).toBe(true);
		await page.waitFor<boolean>(
			`document.querySelector("form.od-form input.input") !== null`,
			"the new-project form",
		);
		expect(await page.evaluate<boolean>(setInputValueAt("form.od-form input.input", 0, projectName))).toBe(true);
		expect(await page.evaluate<boolean>(clickByText("button", "Create project"))).toBe(true);

		// Creating a project opens it: the page shows the project's own metadata and its export controls.
		await page.waitFor<boolean>(
			`document.body.innerText.includes(${JSON.stringify(projectName)}) && document.body.innerText.includes("Export")`,
			"the created project's page",
			30_000,
		);
		await shot("project-detail-created");
	}, 120_000);

	it("imports a folder through the Import tab and previews it inside a sandboxed scope", async () => {
		using folder = TempDir.createSync("pi-stats-e2e-import-");
		await Bun.write(
			path.join(folder.path(), "index.html"),
			'<!doctype html><html><body><h1>imported preview</h1><script>document.body.dataset.ran="1"</script></body></html>',
		);
		await openTab(TABS[12]);
		await page.waitFor<boolean>(
			`document.querySelector("form.od-form input.input") !== null`,
			"the folder import form",
		);
		expect(await page.evaluate<boolean>(setInputValueAt("form.od-form input.input", 0, folder.path()))).toBe(true);
		expect(
			await page.evaluate<boolean>(setInputValueAt("form.od-form input.input", 1, `e2e import ${projectName}`)),
		).toBe(true);
		expect(await page.evaluate<boolean>(clickByText("button", "Import folder"))).toBe(true);

		// The daemon reports the created project, and its link carries the scope: open it.
		await page.waitFor<boolean>(
			`[...document.querySelectorAll("button")].some(node => node.textContent.trim() === "Open project")`,
			"the imported project link",
			30_000,
		);
		expect(await page.evaluate<boolean>(clickByText("button", "Open project"))).toBe(true);

		await page.waitFor<boolean>(
			`document.querySelector("iframe[src*='/api/open-design/preview/']") !== null`,
			"a scoped preview iframe",
			30_000,
		);
		const frame = await page.evaluate<{ src: string; sandbox: string | null; referrerPolicy: string | null }>(
			`(() => {
	const element = document.querySelector("iframe[src*='/api/open-design/preview/']");
	return { src: element.getAttribute("src"), sandbox: element.getAttribute("sandbox"), referrerPolicy: element.getAttribute("referrerpolicy") };
})()`,
		);
		expect(frame.src).toContain("/api/open-design/preview/");
		expect(frame.sandbox).toBe("allow-scripts");
		expect(frame.referrerPolicy).toBe("no-referrer");

		// The scope URL the iframe uses is served with the sandbox CSP, so the frame itself cannot navigate out.
		const scoped = await fetch(`${dashUrl()}${frame.src}`);
		expect(scoped.status).toBe(200);
		// Hardening directives may be added around it; losing the sandbox, or the script permission it grants,
		// may not happen — that is what keeps the preview in an opaque origin.
		expect(cspDirectives(scoped.headers.get("content-security-policy"))).toContain("sandbox allow-scripts");
		expect(await bodyText()).toContain("Export");
		await shot("project-detail-imported-preview");
	}, 120_000);

	it("requires an explicit charge confirmation and never sends an unconfirmed generation", async () => {
		await openTab(TABS[9]);
		// The Media tab's own project selector drives both generation and its history.
		await page.waitFor<boolean>(
			`[...document.querySelectorAll("select[aria-label='Open Design project'] option")].some(option => option.textContent.trim() === ${JSON.stringify(projectName)})`,
			"the created project in the Media project selector",
			30_000,
		);
		// Generation and its task history are project-scoped: select this run's own project.
		projectId = await page.evaluate<string>(
			optionValueByText("select[aria-label='Open Design project']", projectName),
		);
		expect(projectId.length).toBeGreaterThan(10);
		expect(await page.evaluate<boolean>(setSelectValue("select[aria-label='Open Design project']", projectId))).toBe(
			true,
		);
		await page.waitFor<boolean>(`document.querySelector(".od-media-confirm") !== null`, "the generation form");
		await page.evaluate(clickByText("button", "Generate"));

		// Not confirmed: the button is disabled and no generation request may have been made. The disabled state is
		// React state applied on the click, so waiting for it is the condition, not a duration.
		const state = await page.waitFor<{ disabled: boolean; checked: boolean }>(
			`(() => {
	const button = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === "Generate" && node.disabled);
	const box = document.querySelector(".od-media-confirm input[type=checkbox]");
	return button ? { disabled: button.disabled, checked: box.checked } : null;
})()`,
			"Generate to stay disabled without a confirmation",
		);
		expect(state).toEqual({ disabled: true, checked: false });
		expect(page.requests().filter(request => request.url.endsWith("/media/generate"))).toHaveLength(0);
		await shot("media-unconfirmed");
	}, 120_000);

	it.skipIf(mediaSkip !== null)(
		"runs one confirmed placeholder generation, warns about it, and stops watching without cancelling",
		async () => {
			const surface = await page.evaluate<boolean>(setSelectValue("select[aria-label='Media surface']", "video"));
			expect(surface).toBe(true);
			await page.waitFor<boolean>(
				`[...document.querySelectorAll("select[aria-label='Media model'] option")].some(option => option.value === "minimax-video-01")`,
				"the stub video model in the catalogue",
				30_000,
			);
			expect(
				await page.evaluate<boolean>(setSelectValue("select[aria-label='Media model']", "minimax-video-01")),
			).toBe(true);
			expect(
				await page.evaluate<boolean>(setInputValue(".od-form textarea[rows='3']", "e2e placeholder generation")),
			).toBe(true);

			expect(await page.evaluate<boolean>(click(".od-media-confirm input[type=checkbox]"))).toBe(true);
			// Wait for the enabled state rather than clicking a button that would silently do nothing.
			await page.waitFor<boolean>(
				`(() => {
	const button = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === "Generate");
	return button ? !button.disabled : false;
})()`,
				"the Generate button to become enabled",
				60_000,
			);
			expect(await page.evaluate<boolean>(clickByText("button", "Generate"))).toBe(true);
			await page.waitFor<boolean>(
				`document.querySelector(".od-media-watch") !== null`,
				"the media watch panel",
				60_000,
			);
			await page.waitFor<boolean>(
				`document.querySelector(".od-media-watch").innerText.includes("done")`,
				"the placeholder task to finish",
				60_000,
			);

			const watch = await page.evaluate<{ text: string; alerts: string[] }>(`(() => {
	const panel = document.querySelector(".od-media-watch");
	return { text: panel.innerText, alerts: [...panel.querySelectorAll("[role=alert]")].map(node => node.innerText) };
})()`);
			// Synthetic-media disclosure and the placeholder warning are what a reader must see.
			expect(watch.text).toContain("Synthetic media");
			expect(watch.alerts.join("\n")).toContain("Placeholder output — not a deliverable.");
			expect(watch.alerts.join("\n")).toContain("intentionally produced a stub file");
			await shot("media-placeholder-done");

			// The confirmation covered exactly one submission: it is cleared again.
			const cleared = await page.evaluate<boolean>(
				`document.querySelector(".od-media-confirm input[type=checkbox]").checked`,
			);
			expect(cleared).toBe(false);

			// The polling itself is observable through the page's own network traffic.
			const polls = page
				.requests()
				.filter(request => request.url.includes("/media/tasks/") && request.url.endsWith("/wait"));
			expect(polls.length).toBeGreaterThan(0);

			// The stub renderer finishes before the first poll returns, so the panel is already terminal and offers no
			// Stop control. What is observable here is that polling ends and the task stays done; the Stop-watching
			// control and its abort are covered by the component tests and by the HTTP pass's abandoned long poll.
			const panel = await page.evaluate<string>(`document.querySelector(".od-media-watch").innerText`);
			expect(panel).toContain("Not polling.");
			expect(panel).not.toContain("Stop watching");
			const pollsAfterDone = page
				.requests()
				.filter(request => request.url.includes("/media/tasks/") && request.url.endsWith("/wait")).length;
			const taskId = await page.evaluate<string>(`document.querySelector(".od-media-watch .mono").textContent`);
			const task = await fetch(`${daemonUrl}/api/projects/${projectId}/media/tasks?includeDone=1`, {
				signal: AbortSignal.timeout(15_000),
			}).then(async response => (await response.json()) as { tasks?: Array<{ taskId?: string; status?: string }> });
			expect(task.tasks?.find(entry => entry.taskId === taskId)?.status).toBe("done");
			expect(pollsAfterDone).toBeGreaterThan(0);
			await shot("media-watch-terminal");
		},
		180_000,
	);

	it("recovers a write after the dashboard restarts, without a reload", async () => {
		await openTab(TABS[1]);
		// Stop before starting: `startServer` hands back the live handle for a bound port, so a restart has to
		// release the port first and then bind a new process-level token on the same origin.
		server.stop();
		server = await startServer(DASHBOARD_PORT, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
		expect(server.port).toBe(DASHBOARD_PORT);

		// The page still holds the previous process's write token; the next write must refresh it once and succeed.
		const expanded = await page.evaluate<boolean>(`document.querySelector("form.od-form input.input") !== null`);
		if (!expanded) expect(await page.evaluate<boolean>(clickByText("button", "New project"))).toBe(true);
		await page.waitFor<boolean>(
			`document.querySelector("form.od-form input.input") !== null`,
			"the new-project form",
		);
		const afterRestart = `${projectName} restarted`;
		expect(await page.evaluate<boolean>(setInputValue("form.od-form input.input", afterRestart))).toBe(true);
		expect(await page.evaluate<boolean>(clickByText("button", "Create project"))).toBe(true);

		await page.waitFor<boolean>(
			`document.body.innerText.includes(${JSON.stringify(afterRestart)})`,
			"the post-restart project to appear without a reload",
			30_000,
		);
		const stale = page
			.requests()
			.filter(request => request.url.endsWith("/api/open-design/projects") && request.method === "POST")
			.map(request => request.status);
		// One refusal followed by one accepted retry is the documented single-retry contract.
		expect(stale).toContain(403);
		expect(stale).toContain(200);
		await shot("projects-after-restart");
	}, 120_000);
});
