/**
 * Readable rows for the Open Design run log. The panel receives raw SSE frames
 * (`{ event, data }`) and this module turns each one into at most a single log
 * line, folding consecutive text (or thinking) deltas into one paragraph.
 * Pure and DOM-free, so the mapping is unit-testable without the panel.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { OpenDesignRunEvent } from "./open-design-model";

export type RunEventLineKind = "text" | "thinking" | "tool" | "status" | "error" | "end" | "other";

/** One rendered row of the run log. */
export interface RunEventLine {
	kind: RunEventLineKind;
	/** Human text; `describeRunEvent` never returns an empty one. */
	text: string;
	/** Stable display identity, assigned by the panel; merged deltas keep their row's identity. */
	sequence?: number;
}

/** Rows the panel keeps while a run streams; older rows fall off the top. */
export const RUN_EVENT_LINE_LIMIT = 500;

/** A failed tool result is one log row; its output is clipped to this many characters. */
const TOOL_ERROR_LIMIT = 400;
/** Stdout/stderr are folded to one row, so a runaway chunk is clipped here. */
const CHUNK_LIMIT = 2_000;
/** Every other one-row line keeps at most this many characters. */
const LINE_LIMIT = 2_000;
/** A merged text/thinking paragraph never grows without bound. */
export const RUN_EVENT_MERGED_LINE_LIMIT = 16_000;
/** Raw frames retained by the panel use the same display bound as other one-line events. */
export const RUN_EVENT_RAW_DATA_LIMIT = LINE_LIMIT;

type JsonRecord = Record<string, unknown>;

/** Raw SSE data is JSON in practice; anything else is displayed as plain text. */
function parsePayload(data: string): unknown {
	if (data.trim() === "") return null;
	try {
		return JSON.parse(data);
	} catch {
		return data;
	}
}

/** A non-empty string field, so empty daemon strings never become blank rows. */
function stringField(record: JsonRecord, ...keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") return value;
	}
	return undefined;
}

