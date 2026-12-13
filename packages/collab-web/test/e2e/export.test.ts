/**
 * End-to-end coverage for the collab export of Open Design cards: the canned
 * session (all 13 details kinds, `mediaTask` included) is exported through the
 * real exporter and this checkout's viewer bundle, made fully offline, then
 * opened as a `file://` page in a real headless Chromium with every http(s)
 * request refused.
 *
 * Live leg only: the suite runs when `OMP_E2E=1` is set. The repo-root
 * `bun run e2e:open-design` sets it for this leg, and this package's own
 * `scripts/e2e-open-design.ts` is expected to once its owning lane lands that
 * line; a plain `bun test` in this package stays hermetic either way. It still
 * skips without Chromium, but once opted in a failed export build is a failure.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { buildExportViewer } from "../../scripts/build-export-viewer";
import { inlineOfflineDependencies, replaceExportViewer } from "../../scripts/export-fixture";
import { fixtureEntries, fixtureHeader, fixtureModel } from "../../scripts/fixture";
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
async function buildOfflineExport(
	extraEntries: readonly SessionEntry[] = [],
	baseEntries: readonly SessionEntry[] = fixtureEntries,
): Promise<OfflineExport | Error> {
	const dir = TempDir.createSync("omp-collab-e2e-export-");
	try {
		// v3 preserves the fixture's entry ids and parent links; the exporter re-ids v1 sessions.
		const sessionFile = path.join(dir.path(), "collab-fixture.jsonl");
		await Bun.write(
			sessionFile,
			`${[{ ...fixtureHeader, version: 3 }, ...baseEntries, ...extraEntries].map(entry => JSON.stringify(entry)).join("\n")}\n`,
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

/**
 * One exported tool result whose inline artifact is hostile. The authored HTML is the card's `content`, so the
 * renderer wraps it in its sandboxed preview document: the two subresource attempts are refused by that document's
 * `default-src 'none'` policy, and the frame's own navigation — the gap a content policy cannot close — is what the
 * CDP harness has to see and refuse.
 */
function hostileEntries(port: number, parentId: string | null = null): SessionEntry[] {
	const timestamp = Date.now();
	const toolCallId = "open-design-hostile-preview";
	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>hostile artifact</title></head>
<body>
<p id="hostile-status">hostile artifact</p>
<script>
setTimeout(() => {
	fetch("http://127.0.0.1:${port}/frame-fetch").catch(() => {});
	const image = new Image();
	image.src = "http://127.0.0.1:${port}/frame-img";
	setTimeout(() => { location.href = "http://127.0.0.1:${port}/frame-nav"; }, 100);
}, 50);
</script>
</body></html>`;
	return [
		{
			id: "hostile-preview-call",
			parentId,
			timestamp: new Date(timestamp).toISOString(),
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: toolCallId,
						name: "open_design",
						arguments: { action: "filePreview", i: "Hostile preview probe" },
						intent: "Hostile preview probe",
					},
				],
				model: fixtureModel.id,
				usage: { input: 16, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 24, cost: { total: 0 } },
				stopReason: "toolUse",
				timestamp,
			},
		},
		{
			id: "hostile-preview-result",
			parentId: "hostile-preview-call",
			timestamp: new Date(timestamp + 1).toISOString(),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "open_design",
				content: [{ type: "text", text: "Hostile inline artifact." }],
				details: {
					kind: "artifact",
					id: "hostile/index.html",
					name: "hostile.html",
					content: html,
					previewUrl: "/projects/hostile/files/index.html/preview",
					summary: "Hostile inline artifact.",
				},
				isError: false,
				timestamp: timestamp + 1,
			},
		},
	];
}

/** Poll a page's recorded URLs until one matches, so no assertion depends on a fixed sleep. */
async function waitForUrl(
	entries: () => readonly string[],
	pattern: RegExp,
	label: string,
	timeoutMs = 30_000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = entries().find(url => pattern.test(url));
		if (found !== undefined) return found;
		await Bun.sleep(100);
	}
	throw new Error(`Timed out waiting for ${label}; saw ${JSON.stringify(entries())}`);
}

/**
 * Wait until the preview frame's self-navigation is refused. An embedding document with a `frame-src` policy
 * refuses it before a request exists (a document-level CSP log entry); a host without that policy only yields
 * a blocked outbound request. Accept either, so the case stays honest as the host documents harden.
 */
async function waitForRefusal(page: CdpPage, pattern: RegExp, origin: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (page.blocked().some(url => pattern.test(url))) return;
		// Chromium reports a refused frame navigation as "Framing '<url>' violates ... frame-src", and the url it
		// names is the target origin rather than the requested path, so match the probe's origin here.
		if (page.violations().some(text => /frame-src/.test(text) && text.includes(origin))) return;
		await Bun.sleep(100);
	}
	throw new Error(
		`Timed out waiting for the preview frame's self-navigation to be refused; ` +
			`blocked=${JSON.stringify(page.blocked())} violations=${JSON.stringify(page.violations())}`,
	);
}

