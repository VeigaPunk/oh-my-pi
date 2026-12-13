/**
 * End-to-end coverage for the collab export of Open Design cards: the canned
 * session (all 13 details kinds, `mediaTask` included) is exported through the
 * real exporter and this checkout's viewer bundle, made fully offline, then
 * opened as a `file://` page in a real headless Chromium with every http(s)
 * request refused.
 *
 * Skips unless `OMP_E2E_CHROME` (or `/usr/bin/chromium`) exists and the two
 * SRI-pinned export libraries can be fetched once for inlining.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { buildExportViewer } from "../../scripts/build-export-viewer";
import { inlineOfflineDependencies, replaceExportViewer } from "../../scripts/export-fixture";
import { fixtureEntries, fixtureHeader } from "../../scripts/fixture";
import { type CdpBrowser, type CdpPage, clickContaining, launchBrowser } from "./cdp";

const chromiumPath = process.env.OMP_E2E_CHROME?.trim() || "/usr/bin/chromium";
const shotsDir = process.env.OMP_E2E_SHOTS?.trim() || path.join(os.tmpdir(), "omp-open-design-e2e");

/** Every `details.kind` the collab card renderer knows, with the label it shows. */
const KIND_LABELS: Readonly<Record<string, string>> = {
	status: "daemon status",
	project: "project",
	projectList: "projects",
	run: "run",
	mediaTask: "media task",
	artifact: "artifact",
	export: "export",
	designSystem: "design system",
	designSystemList: "design systems",
	skillList: "skills",
	pluginList: "plugins",
	deploy: "deployment",
	error: "error",
};

interface OfflineExport {
	path: string;
	dir: TempDir;
}

/**
 * Export the fixture session and make it self-contained: this checkout's viewer bundle replaces the published
 * one, and the two SRI-pinned libraries are verified and inlined. Returns the failure instead of throwing so the
 * suite can skip on a machine without the network.
 */
async function buildOfflineExport(): Promise<OfflineExport | Error> {
	const dir = TempDir.createSync("omp-collab-e2e-export-");
	try {
		// v3 preserves the fixture's entry ids and parent links; the exporter re-ids v1 sessions.
		const sessionFile = path.join(dir.path(), "collab-fixture.jsonl");
		await Bun.write(
			sessionFile,
			`${[{ ...fixtureHeader, version: 3 }, ...fixtureEntries].map(entry => JSON.stringify(entry)).join("\n")}\n`,
		);
		// The exporter runs as a subprocess through this checkout's CLI, the same way `scripts/export-fixture.ts`
		// does: importing it would pull the whole coding-agent graph into this package's typecheck.
		const exportPath = path.join(dir.path(), "export.html");
		const cli = path.join(import.meta.dir, "../../../coding-agent/src/cli.ts");
		const result = await $`${process.execPath} ${cli} --export ${sessionFile} ${exportPath}`.quiet().nothrow();
		if (result.exitCode !== 0) {
			throw new Error(`Exporter failed (exit ${result.exitCode}): ${result.stderr.toString().trim().slice(0, 400)}`);
		}
		const exported = exportPath;
		const viewer = await buildExportViewer({ outDir: path.join(dir.path(), "viewer") });
		const viewerSource = (await Bun.file(path.join(dir.path(), "viewer", viewer.file)).text()).replace(
			/<\/script/gi,
			match => `<\\/${match.slice(2)}`,
		);
		let html = await Bun.file(exported).text();
		html = replaceExportViewer(html, viewerSource, false);
		html = await inlineOfflineDependencies(html);
		const finalPath = path.join(dir.path(), "offline-export.html");
		await Bun.write(finalPath, html);
		return { path: finalPath, dir };
	} catch (error) {
		dir.removeSync();
		return error instanceof Error ? error : new Error(String(error));
	}
}

const built = (await Bun.file(chromiumPath).exists())
	? await buildOfflineExport()
	: new Error(`no Chromium at ${chromiumPath}`);
const skipReason = built instanceof Error ? built.message : null;
if (skipReason !== null) console.log(`collab export e2e SKIPPED: ${skipReason}`);

