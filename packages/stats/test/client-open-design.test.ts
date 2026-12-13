import { describe, expect, it } from "bun:test";
import {
	filenameFromDisposition,
	getOdBrand,
	getOdCloudMediaModels,
	getOdRuns,
	installOdPlugin,
	unwrapItem,
	unwrapList,
} from "../src/client/open-design/api";
import {
	appendRunLog,
	buildMediaGenerationBody,
	buildOdPath,
	describeRunEvent,
	exportFormatAvailability,
	formatRoutineSchedule,
	isPlaceholderMediaFile,
	localizePreviewScope,
	MAX_RUN_LOG_LINES,
	mediaModelChoices,
	mediaTaskRows,
	parseMediaReferencePaths,
	parseOdPath,
	pickEntryFile,
	PREVIEW_SCOPE_REFRESH_WINDOW_MS,
	type RunLogEntry,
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

	it("strips the RFC 5987 `charset'language'` prefix", () => {
		expect(filenameFromDisposition(`attachment; filename*=UTF-8'en'deck.pdf`)).toBe("deck.pdf");
		expect(filenameFromDisposition(`attachment; filename*=utf-8'da'r%C3%A9sum%C3%A9.pdf`)).toBe("résumé.pdf");
		expect(filenameFromDisposition(`attachment; filename*=UTF-8'en'../../etc/passwd`)).toBe("passwd");
		// A malformed escape falls back to the plain parameter instead of throwing.
		expect(filenameFromDisposition(`attachment; filename*=UTF-8'en'%E0%A4%A.pdf; filename="deck.pdf"`)).toBe(
			"deck.pdf",
		);
	});

	it("removes control characters a daemon-provided name could carry", () => {
		// U+202E (right-to-left override) would render "gnp.exe" as "exe.png".
		expect(filenameFromDisposition(`attachment; filename*=UTF-8''%E2%80%AEgnp.exe`)).toBe("gnp.exe");
		// NUL and a newline cannot survive into a file name or a header.
		expect(filenameFromDisposition(`attachment; filename="a%00b.pdf"`)).toBe("a%00b.pdf");
		expect(filenameFromDisposition("attachment; filename*=UTF-8''%00")).toBeNull();
		expect(filenameFromDisposition('attachment; filename="deck\n.pdf"')).toBe("deck.pdf");
		expect(filenameFromDisposition(`attachment; filename="deck\u007f.pdf"`)).toBe("deck.pdf");
	});

	it("refuses unusable names and bounds the length", () => {
		expect(filenameFromDisposition(`attachment; filename=".."`)).toBeNull();
		expect(filenameFromDisposition(`attachment; filename="."`)).toBeNull();
		expect(filenameFromDisposition(`attachment; filename="dir/"`)).toBeNull();
		const long = "x".repeat(200);
		expect(filenameFromDisposition(`attachment; filename="${long}.pdf"`)?.length).toBe(120);
	});
});

