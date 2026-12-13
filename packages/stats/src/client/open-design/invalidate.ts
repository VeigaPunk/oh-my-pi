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

/**
 * Preview scopes are minted and kept in the stats-server process: a dashboard restart hands the
 * page a fresh write token, and every scope the old process minted is dead. This epoch advances
 * when a write proves the token stale, so a view holding a scope re-mints at once instead of
 * waiting for the 60 s expiry check (or for the iframe to fail).
 */
let previewEpoch = 0;
const previewListeners = new Set<() => void>();

/** Drop every held preview scope after the dashboard refused the page's write token as stale. */
export function clearOdPreviewScopes(): void {
	previewEpoch++;
	for (const listener of previewListeners) {
		try {
			listener();
		} catch {
			// One view's listener must not keep another view's dead scope on screen.
		}
	}
}

function subscribePreview(listener: () => void): () => void {
	previewListeners.add(listener);
	return () => previewListeners.delete(listener);
}

/** Current preview epoch; a held scope is only usable in the epoch that minted it. */
export function odPreviewScopeEpoch(): number {
	return previewEpoch;
}

/** Re-render (and re-mint) whenever the dashboard's write token proves a restart. */
export function useOdPreviewScopeEpoch(): number {
	return useSyncExternalStore(subscribePreview, odPreviewScopeEpoch);
}
