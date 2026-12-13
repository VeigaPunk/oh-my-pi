import { describe, expect, it } from "bun:test";
import { type OpenDesignToolDetails, PAYMENT_REQUIRED_HINT } from "@oh-my-pi/open-design/contract";
import type { SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import { renderToStaticMarkup } from "react-dom/server";
import { makeOpenDesignFixtureEntries } from "../../../scripts/open-design-fixture";
import type { ToolResultLike } from "../types";
import { ToolView } from "../ToolView";
import { ArtifactBody, CompactTable, FileTable } from "./open-design";

const EXPECTED_KINDS = {
	status: true,
	project: true,
	projectList: true,
	run: true,
	mediaTask: true,
	artifact: true,
	export: true,
	designSystem: true,
	designSystemList: true,
	skillList: true,
	pluginList: true,
	deploy: true,
	error: true,
} satisfies Record<OpenDesignToolDetails["kind"], true>;
const KIND_NAMES = Object.keys(EXPECTED_KINDS);

const FIXTURE_ENTRIES = makeOpenDesignFixtureEntries("open-design-test", 1_797_027_766_477, "test/model");

function toolResultMessages(entries: readonly SessionEntry[]): ToolResultMessage[] {
	const messages: ToolResultMessage[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== "toolResult") continue;
		messages.push(entry.message);
	}
	return messages;
}

function detailsKind(message: ToolResultMessage): string {
	const details = message.details;
	if (typeof details !== "object" || details === null || Array.isArray(details)) {
		throw new Error("fixture toolResult has no details object");
	}
	const kind = (details as Record<string, unknown>).kind;
	if (typeof kind !== "string") throw new Error("fixture toolResult has no details.kind");
	return kind;
}

function render(result?: ToolResultLike, running = false): string {
	return renderToStaticMarkup(
		<ToolView name="open_design" defaultOpen args={{ action: "status" }} result={result} running={running} />,
	);
}

function detailsResult(details: Record<string, unknown>): ToolResultLike {
	return { content: [], details };
}

const CARDS = new Map<string, string>();
for (const message of toolResultMessages(FIXTURE_ENTRIES)) CARDS.set(detailsKind(message), render(message));

function card(kind: string): string {
	const html = CARDS.get(kind);
	if (html === undefined) throw new Error(`fixture has no rendered card for kind ${kind}`);
	return html;
}

