import { describe, expect, it } from "bun:test";
import { filenameFromDisposition, getOdCloudMediaModels, unwrapItem, unwrapList } from "../src/client/open-design/api";
import {
	buildMediaGenerationBody,
	buildOdPath,
	describeRunEvent,
	exportFormatAvailability,
	isPlaceholderMediaFile,
	mediaModelChoices,
	mediaTaskRows,
	mergeRunLines,
	parseMediaReferencePaths,
	parseOdPath,
	pickEntryFile,
	PREVIEW_SCOPE_REFRESH_WINDOW_MS,
	safeCssColor,
	shouldRefreshPreviewScope,
	statusTone,
	toMillis,
} from "../src/client/open-design/model";
import type { OdProjectFile, ProjectMediaTask } from "../src/client/open-design/types";
import { buildHash, parseHash } from "../src/client/data/useHashRoute";

function file(name: string, mime: string): OdProjectFile {
	return { name, mime, size: 1, mtime: 1, kind: "file" };
}

describe("open design sub-routes", () => {
	it("round-trips a selected item through the dashboard hash", () => {
		const od = buildOdPath({ tab: "projects", id: "p/1" });
		const hash = buildHash({ section: "open-design", range: "7d", session: null, od });
		const parsed = parseHash(hash);
		expect(parsed.section).toBe("open-design");
		expect(parseOdPath(parsed.od)).toEqual({ tab: "projects", id: "p/1" });
	});

	it("falls back to the overview for unknown tabs", () => {
		expect(parseOdPath("nope/1")).toEqual({ tab: "overview", id: null });
		expect(buildOdPath({ tab: "overview", id: null })).toBeNull();
	});
});

describe("safeCssColor", () => {
	it("keeps plain color literals", () => {
		expect(safeCssColor("#ff5701")).toBe("#ff5701");
		expect(safeCssColor("oklch(0.7 0.2 340)")).toBe("oklch(0.7 0.2 340)");
		expect(safeCssColor("rebeccapurple")).toBe("rebeccapurple");
	});

	it("drops values that could load resources or break out of the declaration", () => {
		expect(safeCssColor("url(https://x.example/a.png)")).toBeNull();
		expect(safeCssColor("red; background-image: url(x)")).toBeNull();
		expect(safeCssColor("rgb(1,2,3) url(x)")).toBeNull();
		expect(safeCssColor("var(--accent)")).toBeNull();
		expect(safeCssColor(42)).toBeNull();
	});
});

describe("filenameFromDisposition", () => {
	it("prefers the RFC 5987 name and strips any path", () => {
		expect(filenameFromDisposition(`attachment; filename="deck.pptx"`)).toBe("deck.pptx");
		expect(filenameFromDisposition(`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`)).toBe("résumé.pdf");
		expect(filenameFromDisposition(`attachment; filename="../../etc/passwd"`)).toBe("passwd");
		expect(filenameFromDisposition(null)).toBeNull();
	});
});

describe("daemon envelopes", () => {
	it("unwraps list and item envelopes and tolerates bare bodies", () => {
		expect(unwrapList<number>({ projects: [1, 2] }, "projects")).toEqual([1, 2]);
		expect(unwrapList<number>([3], "projects")).toEqual([3]);
		expect(unwrapList<number>({ error: { code: "X" } }, "projects")).toEqual([]);
		expect(unwrapItem<{ id: string }>({ project: { id: "a" } }, "project")).toEqual({ id: "a" });
		expect(unwrapItem<{ id: string }>({ id: "b" }, "project")).toEqual({ id: "b" });
	});
});

describe("media task rows", () => {
	const task = (taskId: string, over: Partial<ProjectMediaTask> = {}): ProjectMediaTask => ({
		taskId,
		status: "running",
		startedAt: 1_700_000_000,
		endedAt: null,
		elapsed: 3,
		progress: [],
		progressCount: 0,
		...over,
	});

	it("keys rows by the daemon taskId, never the legacy id/kind fields", () => {
		// The old table keyed by `task.id`/`task.kind`, which daemon rows do not carry:
		// every row then shared one React key.
		const legacy = { id: "same", kind: "image" } as Partial<ProjectMediaTask>;
		const rows = mediaTaskRows([
			{ ...task("task-a"), ...legacy },
			{ ...task("task-b"), ...legacy },
		]);
		expect(rows.map(row => row.key)).toEqual(["task-a", "task-b"]);
		expect(new Set(rows.map(row => row.key)).size).toBe(rows.length);
	});

	it("maps interrupted tasks to a warning tone", () => {
		const [row] = mediaTaskRows([task("task-1", { status: "interrupted" })]);
		expect(row?.status).toBe("interrupted");
		expect(statusTone(row?.status ?? "")).toBe("warn");
	});

	it("maps surface, model and a failed task's error.nextStep", () => {
		const rows = mediaTaskRows([
			task("task-1", {
				surface: "image",
				model: "vela/image-large",
				status: "failed",
				progress: ["prompt accepted", "provider rejected"],
				progressCount: 2,
				error: {
					message: "Provider quota exhausted",
					nextStep: "add-credit",
					retryable: false,
				},
			}),
		]);
		expect(rows[0]).toMatchObject({
			taskId: "task-1",
			surface: "image",
			model: "vela/image-large",
			status: "failed",
			progressCount: 2,
			errorMessage: "Provider quota exhausted",
			nextStep: "add-credit",
			fileName: null,
		});
	});

	it("flags intentional stubs and stub fallbacks as placeholders, never deliverables", () => {
		const rows = mediaTaskRows([
			task("intentional", {
				status: "done",
				file: { name: "image/stub.png", intentionalStub: true, mime: "image/png", size: 12 },
			}),
			task("fallback", {
				status: "done",
				file: { name: "video/fallback.mp4", usedStubFallback: true },
			}),
			task("real", { status: "done", file: { name: "image/real.png", mime: "image/png" } }),
		]);
		expect(rows.map(row => row.placeholder)).toEqual([true, true, false]);
		expect(isPlaceholderMediaFile({ intentionalStub: true })).toBe(true);
		expect(isPlaceholderMediaFile({ usedStubFallback: true })).toBe(true);
		expect(isPlaceholderMediaFile({})).toBe(false);
		expect(isPlaceholderMediaFile(null)).toBe(false);
	});
});