describe("brand detail", () => {
	it("returns the daemon's whole `{ meta, brand, guide }` body", async () => {
		// Unwrapping `brand` alone drops the status, the provenance and the guide.
		const body = {
			meta: { id: "b1", status: "ready", sourceUrl: "https://example.com", createdAt: 1 },
			brand: { name: "Example", colors: { primary: "#ff5701" } },
			guide: "# Voice\nPlain.",
		};
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "/api/open-design/session") return Response.json({ token: "t" });
			return Response.json(body);
		}) as typeof fetch;
		try {
			expect(await getOdBrand("b1")).toEqual(body);
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe("plugin install stream", () => {
	const installFetch = (stream: string) => {
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "/api/open-design/session") return Response.json({ token: "t" });
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		return () => {
			globalThis.fetch = original;
		};
	};

	it("rejects when the stream ends without a terminal event", async () => {
		const restore = installFetch('event: progress\ndata: {"message":"cloning"}\n\n');
		try {
			await expect(installOdPlugin("github:o/r")).rejects.toThrow("ended before completion");
		} finally {
			restore();
		}
	});

	it("resolves a success event whose kind is carried in the payload", async () => {
		const restore = installFetch('event: message\ndata: {"kind":"success","plugin":{"id":"p2"}}\n\n');
		try {
			expect(await installOdPlugin("github:o/r")).toEqual({ id: "p2" });
		} finally {
			restore();
		}
	});

	it("resolves with the success payload", async () => {
		const restore = installFetch(
			'event: progress\ndata: {"message":"cloning"}\n\nevent: success\ndata: {"kind":"success","plugin":{"id":"p1"}}\n\n',
		);
		try {
			expect(await installOdPlugin("github:o/r")).toEqual({ id: "p1" });
		} finally {
			restore();
		}
	});
});

describe("daemon envelopes", () => {
	it("unwraps list and item envelopes and tolerates bare bodies", () => {
		expect(unwrapList<number>({ projects: [1, 2] }, "projects")).toEqual([1, 2]);
		expect(unwrapList<number>([3], "projects")).toEqual([3]);
		expect(() => unwrapList<number>({ error: { code: "X" } }, "projects")).toThrow("did not contain projects");
		expect(() => unwrapItem<{ id: string }>({ project: null }, "project")).toThrow("invalid project item");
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

	it("localizes the mint's expiry onto this browser's clock", () => {
		const now = 1_700_000_000_000;
		const ttl = 30 * 60_000;
		// Server clock lags 15 min: its 45 min looks like a fresh 30 min scope.
		expect(localizePreviewScope({ expiresAt: now + 45 * 60_000 }, now).expiresAt).toBe(now + ttl);
		// Server reports only 10 min left: keep the shorter, safe observation.
		expect(localizePreviewScope({ expiresAt: now + 10 * 60_000 }, now).expiresAt).toBe(now + 10 * 60_000);
		// Server clock leads 20 min: an already-expired stamp still gets a full lifetime.
		expect(localizePreviewScope({ expiresAt: now - 10 * 60_000 }, now).expiresAt).toBe(now + ttl);
		expect(localizePreviewScope({ expiresAt: Number.NaN }, now).expiresAt).toBe(now + ttl);
		// Other fields pass through untouched.
		expect(localizePreviewScope({ url: "x", expiresAt: now + 10 * 60_000 }, now)).toEqual({
			url: "x",
			expiresAt: now + 10 * 60_000,
		});
	});
});

describe("export format gating", () => {
	const image = file("hero.png", "image/png");
	const video = file("clip.mp4", "video/mp4");
	const doc = file("deck.pdf", "application/pdf");
	const page = file("index.html", "text/html");

	it("disables formats the selected file cannot produce, with a reason", () => {
		expect(exportFormatAvailability("image", image)).toEqual({ enabled: true, reason: "Export as Image" });
		expect(exportFormatAvailability("html", image)).toMatchObject({ enabled: false });
		expect(exportFormatAvailability("html", image).reason).toContain("image file");
		expect(exportFormatAvailability("mp4", video).enabled).toBe(true);
		expect(exportFormatAvailability("image", video).enabled).toBe(false);
		expect(exportFormatAvailability("pdf", doc).enabled).toBe(true);
		expect(exportFormatAvailability("pptx", doc)).toMatchObject({ enabled: false });
	});

	it("keeps MP4 available for a non-video selection, which exports the rendered video", () => {
		expect(exportFormatAvailability("mp4", page)).toEqual({
			enabled: true,
			reason: "Export the project's rendered .mp4",
		});
		expect(exportFormatAvailability("mp4", video).reason).toBe("Export clip.mp4 as MP4");
	});

	it("keeps ZIP available without a file and explains a missing file for other formats", () => {
		expect(exportFormatAvailability("zip", image).enabled).toBe(true);
		expect(exportFormatAvailability("zip", null)).toEqual({
			enabled: true,
			reason: "Export the whole project as ZIP",
		});
		expect(exportFormatAvailability("html", null)).toEqual({ enabled: false, reason: "Pick a file to export" });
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

	it("rejects non-finite, negative and fractional lengths instead of silently billing defaults", () => {
		expect(buildMediaGenerationBody({ ...draft, surface: "video", duration: "-2" }, true).error).toContain(
			"non-negative integer",
		);
		expect(buildMediaGenerationBody({ ...draft, surface: "video", duration: "1.5" }, true).error).toContain(
			"non-negative integer",
		);
		expect(buildMediaGenerationBody({ ...draft, duration: "Infinity" }, true).error).toContain(
			"non-negative integer",
		);
		expect(
			buildMediaGenerationBody({ surface: "audio", model: "vela/music", promptInfluence: "-0.1" }, true).error,
		).toContain("non-negative number");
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
	it("reads awaiting-input ids per conversation as well as per project", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			Response.json({
				runs: [],
				awaitingInputProjectIds: ["p1"],
				awaitingInputConversationIds: ["c1"],
			})) as typeof fetch;
		try {
			expect(await getOdRuns()).toEqual({
				runs: [],
				awaitingInputProjectIds: ["p1"],
				awaitingInputConversationIds: ["c1"],
			});
		} finally {
			globalThis.fetch = original;
		}
	});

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
	const agent = (payload: object) => ({ event: "agent", data: JSON.stringify(payload) });

	it("merges consecutive text deltas, drops tool input noise, keeps tool and error lines apart", () => {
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
		let log: RunLogEntry[] = [];
		for (const [index, line] of lines.entries()) log = appendRunLog(log, line, index);
		expect(log.map(entry => entry.line)).toEqual([
			{ kind: "text", text: "Hello" },
			{ kind: "tool", text: "write_file" },
			{ kind: "error", text: "quota" },
			{ kind: "end", text: "run failed" },
		]);
	});

	it("caps rendered lines, so an answer longer than the cap keeps its opening", () => {
		let log: RunLogEntry[] = [{ key: 0, line: { kind: "status", text: "started" } }];
		// One answer streamed as more deltas than the cap: as raw events the first
		// deltas would be dropped and the log would start mid-sentence.
		for (let index = 0; index < MAX_RUN_LOG_LINES + 10; index++) {
			log = appendRunLog(log, { kind: "text", text: index === 0 ? "Opening sentence. " : "more " }, index + 1);
		}
		expect(log).toHaveLength(2);
		expect(log[1]?.key).toBe(1);
		expect(log[1]?.line.text.startsWith("Opening sentence. ")).toBe(true);
	});

	it("drops whole lines from the front when the cap overflows", () => {
		let log: RunLogEntry[] = [];
		for (let index = 0; index < MAX_RUN_LOG_LINES + 1; index++) {
			log = appendRunLog(log, { kind: "status", text: `line ${index}` }, index);
		}
		expect(log).toHaveLength(MAX_RUN_LOG_LINES);
		expect(log[0]).toEqual({ key: 1, line: { kind: "status", text: "line 1" } });
	});
});

describe("routine schedule", () => {
	it("formats every schedule kind the daemon sends", () => {
		expect(formatRoutineSchedule({ kind: "daily", time: "09:00", timezone: "UTC" })).toBe("daily at 09:00 UTC");
		expect(formatRoutineSchedule({ kind: "hourly", minute: 5 })).toBe("hourly at :05");
		expect(formatRoutineSchedule({ kind: "weekdays", time: "08:30", timezone: "Europe/Berlin" })).toBe(
			"weekdays at 08:30 Europe/Berlin",
		);
		expect(formatRoutineSchedule({ kind: "weekly", time: "10:00", timezone: "UTC", weekday: 1 })).toBe(
			"weekly on Monday at 10:00 UTC",
		);
	});

	it("keeps an unknown shape readable and answers for a missing schedule", () => {
		expect(formatRoutineSchedule({ kind: "cron", expr: "* * * * *" })).toBe('{"kind":"cron","expr":"* * * * *"}');
		expect(formatRoutineSchedule("manual")).toBe("manual");
		expect(formatRoutineSchedule(null)).toBe("—");
	});
});
