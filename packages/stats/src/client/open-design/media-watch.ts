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
const MEDIA_PROGRESS_LIMIT = 200;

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
		progress:
			snapshot.progress.length > 0
				? [...state.progress, ...snapshot.progress].slice(-MEDIA_PROGRESS_LIMIT)
				: state.progress,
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
		let snapshot: WaitMediaTaskResponse;
		try {
			snapshot = await wait(taskId, nextMediaWaitBody(since, options.timeoutMs), signal);
		} catch (error) {
			if (signal.aborted) return null;
			throw error;
		}
		onSnapshot?.(snapshot);
		if (signal.aborted) return null;
		since = snapshot.nextSince;
		if (isMediaTaskTerminal(snapshot.status)) return snapshot;
		if ((options.timeoutMs ?? MEDIA_WAIT_TIMEOUT_MS) <= 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			const timer = setTimeout(resolve, 250);
			const abort = () => {
				clearTimeout(timer);
				resolve();
			};
			signal.addEventListener("abort", abort, { once: true });
			await promise;
			signal.removeEventListener("abort", abort);
		}
	}
	return null;
}