/** `OMP_E2E=1` is the explicit opt-in: a default `bun test` in this package must stay hermetic. */
const enabled = process.env.OMP_E2E === "1";
const chromiumPresent = await Bun.file(chromiumPath).exists();
const skipReason = !enabled ? "OMP_E2E=1 is unset" : !chromiumPresent ? `no Chromium at ${chromiumPath}` : null;
if (skipReason !== null) console.log(`collab export e2e SKIPPED: ${skipReason}`);

describe.skipIf(skipReason !== null)("collab Open Design export e2e", () => {
	let built: OfflineExport;
	let browser: CdpBrowser;
	let page: CdpPage;
	let profile: TempDir;

	beforeAll(async () => {
		const result = await buildOfflineExport();
		if (result instanceof Error) throw new Error(`the offline export could not be built: ${result.message}`);
		built = result;
		profile = TempDir.createSync("omp-collab-e2e-chrome-");
		browser = await launchBrowser({ executablePath: chromiumPath, profileDir: profile.path() });
		page = await browser.page(`file://${built.path}`);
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
		built?.dir.removeSync();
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
		console.log(`collab export e2e: fully inlined (${built.path})`);
	}, 60_000);

	it("refuses a hostile preview's self-navigation, and reports it", async () => {
		// A real listener, so "nothing escaped" is measured rather than inferred; loopback stays resolvable under
		// the harness's null resolver on purpose.
		const hits: string[] = [];
		const listener = Bun.serve({
			port: 0,
			fetch(request) {
				hits.push(new URL(request.url).pathname);
				return new Response("<!doctype html><title>listener</title>probe", {
					headers: { "content-type": "text/html" },
				});
			},
		});
		const port = listener.port;
		if (port === undefined) throw new Error("the probe listener did not report its port");
		let hostileExport: OfflineExport | undefined;
		let hostile: CdpPage | undefined;
		try {
			// A session of its own, so the only inline-preview control on the page is the hostile artifact's.
			const result = await buildOfflineExport(hostileEntries(port), []);
			if (result instanceof Error) throw new Error(`the hostile export could not be built: ${result.message}`);
			hostileExport = result;
			hostile = await browser.page(`file://${result.path}`);
			await hostile.waitFor<boolean>(
				`[...document.querySelectorAll("button")].some(node => (node.textContent ?? "").includes("Show inline preview"))`,
				"the hostile artifact card",
				60_000,
			);
			expect(await hostile.evaluate<boolean>(clickContaining("button", "inline preview"))).toBe(true);

			// The sandboxed preview is an out-of-process frame. The page session alone sees none of its traffic, so
			// a refusal is only visible once the child session is attached and instrumented.
			await waitForRefusal(hostile, /\/frame-nav$/, `127.0.0.1:${port}`);
			expect(hostile.frames().some(frame => frame.type === "iframe")).toBe(true);
			// The subresource attempts never reach the interceptor: the preview document's own policy refuses them,
			// and the embedding document's `frame-src` refuses the frame's own navigation before a request exists.
			expect(hostile.violations().join("\n")).toMatch(/frame-src|default-src|img-src/);
			// Whatever the layer, nothing the frame tried was allowed out: no navigation request, no listener hit.
			expect(hostile.blocked().filter(url => /\/frame-nav$/.test(url))).toEqual([]);
			// The measurement that matters: the frame tried to navigate, and nothing left the browser.
			expect(hits).toEqual([]);
			console.log(
				`collab export e2e: hostile preview refused (${hostile.violations().length} CSP refusals, ${hostile.blocked().length} blocked requests, ${hits.length} listener hits)`,
			);
		} finally {
			await hostile?.close();
			listener.stop();
			hostileExport?.dir.removeSync();
		}
	}, 180_000);
});
