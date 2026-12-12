/**
 * Timing of the panel's preview-scope renewal. A scope URL is a capability the relay revokes when it expires, so the
 * iframe must be pointed at a fresh one before that; the delay is computed from when the scope was received, never
 * from the local clock's idea of the relay's `expiresAt`.
 */
import { PREVIEW_SCOPE_TTL_MS } from "@oh-my-pi/open-design/contract";

/** Renew this long before a scope stops authorizing, so the reload happens while the old one still works. */
const RENEW_MARGIN_MS = 60_000;

/** Never renew in less than this: a scope that looks already dead (a clock far ahead) must not become a mint loop. */
const MIN_RENEW_DELAY_MS = 30_000;

/**
 * Milliseconds after which the panel should re-mint a scope received at `receivedAt` (epoch ms, the panel's clock)
 * that the relay says expires at `expiresAt` (epoch ms, the relay's clock).
 *
 * The two clocks need not agree. A scope lives {@link PREVIEW_SCOPE_TTL_MS} from the moment the relay minted it, so
 * that span is the longest it can be trusted; a shorter `expiresAt - receivedAt` span (a clock running ahead) is
 * believed as well. The margin is subtracted, and the floor keeps a wildly skewed clock from turning into a
 * once-per-second mint loop.
 */
export function previewRemintDelayMs(expiresAt: number, receivedAt: number): number {
	const observedLifetime = expiresAt - receivedAt;
	// A relay clock behind the panel's says a fresh scope is already expired. Trust the known server TTL instead
	// of turning that clock skew into a permanent 30-second mint/reload loop.
	if (observedLifetime <= RENEW_MARGIN_MS) return PREVIEW_SCOPE_TTL_MS - RENEW_MARGIN_MS;
	const lifetime = Math.min(observedLifetime, PREVIEW_SCOPE_TTL_MS);
	return Math.max(MIN_RENEW_DELAY_MS, lifetime - RENEW_MARGIN_MS);
}