describe("open_design fixture gallery", () => {
	it("dispatches every details kind to a dedicated card instead of the generic JSON body", () => {
		expect([...CARDS.keys()].sort()).toEqual(KIND_NAMES.sort());
		for (const kind of KIND_NAMES) {
			const html = card(kind);
			expect(html).toContain('class="tv-body"');
			expect(html).toMatch(/tv-(?:od|kv|badge)/);
		}
	});

	it("renders daemon status with version, endpoint and reachability", () => {
		const html = card("status");
		expect(html).toContain("<strong>Open Design daemon</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--ok">reachable</span>');
		expect(html).toContain('<span class="tv-kv-key">version</span><span class="tv-kv-val">0.27.4</span>');
		expect(html).toContain('<span class="tv-kv-val">http://127.0.0.1:7456/</span>');
		expect(html).toContain('<span class="tv-kv-key">auth</span><span class="tv-kv-val">none</span>');
		expect(html).toContain("Open Design 0.27.4 is reachable on the host.");
	});

	it("renders a producer-shaped project with files, thumbnail and host-only preview path", () => {
		const html = card("project");
		expect(html).toContain("<strong>OMP Collab Fixture</strong>");
		expect(html).toContain('<span class="tv-kv-key">project</span><span class="tv-kv-val">omp-collab-fixture</span>');
		expect(html).toContain('<span class="tv-kv-key">design system</span><span class="tv-kv-val">airbnb</span>');
		expect(html).toContain("Files · 4");
		expect(html).toContain('<th scope="col">Name</th><th scope="col">Type / size</th>');
		expect(html).toContain('<td class="tv-od-file-name" title="index.html">index.html</td>');
		expect(html).toContain('<td class="tv-od-file-meta">html · 13 KiB</td>');
		expect(html).toContain('<td class="tv-od-file-name" title="assets/hero.png">assets/hero.png</td>');
		expect(html).toContain('<td class="tv-od-file-meta">image · 180 KiB</td>');
		expect(html).toContain('<img class="tv-od-thumbnail" src="data:image/png;base64,');
		expect(html).toContain('alt="OMP Collab Fixture thumbnail"');
		expect(html).toContain("Preview is available from the host; guests never call the daemon proxy.");
		expect(html).not.toContain("https://preview.open-design.test");
		expect(html).toContain('<span class="tv-badge tv-badge--accent">running</span>');
	});

	it("renders the project table with all three rows", () => {
		const html = card("projectList");
		expect(html).toContain("<caption>3 projects shown</caption>");
		expect(html).toContain(
			'<tr><td title="OMP Collab Fixture">OMP Collab Fixture</td><td title="omp-collab-fixture">omp-collab-fixture</td><td title="running">running</td><td title="airbnb">airbnb</td></tr>',
		);
		expect(html).toContain(
			'<tr><td title="Airbnb launch deck">Airbnb launch deck</td><td title="airbnb-launch-deck">airbnb-launch-deck</td><td title="succeeded">succeeded</td><td title="airbnb">airbnb</td></tr>',
		);
		expect(html).toContain(
			'<tr><td title="Agentic operations dashboard">Agentic operations dashboard</td><td title="agentic-dashboard">agentic-dashboard</td><td title="awaiting input">awaiting input</td><td title="agentic">agentic</td></tr>',
		);
	});

	it("renders the run card without progress or recent events", () => {
		const html = card("run");
		expect(html).toContain("<strong>run_01KCEXAMPLECOLLAB</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--accent">running</span>');
		expect(html).toContain('<span class="tv-kv-key">artifacts</span><span class="tv-kv-val">2</span>');
		expect(html).not.toContain("Progress");
		expect(html).not.toContain("Recent events");
	});

	it("renders the artifact inline preview toggle and thumbnail without an iframe until expanded", () => {
		const html = card("artifact");
		expect(html).toContain('<span class="tv-kv-val">omp-collab-fixture/index.html</span>');
		expect(html).toContain('<img class="tv-od-thumbnail" src="data:image/png;base64,');
		expect(html).toContain('alt="index.html thumbnail"');
		expect(html).toContain('class="tv-od-preview-toggle" aria-expanded="false"');
		expect(html).toContain("Scripts run in an opaque origin; subresource requests are blocked.");
		expect(html).not.toContain("<iframe");
	});

	it("renders an expanded artifact with an opaque-origin sandbox and CSP srcDoc", () => {
		const html = renderToStaticMarkup(
			<ArtifactBody
				details={{ kind: "artifact", id: "p/index.html", name: "index.html", content: "<p>Safe</p>" }}
				initialPreviewOpen
			/>,
		);
		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain('sandbox="allow-scripts"');
		expect(html).not.toContain("allow-same-origin");
		expect(html).toContain('referrerPolicy="no-referrer"');
		expect(html).toContain('loading="lazy"');
		expect(html).toContain("srcDoc=");
		expect(html).toContain(
			"&lt;!doctype html&gt;&lt;head&gt;&lt;meta http-equiv=&quot;Content-Security-Policy&quot;",
		);
		expect(html).toContain("default-src &#x27;none&#x27;");
	});

	it("renders export file name, format and human-readable size", () => {
		const html = card("export");
		expect(html).toContain(
			'<span class="tv-kv-key">file</span><span class="tv-kv-val">omp-collab-fixture.html</span>',
		);
		expect(html).toContain('<span class="tv-badge tv-badge--accent">html</span>');
		expect(html).toContain('<span class="tv-kv-key">size</span><span class="tv-kv-val">180 KiB</span>');
		expect(html).toContain("Standalone HTML export completed.");
	});

	it("renders design system palette, category and fonts", () => {
		const html = card("designSystem");
		expect(html).toContain("<strong>Airbnb</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--ok">published</span>');
		expect(html).toContain('<span class="tv-kv-val">E-Commerce &amp; Retail</span>');
		expect(html).toContain('<span class="tv-od-section-title">Palette</span>');
		expect(html).toContain('role="list" aria-label="Design system palette"');
		expect(html).toContain('role="img" aria-label="Palette color #ff385c" style="background-color:#ff385c"');
		expect(html).toContain('<span class="tv-od-swatch-value">#ffffff</span>');
		expect(html).toContain(
			'<span class="tv-od-section-title">Fonts</span><span>Airbnb Cereal · Inter · system-ui</span>',
		);
		expect(html).toContain('<img class="tv-od-thumbnail" src="data:image/png;base64,');
		expect(html).toContain("Preview is available from the host; guests never call the daemon proxy.");
	});

	it("renders the design system table with per-row palettes", () => {
		const html = card("designSystemList");
		expect(html).toContain("<caption>3 design systems shown</caption>");
		expect(html).toContain(
			'<td title="Agentic">Agentic</td><td title="Themed &amp; Unique">Themed &amp; Unique</td>',
		);
		expect(html).toContain('aria-label="Palette color #ff5701"');
		expect(html).toContain(
			'<td title="Airbnb">Airbnb</td><td title="E-Commerce &amp; Retail">E-Commerce &amp; Retail</td>',
		);
		expect(html).toContain(
			'<td title="Airtable">Airtable</td><td title="Design &amp; Creative">Design &amp; Creative</td>',
		);
		expect(html).toContain('aria-label="Palette color #1b61c9"');
	});

	it("renders the skill table with all three skills", () => {
		const html = card("skillList");
		expect(html).toContain("<caption>3 skills shown</caption>");
		expect(html).toContain(
			'<td title="motion-design">motion-design</td><td title="animation-motion">animation-motion</td><td title="utility">utility</td>',
		);
		expect(html).toContain("Apply motion craft to an active task: refine a brief, beat map");
		expect(html).toContain(
			'<td title="deck-swiss-international">deck-swiss-international</td><td title="—">—</td><td title="deck">deck</td>',
		);
		expect(html).toContain(
			'<td title="deck-guizang-editorial">deck-guizang-editorial</td><td title="—">—</td><td title="deck">deck</td>',
		);
	});

	it("renders the plugin table with title, version, trust and description", () => {
		const html = card("pluginList");
		expect(html).toContain("<caption>3 plugins shown</caption>");
		expect(html).toContain(
			'<td title="3D Animated Boy Building Lego">3D Animated Boy Building Lego</td><td title="0.1.0">0.1.0</td><td title="bundled">bundled</td>',
		);
		expect(html).toContain("A multi-shot video prompt in 3D animation style");
		expect(html).toContain("Travel marketplace. Warm coral accent, photography-driven, rounded UI.");
		expect(html).toContain("Conversational AI-first interface with minimal controls");
	});

	it("renders a ready deployment with its https URL", () => {
		const html = card("deploy");
		expect(html).toContain("<strong>omp-collab-fixture</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--ok">ready</span>');
		expect(html).toContain('href="https://omp-collab-fixture.pages.dev/"');
		expect(html).toContain("Cloudflare Pages deployment is ready.");
	});

	it("renders structured error code and message", () => {
		const html = card("error");
		expect(html).toContain('class="tv-card tv-card--error"');
		expect(html).toContain('<span class="tv-badge tv-badge--err">NOT_FOUND</span>');
		expect(html).toContain("Project ‘missing-project’ was not found on the host daemon.");
	});

	it("explains a provider payment-required run as billing, not a bad request", () => {
		const run = {
			id: "run_billing",
			status: "failed",
			errorCode: "PROVIDER_PAYMENT_REQUIRED",
			error: "Out of credits",
		};
		const html = render(detailsResult({ kind: "run", run }));
		expect(html).toContain('<span class="tv-badge tv-badge--err">payment required</span>');
		expect(html).toContain(PAYMENT_REQUIRED_HINT);
		expect(html).toContain("Out of credits");
		expect(html).not.toContain("bad request");
		const other = render(detailsResult({ kind: "run", run: { ...run, errorCode: "AGENT_EXITED" } }));
		expect(other).not.toContain(PAYMENT_REQUIRED_HINT);
	});

	it("explains a PAYMENT_REQUIRED proxy error", () => {
		const html = render(detailsResult({ kind: "error", code: "PAYMENT_REQUIRED", message: "quota exhausted" }));
		expect(html).toContain('<span class="tv-badge tv-badge--err">PAYMENT_REQUIRED</span>');
		expect(html).toContain(PAYMENT_REQUIRED_HINT);
	});

	it("warns that a timed-out write may have committed", () => {
		const details = {
			kind: "error",
			code: "TIMEOUT",
			message: "Open Design request was aborted",
			outcomeUnknown: true,
		};
		const html = render(detailsResult(details));
		expect(html).toContain('<span class="tv-badge tv-badge--err">TIMEOUT</span>');
		expect(html).toContain("may have committed");
		expect(html).toContain("tv-note--warn");
		expect(render(detailsResult({ ...details, outcomeUnknown: undefined }))).not.toContain("may have committed");
	});
});

describe("open_design hostile details", () => {
	it("escapes project names and rejects javascript previews and SVG thumbnails", () => {
		const html = render(
			detailsResult({
				kind: "project",
				project: { id: "xss", name: '<img src=x onerror="alert(1)">' },
				previewUrl: "javascript:alert(1)",
				thumbnailDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
			}),
		);
		expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
		expect(html).not.toContain("<img");
		expect(html).not.toContain("javascript:alert(1)");
		expect(html).not.toContain("href=");
		expect(html).not.toContain("data:image/svg+xml");
		expect(html).toContain("The preview URL is not a safe absolute HTTP(S) link.");
	});

	it("reports an explicitly empty project file list as zero", () => {
		const html = render(detailsResult({ kind: "project", project: { id: "empty", name: "Empty" }, files: [] }));
		expect(html).toContain('<span class="tv-kv-key">files</span><span class="tv-kv-val">0</span>');
	});

	it("shows the producer's real total, not the capped list length, for a large project", () => {
		const files = Array.from({ length: 50 }, (_, index) => ({
			name: `page-${index}.html`,
			kind: "html",
			bytes: 1024,
		}));
		const html = render(
			detailsResult({
				kind: "project",
				project: { id: "big", name: "Big" },
				files,
				fileCount: 120,
				summary: "Big · running · 120 files",
			}),
		);
		expect(html).toContain('<span class="tv-kv-key">files</span><span class="tv-kv-val">120</span>');
		expect(html).toContain("Files · 120");
		expect(html).toContain("show all 50 of 120 files");
		expect(html).not.toContain("show all 50 files");
		expect(html).not.toContain("Files · 50");
	});

	it("ignores a fileCount that is not a plausible total for the rows it describes", () => {
		const files = Array.from({ length: 9 }, (_, index) => ({ name: `page-${index}.html` }));
		for (const reported of [3, -1, 8.5, Number.NaN, Number.POSITIVE_INFINITY, "120", null, true]) {
			const html = render(
				detailsResult({ kind: "project", project: { id: "big", name: "Big" }, files, fileCount: reported }),
			);
			expect(html).toContain('<span class="tv-kv-key">files</span><span class="tv-kv-val">9</span>');
			expect(html).toContain("Files · 9");
		}
	});

	it("keeps the embedded list length when no total is reported or the total is impossible", () => {
		const files = Array.from({ length: 12 }, (_, index) => ({ name: `page-${index}.html` }));
		for (const extra of [
			{},
			{ fileCount: 3 },
			{ fileCount: 12.5 },
			{ fileCount: "120" },
			{ fileCount: Number.NaN },
		]) {
			const html = render(detailsResult({ kind: "project", project: { id: "p", name: "P" }, files, ...extra }));
			expect(html).toContain('<span class="tv-kv-key">files</span><span class="tv-kv-val">12</span>');
			expect(html).toContain("Files · 12");
			expect(html).toContain("show all 12 files");
		}
	});

	it("reports a host-only total when the producer ships no file rows at all", () => {
		const html = render(detailsResult({ kind: "project", project: { id: "big", name: "Big" }, fileCount: 120 }));
		expect(html).toContain('<span class="tv-kv-key">files</span><span class="tv-kv-val">120</span>');
		expect(html).toContain("120 files; file names are available on the host.");
	});

	it("does not infer a successful deployment when status and URL are absent", () => {
		const html = render(detailsResult({ kind: "deploy", projectId: "pending-project" }));
		expect(html).toContain("<strong>pending-project</strong>");
		expect(html).not.toContain("deployed");
		expect(html).not.toContain("ready");
	});

	it("never turns a relative artifact preview path into a daemon href or src", () => {
		const html = render(
			detailsResult({
				kind: "artifact",
				id: "omp-collab-fixture/index.html",
				name: "index.html",
				previewUrl: "/projects/omp-collab-fixture/files/index.html/preview",
			}),
		);
		expect(html).toContain("No inline preview was captured. Open this artifact from the host.");
		expect(html).not.toContain("<iframe");
		expect(html).not.toContain("href=");
		expect(html).not.toContain("src=");
		expect(html).not.toContain("/projects/");
	});
});

describe("open_design pending results", () => {
	it("shows the running state while the daemon call is in flight", () => {
		const html = render(undefined, true);
		expect(html).toContain('<span class="tv-spin" aria-label="running"></span>');
		expect(html).toContain('<div class="tv-note">Open Design is running…</div>');
	});

	it("falls back to result text instead of crashing when details are absent", () => {
		const html = render({ content: [{ type: "text", text: "Open Design daemon is starting." }] });
		expect(html).toContain("Open Design daemon is starting.");
		expect(html).not.toContain('aria-label="running"');
		expect(html).not.toContain('class="tv-out-title"');
	});

	it("keeps the action label visible for an empty result without details", () => {
		const html = render({ content: [] });
		expect(html).toContain('<span class="tv-pattern">status</span>');
	});

	it("falls back to result text for an unknown future details kind", () => {
		const html = render({
			content: [{ type: "text", text: "Future daemon result" }],
			details: { kind: "futureKind" },
		});
		expect(html).toContain("Future daemon result");
		expect(html).not.toContain("Future daemon result</span></span>");
	});

	it("renders eight file rows initially and every row when expanded", () => {
		const files = Array.from({ length: 50 }, (_, index) => ({ name: `page-${index}.html` }));
		const collapsed = renderToStaticMarkup(<FileTable files={files} total={50} />);
		expect(collapsed.match(/<tr class="tv-od-file-row"/g)).toHaveLength(8);
		expect(collapsed).toContain("show all 50 files");
		const expanded = renderToStaticMarkup(<FileTable files={files} total={50} initialExpanded />);
		expect(expanded.match(/<tr class="tv-od-file-row"/g)).toHaveLength(50);
		expect(expanded).toContain("show fewer files");
	});

	it("caps compact tables at eight rows and expands all rows", () => {
		const items = Array.from({ length: 9 }, (_, index) => ({ id: `p${index}`, name: `Project ${index}` }));
		const props = {
			label: "project",
			columns: ["Name", "ID"],
			items,
			rowKey: (item: { id: string }) => item.id,
			row: (item: { id: string; name: string }) => [item.name, item.id],
		};
		const collapsed = renderToStaticMarkup(<CompactTable {...props} />);
		expect(collapsed.match(/<tr><td/g)).toHaveLength(8);
		expect(collapsed).toContain("show all 9");
		const expanded = renderToStaticMarkup(<CompactTable {...props} initialExpanded />);
		expect(expanded.match(/<tr><td/g)).toHaveLength(9);
		expect(expanded).toContain("show fewer");
		expect(renderToStaticMarkup(<CompactTable {...props} items={[]} />)).toContain("No projects available.");
	});

	it("renders functional CSS swatches with visible values and hides an empty palette", () => {
		const functional = render(
			detailsResult({
				kind: "designSystem",
				designSystem: { id: "css", title: "CSS", swatches: ["oklch(60% 0.2 30)", "not a color"] },
			}),
		);
		expect(functional).toContain(
			'aria-label="Palette color oklch(60% 0.2 30)" style="background-color:oklch(60% 0.2 30)"',
		);
		expect(functional).toContain('<span class="tv-od-swatch-value">not a color</span>');
		expect(functional).not.toContain('aria-label="Palette color not a color" style=');
		const empty = render(detailsResult({ kind: "designSystem", designSystem: { id: "empty", title: "Empty" } }));
		expect(empty).not.toContain(">Palette</span>");
	});
});

describe("open_design media tasks", () => {
	it("renders a queued submission receipt as pending without a deliverable", () => {
		const html = render(
			detailsResult({
				kind: "mediaTask",
				projectId: "omp-collab-fixture",
				task: { taskId: "task_receipt_01", status: "queued", startedAt: 1_797_027_766_477 },
			}),
		);
		expect(html).toContain('<span class="tv-pattern">media task</span>');
		expect(html).toContain("<strong>task_receipt_01</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--warn">queued</span>');
		expect(html).toContain('<span class="tv-kv-key">project</span><span class="tv-kv-val">omp-collab-fixture</span>');
		expect(html).toContain(
			"The submission was accepted; the task is queued or running and no output file exists yet.",
		);
		expect(html).not.toContain("tv-badge--ok");
		expect(html).not.toContain('<span class="tv-kv-key">file</span>');
	});

	it("renders a running wait snapshot as pending with accumulated progress lines", () => {
		const html = render(
			detailsResult({
				kind: "mediaTask",
				projectId: "task_running_02",
				summary: "Waiting for the provider to finish.",
				task: {
					taskId: "task_running_02",
					status: "running",
					startedAt: 1_797_027_766_477,
					endedAt: null,
					progress: ["Provider accepted the job", "Rendering frame 1 of 4", "Rendering frame 2 of 4"],
					nextSince: 3,
				},
			}),
		);
		expect(html).toContain("<strong>task_running_02</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--warn">running</span>');
		expect(html).not.toContain('<span class="tv-kv-key">project</span>');
		expect(html).not.toContain(">task_running_02</span></span>");
		expect(html).toContain("The task is still queued or running; no output file exists yet.");
		expect(html).toContain('<div class="tv-od-section-title">Progress · 3 lines</div>');
		expect(html).toContain('<span class="tv-row-val">Provider accepted the job</span>');
		expect(html).toContain('<span class="tv-row-val">Rendering frame 2 of 4</span>');
		expect(html).not.toContain("tv-badge--ok");
	});

	it("renders a completed task with file name, size, MIME, surface and model", () => {
		const html = render(
			detailsResult({
				kind: "mediaTask",
				projectId: "omp-collab-fixture",
				task: {
					taskId: "task_done_03",
					status: "done",
					startedAt: 1_797_027_766_477,
					endedAt: 1_797_027_800_000,
					progress: ["Rendering frame 4 of 4"],
					nextSince: 4,
					file: {
						name: "media/run-01.png",
						size: 184_320,
						mime: "image/png",
						surface: "image",
						model: "flux-pro-1.1",
						providerId: "vela",
					},
				},
			}),
		);
		expect(html).toContain("<strong>task_done_03</strong>");
		expect(html).toContain('<span class="tv-badge tv-badge--ok">done</span>');
		expect(html).toContain("task_done_03 · image · flux-pro-1.1 · done");
		expect(html).toContain('<span class="tv-kv-key">surface</span><span class="tv-kv-val">image</span>');
		expect(html).toContain('<span class="tv-kv-key">model</span><span class="tv-kv-val">flux-pro-1.1</span>');
		expect(html).toContain('<span class="tv-kv-key">provider</span><span class="tv-kv-val">vela</span>');
		expect(html).toContain('<span class="tv-kv-key">file</span><span class="tv-kv-val">media/run-01.png</span>');
		expect(html).toContain('<span class="tv-kv-key">size</span><span class="tv-kv-val">180 KiB</span>');
		expect(html).toContain('<span class="tv-kv-key">mime</span><span class="tv-kv-val">image/png</span>');
		expect(html).not.toContain("placeholder");
	});

	it("labels intentional stubs and stub fallbacks as placeholders, never deliverables", () => {
		const base = {
			kind: "mediaTask",
			task: {
				taskId: "task_stub_04",
				status: "done",
				startedAt: 1_797_027_766_477,
				endedAt: 1_797_027_800_000,
				progress: [],
				nextSince: 1,
				file: { name: "media/placeholder.png", size: 1_024, mime: "image/png" },
			},
		};
		const intentional = render(
			detailsResult({
				...base,
				task: { ...base.task, file: { ...base.task.file, intentionalStub: true } },
			}),
		);
		expect(intentional).toContain('<span class="tv-badge tv-badge--warn">placeholder</span>');
		expect(intentional).toContain(
			"Placeholder output (intentional placeholder): this file is not a generated deliverable.",
		);
		const fallback = render(
			detailsResult({
				...base,
				task: { ...base.task, file: { ...base.task.file, usedStubFallback: true } },
			}),
		);
		expect(fallback).toContain('<span class="tv-badge tv-badge--warn">placeholder</span>');
		expect(fallback).toContain("Placeholder output (stub fallback): this file is not a generated deliverable.");
	});

	it("renders a failed task with its error message and classified next step", () => {
		const html = render({
			content: [],
			isError: true,
			details: {
				kind: "mediaTask",
				projectId: "omp-collab-fixture",
				task: {
					taskId: "task_failed_05",
					status: "failed",
					startedAt: 1_797_027_766_477,
					endedAt: 1_797_027_800_000,
					progress: ["Provider rejected the prompt"],
					nextSince: 5,
					file: null,
					error: {
						message: "The provider rejected the prompt for content policy.",
						code: "content_policy",
						status: 400,
						retryable: false,
						nextStep: "revise-request",
					},
				},
			},
		});
		expect(html).toContain('class="tv-card tv-card--error"');
		expect(html).toContain('<span class="tv-badge tv-badge--err">failed</span>');
		expect(html).toContain("The provider rejected the prompt for content policy.");
		expect(html).toContain('<span class="tv-kv-key">error code</span><span class="tv-kv-val">content_policy</span>');
		expect(html).toContain('<span class="tv-kv-key">http status</span><span class="tv-kv-val">400</span>');
		expect(html).toContain('<span class="tv-kv-key">retryable</span><span class="tv-kv-val">no</span>');
		expect(html).toContain('<div class="tv-od-section-title">Next step · revise-request</div>');
		expect(html).toContain("<strong>Revise request</strong>");
		expect(html).toContain("Revise the prompt or references, then submit a new generation.");
		expect(html).toContain('<span class="tv-row-val">Provider rejected the prompt</span>');
	});

	it("renders a billing reason and only a safe recharge link on a failed task", () => {
		const failed = (rechargeUrl: string) =>
			render({
				content: [],
				isError: true,
				details: {
					kind: "mediaTask",
					task: {
						taskId: "task_billing",
						status: "failed",
						startedAt: 1,
						endedAt: 2,
						progress: [],
						nextSince: 1,
						file: null,
						error: { message: "Insufficient balance", billingReason: "insufficient_balance", rechargeUrl },
					},
				},
			});
		const html = failed("https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=ws_1");
		expect(html).toContain(
			'<span class="tv-kv-key">billing</span><span class="tv-kv-val">insufficient_balance</span>',
		);
		expect(html).toContain(
			'href="https://open-design.ai/cloud/dashboard?billing=recharge&amp;workspaceId=ws_1" target="_blank" rel="noopener noreferrer"',
		);
		expect(html).toContain("Recharge balance");
		for (const unsafe of ["javascript:alert(1)", "https://user:pass@open-design.ai/", "not a url"]) {
			const hostile = failed(unsafe);
			expect(hostile).toContain("insufficient_balance");
			expect(hostile).not.toContain("Recharge balance");
			expect(hostile).not.toContain("javascript:");
		}
	});

	it("renders an interrupted task without losing its classified next step", () => {
		const html = render({
			content: [],
			isError: true,
			details: {
				kind: "mediaTask",
				task: {
					taskId: "task_interrupted_06",
					status: "interrupted",
					startedAt: 1_797_027_766_477,
					endedAt: 1_797_027_800_000,
					progress: ["Rendering frame 2 of 4"],
					nextSince: 2,
					error: { message: "The wait was interrupted before the provider finished.", nextStep: "retry-later" },
				},
			},
		});
		expect(html).toContain('class="tv-card tv-card--error"');
		expect(html).toContain('<span class="tv-badge tv-badge--err">interrupted</span>');
		expect(html).toContain("The wait was interrupted before the provider finished.");
		expect(html).toContain('<div class="tv-od-section-title">Next step · retry-later</div>');
		expect(html).toContain("<strong>Retry later</strong>");
		expect(html).toContain("The provider is busy; submit a new generation later.");
	});

	it("shows producer warnings with placeholder output", () => {
		const html = render(
			detailsResult({
				kind: "mediaTask",
				task: {
					taskId: "task_warning",
					status: "done",
					startedAt: 1,
					endedAt: 2,
					progress: [],
					nextSince: 0,
					file: { name: "placeholder.png", intentionalStub: true, warnings: ["Provider output was unavailable."] },
				},
			}),
		);
		expect(html).toContain("Provider output was unavailable.");
	});

	it("caps hostile progress windows at twelve lines", () => {
		const html = render(
			detailsResult({
				kind: "mediaTask",
				task: {
					taskId: "task_progress",
					status: "running",
					startedAt: 1,
					progress: Array.from({ length: 13 }, (_, index) => `line ${index}`),
					nextSince: 13,
				},
			}),
		);
		expect(html.match(/<div class="tv-row">/g)).toHaveLength(12);
		expect(html).toContain("Showing the last 12 of 13 progress lines.");
		expect(html).not.toContain("line 0</span>");
	});

	it("treats an isError result without a structured error as a failure, not a pending task", () => {
		const html = render({
			content: [],
			isError: true,
			details: {
				kind: "mediaTask",
				task: { taskId: "task_error_07", status: "running", startedAt: 1_797_027_766_477 },
			},
		});
		expect(html).toContain('<span class="tv-badge tv-badge--err">failed</span>');
		expect(html).toContain("The media task failed without an error message.");
		expect(html).toContain("No next-step guidance was recorded.");
		expect(html).not.toContain("no output file exists yet");
	});
});
