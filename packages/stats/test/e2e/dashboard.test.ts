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
	/** The imported project works in this folder in place, so it must outlive the import case. */
	let importFolder: TempDir;
	/** Name of a project this run created, so assertions never depend on other data. */
	const projectName = `e2e dashboard ${crypto.randomUUID().slice(0, 8)}`;
	/** The same project's id, resolved from the Media tab's own selector. */
	let projectId = "";
	/** Page URL of the imported project, whose `index.html` gives it a scoped preview. */
	let importedUrl = "";
	/** Routines this run created on the daemon; removed again in `afterAll`. */
	const routineIds: string[] = [];

	async function shot(name: string, scrollTo?: string): Promise<void> {
		await fs.mkdir(shotsDir, { recursive: true });
		if (scrollTo !== undefined) {
			await page.evaluate(
				`document.querySelector(${JSON.stringify(scrollTo)})?.scrollIntoView({ block: "center" })`,
			);
		}
		// Let any render the last interaction scheduled commit, so its entrance animations exist before the check.
		await page.evaluate(`(() => {
	const { promise, resolve } = Promise.withResolvers();
	requestAnimationFrame(() => requestAnimationFrame(resolve));
	return promise;
})()`);
		// Cards fade and rise in; a shot taken mid-entrance records washed-out content, not the page.
		await page.waitFor<boolean>(
			`document.getAnimations().every(animation => animation.playState !== "running" || animation.effect?.getComputedTiming().iterations === Infinity)`,
			`entrance animations to settle before ${name}`,
		);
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
		importFolder = TempDir.createSync("pi-stats-e2e-import-");
		browser = await launchBrowser({ executablePath: chromiumPath, profileDir: profile.path() });
		page = await browser.page(`${dashUrl()}/#/open-design?range=24h`);
		await page.waitFor<boolean>(`document.querySelector(".od-page") !== null`, "the Open Design page", 30_000);
	});

	afterAll(async () => {
		for (const id of routineIds) {
			await fetch(`${daemonUrl}/api/routines/${id}`, {
				method: "DELETE",
				signal: AbortSignal.timeout(10_000),
			}).catch(() => {});
		}
		await page?.close();
		await browser?.close();
		server?.stop();
		profile?.removeSync();
		importFolder?.removeSync();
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
		await Bun.write(
			path.join(importFolder.path(), "index.html"),
			'<!doctype html><html><body><h1>imported preview</h1><script>document.body.dataset.ran="1"</script></body></html>',
		);
		await openTab(TABS[12]);
		await page.waitFor<boolean>(
			`document.querySelector("form.od-form input.input") !== null`,
			"the folder import form",
		);
		expect(await page.evaluate<boolean>(setInputValueAt("form.od-form input.input", 0, importFolder.path()))).toBe(
			true,
		);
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
		importedUrl = await page.evaluate<string>("location.href");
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
			await shot("media-placeholder-done", ".od-media-watch");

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
			await shot("media-watch-terminal", ".od-media-watch");
		},
		180_000,
	);

	it.skipIf(mediaSkip !== null)(
		"keeps a finished watch on screen across hide and show without polling it again",
		async () => {
			const isWait = (request: { url: string }) =>
				request.url.includes("/media/tasks/") && request.url.endsWith("/wait");
			const taskId = await page.evaluate<string>(`document.querySelector(".od-media-watch .mono").textContent`);
			const before = page.requests().filter(isWait).length;

			// Visited dashboard pages stay mounted but hidden: leaving Open Design for another page hides the
			// Media view (its watch sees `active: false`), and coming back shows the same instance again.
			const goTo = (label: string) => `(() => {
	const row = [...document.querySelectorAll(".sidebar .nav-row")].find(node => node.querySelector(".nav-row-label")?.textContent === ${JSON.stringify(label)});
	if (!row) return false;
	row.click();
	return true;
})()`;
			expect(await page.evaluate<boolean>(goTo("Overview"))).toBe(true);
			await page.waitFor<boolean>(
				`document.querySelector(".od-page")?.closest("[hidden]") !== null`,
				"the Open Design page to be hidden",
			);
			expect(await page.evaluate<boolean>(goTo("Open Design"))).toBe(true);
			await page.waitFor<boolean>(
				`document.querySelector(".od-page")?.closest("[hidden]") === null`,
				"the Open Design page to be shown again",
			);
			const panel = await page.waitFor<string>(
				`(() => {
	const panel = document.querySelector(".od-media-watch");
	return panel && panel.querySelector(".mono")?.textContent === ${JSON.stringify(taskId)} ? panel.innerText : null;
})()`,
				"the same finished watch after showing the tab again",
			);
			expect(panel).toContain("done");
			expect(panel).toContain("Synthetic media");
			expect(panel).toContain("Not polling.");
			expect(panel).not.toContain("Watching for progress");
			// Proving the absence of a poll needs a real window: a restarted loop would send its first long poll
			// from the effect that just committed, so two frames plus a short margin of the page's own clock is enough.
			await page.evaluate(`(() => {
	const { promise, resolve } = Promise.withResolvers();
	requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 500)));
	return promise;
})()`);
			expect(page.requests().filter(isWait).length).toBe(before);
			await shot("media-watch-after-show", ".od-media-watch");
		},
		120_000,
	);

	it("shows a prompt template's body, copies it and seeds a project from it", async () => {
		await openTab(TABS[6]);
		expect(await page.evaluate<boolean>(clickByText(".segmented button", "Prompt templates"))).toBe(true);
		await page.waitFor<boolean>(
			`document.querySelector(".od-tile .od-tile-title") !== null`,
			"the prompt tiles",
			30_000,
		);
		const title = await page.evaluate<string>(`document.querySelector(".od-tile .od-tile-title").textContent`);
		expect(await page.evaluate<boolean>(click(".od-tile"))).toBe(true);

		// The list route strips the body; the drawer fetches the detail and shows it verbatim.
		const prompt = await page.waitFor<string>(
			`document.querySelector("pre.code-block")?.textContent || null`,
			"the prompt body in the drawer",
			30_000,
		);
		const params = await page.evaluate<{ id: string; surface: string }>(`(() => {
	const od = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1)).get("od") ?? "";
	const id = od.slice(od.indexOf("prompt:") + "prompt:".length);
	const surface = [...document.querySelectorAll(".kv-item")].find(item => item.querySelector(".kv-key")?.textContent === "Surface")?.querySelector(".kv-value")?.textContent ?? "";
	return { id, surface };
})()`);
		const detail = (await fetch(
			`${daemonUrl}/api/prompt-templates/${params.surface}/${encodeURIComponent(params.id)}`,
			{ signal: AbortSignal.timeout(15_000) },
		).then(response => response.json())) as { promptTemplate?: { prompt?: string } };
		expect(prompt).toBe(detail.promptTemplate?.prompt ?? "");

		// The clipboard needs a focused document and the clipboard permission; headless Chromium has neither by default.
		await browser.send("Browser.grantPermissions", {
			origin: dashUrl(),
			permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
		});
		await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		expect(await page.evaluate<boolean>(clickByText("button", "Copy prompt"))).toBe(true);
		await page.waitFor<boolean>(
			`[...document.querySelectorAll("button")].some(node => node.textContent.trim() === "Copied")`,
			"the Copied confirmation",
		);
		expect(await page.evaluate<string>("navigator.clipboard.readText()")).toBe(prompt);
		await shot("templates-prompt-drawer");

		expect(await page.evaluate<boolean>(clickByText("button", "Create project"))).toBe(true);
		// Seeding opens the new project; its daemon metadata carries the template body for the first run.
		const seededId = await page.waitFor<string>(
			`(() => {
	const od = new URLSearchParams(location.hash.slice(location.hash.indexOf("?") + 1)).get("od") ?? "";
	return od.startsWith("projects/") ? od.slice("projects/".length) : null;
})()`,
			"the seeded project's page",
			30_000,
		);
		await page.waitFor<boolean>(
			`document.body.innerText.includes(${JSON.stringify(title)})`,
			"the seeded project's name",
			30_000,
		);
		const seeded = (await fetch(`${daemonUrl}/api/projects/${encodeURIComponent(seededId)}`, {
			signal: AbortSignal.timeout(15_000),
		}).then(response => response.json())) as {
			project?: {
				metadata?: { kind?: string; promptTemplate?: { id?: string; surface?: string; prompt?: string } };
			};
		};
		expect(seeded.project?.metadata?.kind).toBe(params.surface);
		expect(seeded.project?.metadata?.promptTemplate).toMatchObject({
			id: params.id,
			surface: params.surface,
			prompt,
		});
	}, 120_000);

	it("starts one routine from its own row without touching the others", async () => {
		// Routines are created over the daemon API: the dashboard only lists and runs them. Both reuse this
		// run's project and the stub `aider`, so a manual run costs nothing.
		const suffix = crypto.randomUUID().slice(0, 8);
		const names = [`e2e routine a ${suffix}`, `e2e routine b ${suffix}`];
		for (const name of names) {
			const created = await fetch(`${daemonUrl}/api/routines`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name,
					prompt: "say hello",
					schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
					target: { mode: "reuse", projectId },
					agentId: "aider",
					enabled: false,
				}),
				signal: AbortSignal.timeout(15_000),
			});
			expect(created.status).toBe(201);
			const body = (await created.json()) as { routine?: { id?: string } };
			routineIds.push(String(body.routine?.id));
		}

		await openTab(TABS[11]);
		const rowState = (name: string) => `(() => {
	const row = [...document.querySelectorAll("tr")].find(node => node.innerText.includes(${JSON.stringify(name)}));
	const button = row?.querySelector("button");
	return row && button ? { label: button.textContent.trim(), disabled: button.disabled, status: row.querySelector(".od-action-status")?.textContent ?? null } : null;
})()`;
		await page.waitFor(rowState(names[1]), "both routine rows", 30_000);
		page.clearRequests();
		expect(
			await page.evaluate<boolean>(`(() => {
	const row = [...document.querySelectorAll("tr")].find(node => node.innerText.includes(${JSON.stringify(names[0])}));
	const button = row?.querySelector("button");
	if (!button) return false;
	button.click();
	return true;
})()`),
		).toBe(true);

		await page.waitFor<boolean>(
			`${rowState(names[0])}?.status === "Routine run started."`,
			"the started routine's own notice",
			30_000,
		);
		// The other row kept its own action: same label, still enabled, no borrowed notice.
		expect(await page.evaluate(rowState(names[1]))).toEqual({ label: "Run now", disabled: false, status: null });
		const runs = page
			.requests()
			.filter(request => request.method === "POST" && /\/routines\/[^/]+\/run$/.test(request.url));
		expect(runs.map(request => decodeURIComponent(request.url.split("/routines/")[1] ?? ""))).toEqual([
			`${routineIds[0]}/run`,
		]);
		const history = (await fetch(`${daemonUrl}/api/routines/${routineIds[0]}/runs`, {
			signal: AbortSignal.timeout(15_000),
		}).then(response => response.json())) as { runs?: Array<{ trigger?: string }> };
		expect(history.runs?.map(run => run.trigger)).toEqual(["manual"]);
		await shot("routines-run-started");
	}, 120_000);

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

	it("re-mints a held preview scope as soon as a write proves the dashboard restarted", async () => {
		const frameSrc = `document.querySelector("iframe[src*='/api/open-design/preview/']")?.getAttribute("src") ?? null`;
		await page.evaluate(`location.href = ${JSON.stringify(importedUrl)}`);
		const before = await page.waitFor<string>(frameSrc, "the imported project's scoped preview", 30_000);
		expect((await fetch(`${dashUrl()}${before}`)).status).toBe(200);

		server.stop();
		server = await startServer(DASHBOARD_PORT, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
		// Scopes live in the stats-server process: the held one died with it.
		expect((await fetch(`${dashUrl()}${before}`)).status).not.toBe(200);

		// Any write from the page meets the stale token first; that refusal is what re-mints the preview at once,
		// well before the scope's own expiry check would notice.
		page.clearRequests();
		expect(await page.evaluate<boolean>(clickByText("button", "Duplicate"))).toBe(true);
		await page.waitFor<boolean>(
			`document.body.innerText.includes("Duplicated as")`,
			"the duplicate to succeed after the token refresh",
			30_000,
		);
		const after = await page.waitFor<string>(
			`(() => { const src = ${frameSrc}; return src && src !== ${JSON.stringify(before)} ? src : null; })()`,
			"a fresh preview scope",
			30_000,
		);
		expect((await fetch(`${dashUrl()}${after}`)).status).toBe(200);
		const duplicates = page
			.requests()
			.filter(request => request.method === "POST" && request.url.endsWith("/duplicate"))
			.map(request => request.status);
		expect(duplicates).toEqual([403, 200]);
		await page.waitFor<boolean>(
			`(() => { const frame = document.querySelector("iframe[src*='/api/open-design/preview/']"); return frame?.contentDocument === null; })()`,
			"the re-minted preview to stay in its opaque sandbox",
		);
		await shot("project-preview-reminted", "iframe");
	}, 120_000);

	it("streams an export through the save picker into the chosen file", async () => {
		// Headless Chromium cannot show the native save dialog, so the picker is answered with a real
		// origin-private file handle: the export still streams through a genuine FileSystemWritableFileStream,
		// only the dialog itself is skipped.
		await page.evaluate(`(() => {
	window.__e2eSaves = [];
	window.showSaveFilePicker = async ({ suggestedName }) => {
		window.__e2eSaves.push(suggestedName);
		const root = await navigator.storage.getDirectory();
		return root.getFileHandle("e2e-export-" + suggestedName, { create: true });
	};
	return true;
})()`);
		page.clearRequests();
		expect(await page.evaluate<boolean>(clickByText("button", "HTML"))).toBe(true);
		const notice = await page.waitFor<string>(
			`[...document.querySelectorAll(".od-action-status")].map(node => node.textContent).find(text => text.startsWith("Downloaded ")) ?? null`,
			"the export to finish",
			60_000,
		);
		const saves = await page.evaluate<string[]>("window.__e2eSaves");
		expect(saves).toEqual(["index.html"]);
		const saved = await page.evaluate<string>(`(async () => {
	const root = await navigator.storage.getDirectory();
	const handle = await root.getFileHandle("e2e-export-index.html");
	return (await handle.getFile()).text();
})()`);
		expect(saved).toContain("imported preview");
		const exports = page.requests().filter(request => request.method === "POST" && request.url.endsWith("/export"));
		expect(exports.map(request => request.status)).toEqual([200]);
		// No blob fallback: a streamed save never creates an object URL download.
		expect(page.requests().some(request => request.url.startsWith("blob:"))).toBe(false);
		expect(notice).toMatch(/^Downloaded \S+/);
		await shot("project-export-streamed", "#od-export-help");
	}, 120_000);
});
