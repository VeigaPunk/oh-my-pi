import { describe, expect, it } from "bun:test";
import type { OpenDesignRunEvent } from "../extension/panel/open-design-model";
import {
	appendRunLine,
	describeRunEvent,
	RUN_EVENT_LINE_LIMIT,
	type RunEventLine,
} from "../extension/panel/open-design-run-events";

function frame(event: string, payload: unknown): OpenDesignRunEvent {
	return { event, data: JSON.stringify(payload) };
}

function agent(payload: unknown): OpenDesignRunEvent {
	return frame("agent", payload);
}

function describeAll(events: readonly OpenDesignRunEvent[]): RunEventLine[] {
	return events.reduce<RunEventLine[]>((lines, event) => {
		const line = describeRunEvent(event);
		return line === null ? lines : appendRunLine(lines, line);
	}, []);
}

describe("describeRunEvent", () => {
	it("merges consecutive deltas per kind and never merges text with thinking", () => {
		const lines = describeAll([
			agent({ type: "text_delta", delta: "Hel" }),
			agent({ type: "text_delta", delta: "lo" }),
			agent({ type: "thinking_delta", delta: "plan" }),
			agent({ type: "thinking_delta", delta: "ning" }),
			agent({ type: "text_delta", delta: " again" }),
		]);

		expect(lines).toEqual([
			{ kind: "text", text: "Hello" },
			{ kind: "thinking", text: "planning" },
			{ kind: "text", text: " again" },
		]);
	});

	it("keeps the previous array untouched while merging", () => {
		const first: RunEventLine[] = [{ kind: "text", text: "a" }];

		const merged = appendRunLine(first, { kind: "text", text: "b" });

		expect(merged).toEqual([{ kind: "text", text: "ab" }]);
		expect(first).toEqual([{ kind: "text", text: "a" }]);
	});

	it("maps start, status, tool, artifact, title and raw frames to short lines", () => {
		expect(describeRunEvent(frame("start", { agentId: "amr", bin: "omp" }))).toEqual({
			kind: "status",
			text: "started · amr",
		});
		expect(describeRunEvent(frame("start", { bin: "omp" }))).toEqual({ kind: "status", text: "started" });
		expect(describeRunEvent(agent({ type: "status", label: "model", model: "claude-sonnet-4.5" }))).toEqual({
			kind: "status",
			text: "model claude-sonnet-4.5",
		});
		expect(describeRunEvent(agent({ type: "status", label: "streaming_text" }))).toEqual({
			kind: "status",
			text: "streaming text",
		});
		expect(describeRunEvent(agent({ type: "status" }))).toEqual({ kind: "status", text: "status" });
		expect(describeRunEvent(agent({ type: "tool_use", id: "t1", name: "write_file", input: {} }))).toEqual({
			kind: "tool",
			text: "write_file",
		});
		expect(describeRunEvent(agent({ type: "tool_use", id: "t2", input: {} }))).toEqual({
			kind: "tool",
			text: "tool",
		});
		expect(
			describeRunEvent(
				agent({ type: "live_artifact", action: "created", projectId: "p", artifactId: "a", title: "Hero" }),
			),
		).toEqual({ kind: "status", text: "artifact Hero" });
		expect(describeRunEvent(agent({ type: "artifact", source: "plain-stream", name: "index.html" }))).toEqual({
			kind: "status",
			text: "artifact index.html",
		});
		expect(describeRunEvent(agent({ type: "conversation_title", title: "Pricing page" }))).toEqual({
			kind: "status",
			text: "title: Pricing page",
		});
		expect(describeRunEvent(agent({ type: "raw", line: "unparsed stdout" }))).toEqual({
			kind: "other",
			text: "unparsed stdout",
		});
	});

	it("drops successful tool results and clips failed ones to 400 characters", () => {
		expect(describeRunEvent(agent({ type: "tool_result", toolUseId: "t", content: "ok" }))).toBeNull();
		expect(describeRunEvent(agent({ type: "tool_result", toolUseId: "t", content: "bad", isError: true }))).toEqual({
			kind: "error",
			text: "bad",
		});

		const clipped = describeRunEvent(
			agent({ type: "tool_result", toolUseId: "t", content: "x".repeat(900), isError: true }),
		);
		expect(clipped?.kind).toBe("error");
		expect(clipped?.text.length).toBe(400);
		expect(clipped?.text.endsWith("…")).toBe(true);
		expect(describeRunEvent(agent({ type: "tool_result", isError: true }))).toEqual({
			kind: "error",
			text: "tool failed",
		});
	});

	it("spells out pipeline stages with stageId, iteration and failure reason", () => {
		expect(
			describeRunEvent(
				frame("pipeline_stage_started", { kind: "pipeline_stage_started", stageId: "polish", iteration: 0 }),
			),
		).toEqual({ kind: "status", text: "stage polish started · iteration 0" });
		expect(
			describeRunEvent(
				frame("pipeline_stage_completed", {
					kind: "pipeline_stage_completed",
					stageId: "polish",
					iteration: 0,
					converged: true,
				}),
			),
		).toEqual({ kind: "status", text: "stage polish completed · iteration 0" });
		expect(
			describeRunEvent(
				frame("pipeline_stage_failed", {
					kind: "pipeline_stage_failed",
					stageId: "polish",
					iteration: 1,
					message: "critique timed out",
				}),
			),
		).toEqual({ kind: "error", text: "stage polish failed · iteration 1: critique timed out" });
		expect(
			describeRunEvent(
				frame("pipeline_stage_failed", { runId: "r", snapshotId: "s", message: "pipeline exploded" }),
			),
		).toEqual({ kind: "error", text: "pipeline failed: pipeline exploded" });
	});

	it("maps error, end, stdout and stderr frames, falling back to plain text data", () => {
		expect(describeRunEvent(frame("error", { message: "quota exhausted" }))).toEqual({
			kind: "error",
			text: "quota exhausted",
		});
		expect(describeRunEvent({ event: "error", data: "daemon closed the stream" })).toEqual({
			kind: "error",
			text: "daemon closed the stream",
		});
		expect(describeRunEvent(frame("end", { code: 0, status: "succeeded" }))).toEqual({
			kind: "end",
			text: "run succeeded",
		});
		expect(describeRunEvent(frame("end", { code: null }))).toEqual({ kind: "end", text: "run finished" });
		expect(describeRunEvent(frame("stdout", { chunk: "line one\nline two" }))).toEqual({
			kind: "other",
			text: "line one line two",
		});
		expect(describeRunEvent(frame("stderr", { chunk: "warning" }))).toEqual({ kind: "error", text: "warning" });

		const long = describeRunEvent(frame("stdout", { chunk: "x".repeat(2_500) }));
		expect(long?.kind).toBe("other");
		expect(long?.text.length).toBe(2_000);
		expect(long?.text.endsWith("…")).toBe(true);
	});

	it("renders diagnostics as human rows", () => {
		expect(
			describeRunEvent(frame("diagnostic", { type: "browser_use_unavailable", message: "Browser use is off" })),
		).toEqual({ kind: "other", text: "diagnostic: Browser use is off" });
		expect(describeRunEvent(frame("diagnostic", { type: "strategy_production_transport" }))).toEqual({
			kind: "other",
			text: "diagnostic: strategy_production_transport",
		});
	});

	it("omits high-frequency noise, unknown frames, invalid JSON agents and empty text", () => {
		expect(describeRunEvent(agent({ type: "tool_input_delta", id: "t", name: "write_file", delta: "{" }))).toBeNull();
		expect(describeRunEvent(agent({ type: "status", label: "tool_call_started" }))).toBeNull();
		expect(describeRunEvent(agent({ type: "text_delta", delta: "" }))).toBeNull();
		expect(describeRunEvent(agent({ type: "thinking_delta" }))).toBeNull();
		expect(describeRunEvent(agent({ type: "usage", usage: { input_tokens: 1 } }))).toBeNull();
		expect(describeRunEvent(agent({ type: "mystery", payload: {} }))).toBeNull();
		expect(describeRunEvent({ event: "heartbeat", data: '{"n":1}' })).toBeNull();
		expect(describeRunEvent(frame("stdout", { chunk: "" }))).toBeNull();
		expect(describeRunEvent(frame("error", { message: "" }))).toBeNull();
		expect(describeRunEvent(frame("diagnostic", { type: "" }))).toBeNull();
		expect(describeRunEvent({ event: "agent", data: "" })).toBeNull();
		expect(describeRunEvent({ event: "agent", data: "plain text" })).toEqual({ kind: "other", text: "plain text" });
		expect(describeRunEvent({ event: "stdout", data: "plain stdout" })).toEqual({
			kind: "other",
			text: "plain stdout",
		});
	});
});

describe("appendRunLine", () => {
	it("keeps the newest rows within the 500-row limit", () => {
		let lines: RunEventLine[] = [];
		for (let index = 0; index <= RUN_EVENT_LINE_LIMIT; index++) {
			lines = appendRunLine(lines, { kind: "status", text: `row ${index}` });
		}

		expect(lines.length).toBe(RUN_EVENT_LINE_LIMIT);
		expect(lines[0]?.text).toBe("row 1");
		expect(lines.at(-1)?.text).toBe("row 500");
	});
});
