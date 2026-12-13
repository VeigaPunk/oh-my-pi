import { expect, test } from "bun:test";
import { OUTCOME_UNKNOWN_HINT, type OpenDesignToolDetails } from "@oh-my-pi/open-design/contract";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/open-design";
import {
	type OpenDesignArgs,
	type OpenDesignTerm,
	openDesignActionLabel,
	openDesignPresenter,
} from "../../../src/ui/tools/open-design";
import { bodyNodes, toolNode } from "./presenter-corpus";

const settled = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

function resultView(
	details: OpenDesignToolDetails,
	{ expanded = false, args = {} }: { expanded?: boolean; args?: OpenDesignArgs } = {},
) {
	return openDesignPresenter.result?.(
		{ content: [{ type: "text", text: details.summary ?? "details" }], details },
		{ ...settled, expanded },
		args,
	);
}

function paintedRows(
	details: OpenDesignToolDetails,
	{ expanded = false, isError = false }: { expanded?: boolean; isError?: boolean } = {},
) {
	return createRoot(dispose => {
		try {
			const state = { ...settled, expanded };
			const view = resultView(details, { expanded });
			const node = toolNode("open_design", view, bodyNodes(view?.body), isError ? "error" : "done", state);
			return paintNode(staticEnvironment(currentTheme()), node, 100).rows.map(row => Bun.stripANSI(row));
		} finally {
			dispose();
		}
	});
}

test("the action label never forwards terminal escape sequences", () => {
	const label = openDesignActionLabel("evil\u001b]8;;https://example.com\u0007Action");
	expect(label).not.toContain("\u001b");
	expect(label).not.toContain("\u0007");
});

test("a pending call is waiting, not partial", () => {
	const view = openDesignPresenter.call?.(
		{ action: "waitRun", id: "run_1" },
		{ expanded: false, isPartial: true, argsComplete: true, executionStarted: true },
	);
	expect(view?.head?.note).toBeUndefined();
});

test("the project card uses fileCount rather than the capped files array", () => {
	const details = {
		kind: "project",
		project: { id: "p1", name: "Big project" },
		files: [{ name: "index.html", kind: "file", bytes: 128 }],
		fileCount: 120,
	} as unknown as OpenDesignToolDetails;
	const term = resultView(details, { args: { action: "project", id: "p1" } })?.term as OpenDesignTerm;
	expect(term.facts).toContain("120 files");
	expect(term.total).toBe(120);
	expect(term.rows?.at(-1)?.label).toBe("… 119 more");
});

test("expanded rows retain the presenter disclosure without a miscounted second marker", () => {
	const details = {
		kind: "project",
		project: { id: "p1", name: "Many files" },
		files: Array.from({ length: 20 }, (_, index) => ({ name: `file-${index + 1}.html` })),
		fileCount: 20,
	} as unknown as OpenDesignToolDetails;
	const collapsed = paintedRows(details).join("\n");
	const expanded = paintedRows(details, { expanded: true }).join("\n");
	expect(collapsed).toContain("… 12 more");
	expect(expanded).toContain("… 8 more");
	expect(expanded).not.toContain("… 1 more");
});

test("offline status paints the warning glyph", () => {
	const details = {
		kind: "status",
		status: { reachable: false, daemonUrl: "http://127.0.0.1:7456" },
	} as unknown as OpenDesignToolDetails;
	const view = resultView(details, { args: { action: "status" } });
	expect(view?.tone).toBe("warning");
	const rows = paintedRows(details).join("\n");
	expect(rows).toContain(currentTheme().symbols.symbol("status.warning"));
});

test("failed media tasks keep their file rows below the standalone error", () => {
	const details = {
		kind: "mediaTask",
		task: {
			taskId: "task_1",
			status: "failed",
			nextSince: 1,
			error: { message: "provider failed" },
			file: { name: "poster.png", mime: "image/png", size: 128 },
			progress: [],
		},
	} as unknown as OpenDesignToolDetails;
	const rows = paintedRows(details, { isError: true }).join("\n");
	expect(rows).toContain("Error: provider failed");
	expect(rows).toContain("poster.png");
});

test("a timed-out write renders the unknown-outcome hint", () => {
	const details = {
		kind: "error",
		code: "TIMEOUT",
		message: "Open Design request was aborted",
		outcomeUnknown: true,
	} as unknown as OpenDesignToolDetails;
	const term = resultView(details, { args: { action: "createProject" } })?.term as OpenDesignTerm;
	expect(term.error).toContain(OUTCOME_UNKNOWN_HINT);
	// standaloneErrorRows wraps at 100 columns; join(" ") inverts the wrap.
	expect(paintedRows(details, { isError: true }).join(" ")).toContain(OUTCOME_UNKNOWN_HINT);

	const plain = { ...details, outcomeUnknown: undefined } as unknown as OpenDesignToolDetails;
	const plainTerm = resultView(plain, { args: { action: "createProject" } })?.term as OpenDesignTerm;
	expect(plainTerm.error).toBe("Open Design request was aborted");
	expect(paintedRows(plain, { isError: true }).join(" ")).not.toContain("Outcome unknown");
});