describe("preview scope refresh", () => {
	it("keeps a still-valid scope and re-mints only near expiry", () => {
		const now = 1_700_000_000_000;
		expect(shouldRefreshPreviewScope(null, now)).toBe(true);
		expect(shouldRefreshPreviewScope({ expiresAt: now + 10 * 60_000 }, now)).toBe(false);
		expect(shouldRefreshPreviewScope({ expiresAt: now + PREVIEW_SCOPE_REFRESH_WINDOW_MS - 1 }, now)).toBe(true);
		expect(shouldRefreshPreviewScope({ expiresAt: Number.NaN }, now)).toBe(true);
	});
});

describe("export format gating", () => {
	const image = file("hero.png", "image/png");
	const video = file("clip.mp4", "video/mp4");
	const doc = file("deck.pdf", "application/pdf");

	it("disables formats the selected file cannot produce, with a reason", () => {
		expect(exportFormatAvailability("image", image)).toEqual({ enabled: true, reason: "Export as Image" });
		expect(exportFormatAvailability("html", image)).toMatchObject({ enabled: false });
		expect(exportFormatAvailability("html", image).reason).toContain("image file");
		expect(exportFormatAvailability("mp4", video).enabled).toBe(true);
		expect(exportFormatAvailability("image", video).enabled).toBe(false);
		expect(exportFormatAvailability("pdf", doc).enabled).toBe(true);
		expect(exportFormatAvailability("pptx", doc)).toMatchObject({ enabled: false });
	});

	it("keeps ZIP available for any file and explains a missing selection", () => {
		expect(exportFormatAvailability("zip", image).enabled).toBe(true);
		expect(exportFormatAvailability("zip", null)).toEqual({ enabled: false, reason: "Pick a file to export" });
	});
});

describe("media reference paths", () => {
	it("splits, trims and maps one primary image plus extras", () => {
		expect(parseMediaReferencePaths(" image/hero.png,\nimages/logo.webp ")).toEqual({
			image: "image/hero.png",
			images: ["images/logo.webp"],
		});
		expect(parseMediaReferencePaths("")).toEqual({});
	});

	it("rejects host paths, traversal, URIs and non-image files", () => {
		expect(parseMediaReferencePaths("/etc/passwd").error).toContain("project-relative");
		expect(parseMediaReferencePaths("../secret.png").error).toContain("project-relative");
		expect(parseMediaReferencePaths("https://x.example/a.png").error).toContain("project-relative");
		expect(parseMediaReferencePaths("notes.txt").error).toContain("PNG");
		expect(
			parseMediaReferencePaths(Array.from({ length: 17 }, (_, i) => `image/${i}.png`).join(",")).error,
		).toContain("at most 16");
	});

	it("rejects the empty, percent-encoded and drive-letter forms the proxy refuses", () => {
		// An empty segment is not a project-relative path to the proxy.
		expect(parseMediaReferencePaths("image//hero.png").error).toContain("project-relative");
		// %2e%2e decodes to a traversal segment, which the literal `..` check misses.
		expect(parseMediaReferencePaths("image/%2e%2e/secret.png").error).toContain("project-relative");
		// The proxy treats `c:` and `c%3a` as a drive letter.
		expect(parseMediaReferencePaths("c:image.png").error).toContain("project-relative");
		expect(parseMediaReferencePaths("c%3aimage.png").error).toContain("project-relative");
	});
});

