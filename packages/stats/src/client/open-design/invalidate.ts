import { useSyncExternalStore } from "react";

/**
 * Open Design data does not follow the stats live version (it lives in the OD
 * daemon), so writes bump this counter instead. Queries put it in their key,
 * which makes the next render refetch every Open Design read.
 */
let generation = 0;
const listeners = new Set<() => void>();

export function invalidateOdQueries(): void {
	generation++;
	for (const listener of listeners) {
		try {
			listener();
		} catch {
			// One view's listener must not leave every other view stale.
		}
	}
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Current invalidation generation; include it in every Open Design query key. */
export function useOdGeneration(): number {
	return useSyncExternalStore(subscribe, () => generation);
}