/** A string field as-is: streaming deltas may be whitespace that joins words. */
function plainField(record: JsonRecord, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function numberField(record: JsonRecord, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordString(record: JsonRecord | null, ...keys: readonly string[]): string | undefined {
	return record === null ? undefined : stringField(record, ...keys);
}

function payloadText(payload: unknown, data: string): string {
	return typeof payload === "string" ? payload : data;
}

/** Collapse whitespace so each row stays one visual line, then clip to `limit`. */
function oneLine(text: string, limit = LINE_LIMIT): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

function makeLine(kind: RunEventLineKind, text: string): RunEventLine | null {
	return text === "" ? null : { kind, text };
}

function stageLine(record: JsonRecord, verb: string): string {
	const id = stringField(record, "stageId");
	const iteration = numberField(record, "iteration");
	const head = id === undefined ? `stage ${verb}` : `stage ${id} ${verb}`;
	return iteration === undefined ? head : `${head} · iteration ${iteration}`;
}

function describeAgentPayload(record: JsonRecord): RunEventLine | null {
	const type = stringField(record, "type");
	switch (type) {
		case "text_delta":
			return makeLine("text", plainField(record, "delta") ?? "");
		case "thinking_delta":
			return makeLine("thinking", plainField(record, "delta") ?? "");
		case "status": {
			const label = stringField(record, "label");
			if (label === undefined) return makeLine("status", "status");
			// ACP tool-call bookkeeping repeats what the `tool_use` rows already say.
			if (label.startsWith("tool_call")) return null;
			if (label === "model") {
				const model = stringField(record, "model");
				return makeLine("status", model === undefined ? "model" : `model ${model}`);
			}
			return makeLine("status", oneLine(label.replaceAll("_", " ")));
		}
		case "tool_use":
			return makeLine("tool", stringField(record, "name") ?? "tool");
		case "tool_result":
			if (record.isError !== true) return null;
			return makeLine("error", oneLine(stringField(record, "content") ?? "tool failed", TOOL_ERROR_LIMIT));
		case "artifact":
		case "live_artifact": {
			const label =
				stringField(record, "title") ??
				stringField(record, "name") ??
				stringField(record, "identifier") ??
				stringField(record, "path") ??
				stringField(record, "artifactId");
			return makeLine("status", label === undefined ? "artifact" : `artifact ${oneLine(label)}`);
		}
		case "conversation_title": {
			const title = stringField(record, "title");
			return title === undefined ? null : makeLine("status", `title: ${oneLine(title)}`);
		}
		case "raw":
			return makeLine("other", oneLine(plainField(record, "line") ?? ""));
		default:
			// Tool-input deltas, token counters, usage and the rest of the frames
			// the panel's status card already summarizes stay out of the log.
			return null;
	}
}

/** Condense one SSE frame into a log row, or `null` when it adds nothing. */
export function describeRunEvent(event: OpenDesignRunEvent): RunEventLine | null {
	const payload = parsePayload(event.data);
	const record = isRecord(payload) ? payload : null;
	switch (event.event) {
		case "start": {
			const agentId = recordString(record, "agentId");
			return makeLine("status", agentId === undefined ? "started" : `started · ${agentId}`);
		}
		case "end": {
			const status = recordString(record, "status");
			return makeLine("end", `run ${status ?? "finished"}`);
		}
		case "error": {
			const message = record === null ? undefined : (plainField(record, "message") ?? plainField(record, "error"));
			return makeLine("error", oneLine(message ?? payloadText(payload, event.data)));
		}
		case "stdout":
		case "stderr": {
			const chunk = record === null ? payloadText(payload, event.data) : (plainField(record, "chunk") ?? "");
			const kind = event.event === "stderr" ? "error" : "other";
			return makeLine(kind, oneLine(chunk, CHUNK_LIMIT));
		}
		case "agent":
			return record === null
				? makeLine("other", oneLine(payloadText(payload, event.data)))
				: describeAgentPayload(record);
		case "pipeline_stage_started":
			return makeLine("status", record === null ? "stage started" : stageLine(record, "started"));
		case "pipeline_stage_completed":
			return makeLine("status", record === null ? "stage completed" : stageLine(record, "completed"));
		case "pipeline_stage_failed": {
			const message = recordString(record, "message", "error");
			const id = recordString(record, "stageId");
			const iteration = record === null ? undefined : numberField(record, "iteration");
			const head = id === undefined ? "pipeline failed" : `stage ${id} failed`;
			const suffix = iteration === undefined ? "" : ` · iteration ${iteration}`;
			return makeLine("error", oneLine(`${head}${suffix}${message === undefined ? "" : `: ${message}`}`));
		}
		case "diagnostic": {
			const message =
				record === null ? payloadText(payload, event.data) : recordString(record, "message", "detail", "type");
			if (message === undefined || message.trim() === "") return null;
			return makeLine("other", oneLine(`diagnostic: ${message}`));
		}
		default:
			return null;
	}
}

/** Append one row, merging it into the previous text/thinking paragraph. */
export function appendRunLine(lines: readonly RunEventLine[], line: RunEventLine): RunEventLine[] {
	const last = lines.at(-1);
	if (last !== undefined && last.kind === line.kind && (line.kind === "text" || line.kind === "thinking")) {
		const available = RUN_EVENT_MERGED_LINE_LIMIT - last.text.length;
		if (available <= 0) return [...lines];
		const addition = line.text.length <= available ? line.text : `${line.text.slice(0, available - 1)}…`;
		return [
			...lines.slice(0, -1),
			{
				kind: line.kind,
				text: last.text + addition,
				...(last.sequence === undefined ? {} : { sequence: last.sequence }),
			},
		];
	}
	const merged = [...lines, line];
	return merged.length <= RUN_EVENT_LINE_LIMIT ? merged : merged.slice(merged.length - RUN_EVENT_LINE_LIMIT);
}