describe("media generation body", () => {
	const draft = { surface: "image" as const, model: "vela/image-large", prompt: "a red fox" };

	it("refuses to build a body without the explicit confirmation", () => {
		const built = buildMediaGenerationBody(draft, false);
		expect(built.body).toBeUndefined();
		expect(built.error).toContain("may incur charges");
	});

	it("sets confirm: true only when confirmed and copies references", () => {
		const built = buildMediaGenerationBody(
			{ ...draft, references: "image/hero.png, images/logo.jpg", aspect: "16:9" },
			true,
		);
		expect(built.body).toMatchObject({
			confirm: true,
			surface: "image",
			model: "vela/image-large",
			prompt: "a red fox",
			aspect: "16:9",
			image: "image/hero.png",
			images: ["images/logo.jpg"],
		});
		expect(built.error).toBeUndefined();
	});

	it("sends a video length as `length`, the only field the daemon reads for video", () => {
		const built = buildMediaGenerationBody({ ...draft, surface: "video", duration: "6" }, true);
		expect(built.body).toMatchObject({ surface: "video", length: 6 });
		expect(built.body?.duration).toBeUndefined();
	});

	it("refuses an output path the proxy would reject instead of sending it", () => {
		expect(buildMediaGenerationBody({ ...draft, output: "../escape.png" }, true).error).toContain(
			"Output path must be a project-relative path",
		);
		expect(buildMediaGenerationBody({ ...draft, output: "/etc/passwd" }, true).error).toContain(
			"Output path must be a project-relative path",
		);
		expect(buildMediaGenerationBody({ ...draft, output: "image/out.png" }, true).body?.output).toBe("image/out.png");
	});

	it("adds audio-only fields and ignores empty optional inputs", () => {
		const built = buildMediaGenerationBody(
			{
				surface: "audio",
				model: "vela/music",
				prompt: " ",
				audioKind: "sfx",
				duration: "4",
				loop: true,
				promptInfluence: "0.4",
			},
			true,
		);
		expect(built.body).toEqual({
			confirm: true,
			surface: "audio",
			model: "vela/music",
			audioKind: "sfx",
			duration: 4,
			loop: true,
			promptInfluence: 0.4,
		});
	});
});

describe("media model choices", () => {
	it("labels workspace cloud rows separately from the static catalogue", () => {
		const staticCatalog = {
			image: [{ id: "static/image", label: "Static", provider: "p", hint: "", caps: [] }],
			video: [],
			audio: { music: [], speech: [], sfx: [] },
		};
		const cloud = {
			source: "account_workspace_catalogue" as const,
			image: [{ id: "cloud/image", label: "Cloud", provider: "vela", hint: "", caps: [] }],
			video: [],
		};
		expect(mediaModelChoices(staticCatalog, cloud, "image").map(choice => [choice.id, choice.source])).toEqual([
			["cloud/image", "cloud"],
			["static/image", "static"],
		]);
		// Without the cloud response, static rows still list but never claim workspace availability.
		expect(mediaModelChoices(staticCatalog, null, "image").map(choice => choice.source)).toEqual(["static"]);
	});
});

describe("cloud media catalogue query", () => {
	it("asks the proxy for the project's workspace catalogue", async () => {
		const original = globalThis.fetch;
		let requested: string | null = null;
		globalThis.fetch = (async (input: string | URL | Request) => {
			requested = input instanceof Request ? input.url : String(input);
			return Response.json({ source: "account_workspace_catalogue", video: [], image: [] });
		}) as typeof fetch;
		try {
			const catalog = await getOdCloudMediaModels("proj/1");
			expect(requested).toBe("/api/open-design/media/models?cloud=true&projectId=proj%2F1");
			expect(catalog.source).toBe("account_workspace_catalogue");
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe("project files", () => {
	it("picks index.html over other previewable files", () => {
		const files = [file("notes.md", "text/markdown"), file("hero.png", "image/png"), file("index.html", "text/html")];
		expect(pickEntryFile(files)?.name).toBe("index.html");
		expect(pickEntryFile([file("notes.md", "text/markdown")])).toBeNull();
	});

	it("normalizes second and millisecond timestamps", () => {
		expect(toMillis(1_700_000_000)).toBe(1_700_000_000_000);
		expect(toMillis(1_700_000_000_000)).toBe(1_700_000_000_000);
		expect(toMillis(0)).toBeNull();
	});
});

describe("run event log", () => {
	it("merges consecutive text deltas, drops tool input noise, keeps tool and error lines apart", () => {
		const agent = (payload: object) => ({ event: "agent", data: JSON.stringify(payload) });
		const lines = [
			agent({ type: "text_delta", delta: "Hel" }),
			agent({ type: "tool_input_delta", id: "t", name: "write_file", delta: "{" }),
			agent({ type: "text_delta", delta: "lo" }),
			agent({ type: "tool_use", id: "t", name: "write_file", input: {} }),
			{ event: "error", data: JSON.stringify({ message: "quota" }) },
			{ event: "end", data: JSON.stringify({ code: 0, status: "failed" }) },
		]
			.map(describeRunEvent)
			.filter(line => line !== null);
		expect(mergeRunLines(lines)).toEqual([
			{ kind: "text", text: "Hello" },
			{ kind: "tool", text: "write_file" },
			{ kind: "error", text: "quota" },
			{ kind: "end", text: "run failed" },
		]);
	});
});
