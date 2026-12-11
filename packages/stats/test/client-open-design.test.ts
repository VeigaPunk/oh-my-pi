import { describe, expect, it } from "bun:test";
import { filenameFromDisposition, unwrapItem, unwrapList } from "../src/client/open-design/api";
import {
	buildOdPath,
	describeRunEvent,
	mergeRunLines,
	parseOdPath,
	pickEntryFile,
	safeCssColor,
	toMillis,
} from "../src/client/open-design/model";
import type { OdProjectFile } from "../src/client/open-design/types";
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
