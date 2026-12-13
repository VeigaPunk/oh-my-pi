/**
 * Picks waiting on a tab's overlay, by pick id. A pick ends when the user picks or presses Esc, and a renderer that
 * freezes mid-pick never answers at all — so a cancel has to be able to end the wait locally instead of queueing
 * behind a message that will not come back.
 */
const waiting = new Map<string, () => void>();

/** Register a pick that `cancelPick` can end early; returns the unregister function. */
export function trackPick(pickId: string, cancel: () => void): () => void {
	waiting.set(pickId, cancel);
	return () => {
		// A later pick with the same id owns the entry now; leave it alone.
		if (waiting.get(pickId) === cancel) waiting.delete(pickId);
	};
}

/** End the pick locally; false when no picker is waiting under that id. */
export function cancelPick(pickId: string): boolean {
	const cancel = waiting.get(pickId);
	if (cancel === undefined) return false;
	cancel();
	return true;
}