describe.skipIf(skipReason !== null)("collab Open Design export e2e", () => {
	let browser: CdpBrowser;
	let page: CdpPage;
	let profile: TempDir;

	beforeAll(async () => {
		profile = TempDir.createSync("omp-collab-e2e-chrome-");
		browser = await launchBrowser({ executablePath: chromiumPath, profileDir: profile.path() });
		page = await browser.page(`file://${(built as OfflineExport).path}`);
		// The transcript hydrates card by card; this pass is about the full set, so wait for all 13 kinds.
		await page.waitFor<boolean>(
			`new Set([...document.querySelectorAll(".tv-pattern")].map(node => node.textContent.trim())).size >= 13`,
			"the exported tool cards to hydrate",
			60_000,
		);
	}, 180_000);

	afterAll(async () => {
		await page?.close();
		await browser?.close();
		(built as OfflineExport).dir.removeSync();
		profile?.removeSync();
	});

	it("renders every details kind, media tasks included", async () => {
		const labels = await page.evaluate<string[]>(
			`[...document.querySelectorAll(".tv-pattern")].map(node => node.textContent.trim())`,
		);
		const unique = [...new Set(labels)].sort();
		expect(unique).toEqual([...new Set(Object.values(KIND_LABELS))].sort());
		await fs.mkdir(shotsDir, { recursive: true });
		expect(await page.screenshot(path.join(shotsDir, "collab-export-cards.png"))).toBeGreaterThan(10_000);
	}, 60_000);

	it("shows each media task's own state, including the failed task's next step", async () => {
		// Cards start collapsed; a reader opens the media-task ones to see their result.
		expect(
			await page.evaluate<number>(
				`(() => {
	let opened = 0;
	for (const head of document.querySelectorAll("button.tv-head")) {
		if (!(head.textContent ?? "").includes("media task")) continue;
		if (head.getAttribute("aria-expanded") !== "true") head.click();
		opened++;
	}
	return opened;
})()`,
			),
		).toBe(3);
		const text = await page.waitFor<string>(
			`(() => {
	const body = document.body.innerText;
	return body.includes("content policy") ? body : null;
})()`,
			"the expanded media-task cards",
		);
		// The receipt, the running snapshot and the failed task each render their own state.
		expect(text).toContain("task_gallery_receipt");
		expect(text).toContain("still queued or running");
		expect(text).toContain("Provider accepted the job");
		expect(text).toContain("The provider rejected the prompt for content policy.");
		// The section title is CSS-uppercased, so compare case-insensitively.
		expect(text.toLowerCase()).toContain("next step · revise-request");
		expect(text).toContain("Revise request");
		// These fixtures are not stub output, so the placeholder note must not appear.
		expect(text).not.toContain("Placeholder output");
		await page.screenshot(path.join(shotsDir, "collab-export-media-task.png"));
	}, 60_000);

	it("keeps every card read-only: no mutation control and no daemon call from the export", async () => {
		const controls = await page.evaluate<string[]>(
			`[...document.querySelectorAll("button, [role=button]")].map(node => node.textContent.trim()).filter(Boolean)`,
		);
		// A guest may expand a table or open an inline preview; nothing may apply, install, delete, run or export.
		const mutations = controls.filter(label =>
			/^(install|apply|uninstall|delete|create|run|generate|save|export|import|refresh|retry|start|cancel)\b/i.test(
				label,
			),
		);
		expect({ controls, mutations }).toEqual({ controls, mutations: [] });
		expect(controls.length).toBeGreaterThan(0);
		const external = page.requests().filter(request => /^https?:/.test(request.url));
		expect(external).toHaveLength(0);
	}, 60_000);

	it("opens the inline artifact preview in a sandboxed frame without a network fetch", async () => {
		expect(await page.evaluate<boolean>(clickContaining("button", "inline preview"))).toBe(true);
		const frame = await page.waitFor<string>(
			`(() => {
	const element = document.querySelector("iframe.tv-od-frame");
	if (!element) return null;
	return JSON.stringify({ sandbox: element.getAttribute("sandbox"), src: element.getAttribute("src"), doc: (element.getAttribute("srcdoc") ?? "").slice(0, 400) });
})()`,
			"the sandboxed inline artifact frame",
		);
		const parsed = JSON.parse(frame) as { sandbox: string | null; src: string | null; doc: string };
		expect(parsed.sandbox).toBe("allow-scripts");
		expect(parsed.src).toBeNull();
		expect(parsed.doc).toContain("Content-Security-Policy");
		expect(await page.screenshot(path.join(shotsDir, "collab-export-inline-preview.png"))).toBeGreaterThan(10_000);
	}, 60_000);

	it("loads nothing from the network: the export is self-contained", async () => {
		const scripts = await page.evaluate<string[]>(
			`[...document.querySelectorAll("script[src]")].map(node => node.src)`,
		);
		expect(scripts).toEqual([]);
		// Every http(s) request the page attempted was refused by the browser; the inlined form attempts none.
		const external = page
			.requests()
			.filter(request => /^https?:/.test(request.url))
			.map(request => request.url);
		expect(page.blocked()).toEqual(external);
		expect(external).toEqual([]);
		console.log(`collab export e2e: fully inlined (${(built as OfflineExport).path})`);
	}, 60_000);
});
