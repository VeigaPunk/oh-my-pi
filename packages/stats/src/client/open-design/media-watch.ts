/**
 * Polling one media task. The daemon's wait route is a delta long-poll: each
 * call returns progress since `body.since` and the cursor for the next call.
 * Stopping this loop never cancels provider work, and a failed poll is never
 * retried automatically.
 */

import type {
	MediaTaskStatus,
	ProjectMediaTaskError,
	ProjectMediaTaskFile,
	WaitMediaTaskRequest,
	WaitMediaTaskResponse,
} from "./types";

/** The daemon clamps `timeoutMs` to this ceiling. */
export const MEDIA_WAIT_TIMEOUT_MS = 25_000;

export type MediaTaskWaiter = (
	taskId: string,
	body: WaitMediaTaskRequest,
	signal: AbortSignal,
) => Promise<WaitMediaTaskResponse>;

/** A task in this state stops changing; polling ends. */
export function isMediaTaskTerminal(status: MediaTaskStatus | string): boolean {
	return status === "done" || status === "failed" || status === "interrupted";
}

/** The next long-poll body: continue from the previous `nextSince` cursor. */
export function nextMediaWaitBody(
	since: number,
	timeoutMs = MEDIA_WAIT_TIMEOUT_MS,
): Required<Pick<WaitMediaTaskRequest, "since" | "timeoutMs">> {
	return {
		since: Math.max(0, Math.trunc(since)),
		timeoutMs: Math.max(0, Math.min(MEDIA_WAIT_TIMEOUT_MS, Math.trunc(timeoutMs))),
	};
}

/** Progress and result accumulated for one watched task. */
export interface MediaWatchState {
	taskId: string;
	status: MediaTaskStatus;
	progress: string[];
	nextSince: number;
	file: ProjectMediaTaskFile | null;
	error: ProjectMediaTaskError | null;
	watching: boolean;
}

/** Append one delta snapshot; a terminal snapshot clears `watching`. */
export function applyMediaSnapshot<T extends MediaWatchState>(state: T, snapshot: WaitMediaTaskResponse): T {
	const terminal = isMediaTaskTerminal(snapshot.status);
	const file = snapshot.status === "done" ? (snapshot.file ?? null) : state.file;
	const error =
		snapshot.status === "failed" || snapshot.status === "interrupted" ? (snapshot.error ?? state.error) : state.error;
	return {
		...state,
		status: snapshot.status,
		progress: snapshot.progress.length > 0 ? [...state.progress, ...snapshot.progress] : state.progress,
		nextSince: snapshot.nextSince,
		file,
		error,
		watching: !terminal,
	};
}

export interface MediaWatchOptions {
	taskId: string;
	/** Stop watching; the provider keeps working. */
	signal: AbortSignal;
	wait: MediaTaskWaiter;
	onSnapshot?: (snapshot: WaitMediaTaskResponse) => void;
	initialSince?: number;
	timeoutMs?: number;
}

/**
 * Long-poll one task until it reaches a terminal status or `signal` aborts.
 * Returns the terminal snapshot, or `null` when aborted. A rejected `wait`
 * propagates to the caller: no poll is ever retried here.
 */
export async function runMediaWatch(options: MediaWatchOptions): Promise<WaitMediaTaskResponse | null> {
	const { taskId, signal, wait, onSnapshot } = options;
	let since = options.initialSince ?? 0;
	while (!signal.aborted) {
		const snapshot = await wait(taskId, nextMediaWaitBody(since, options.timeoutMs), signal);
		if (signal.aborted) return null;
		onSnapshot?.(snapshot);
		since = snapshot.nextSince;
		if (isMediaTaskTerminal(snapshot.status)) return snapshot;
	}
	return null;
}
