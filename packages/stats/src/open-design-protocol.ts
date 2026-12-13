/**
 * Header and path vocabulary shared by the stats dashboard server and the page it serves.
 *
 * The page cannot import `server.ts` — that would drag the dashboard, Bun and the SQLite layer into the
 * browser bundle — so these names used to exist twice: as exported constants on the server and as string
 * literals in `client/open-design/client.ts`. Renaming one side alone would have broken every Open Design
 * write at runtime only, because a wrong header is just a refusal. This module has one runtime import, the
 * browser-safe proxy prefix, so both sides compile to the same bytes.
 */
import { OPEN_DESIGN_PREFIX } from "@oh-my-pi/open-design/contract";

/**
 * Required on every spending/mutating POST. A custom header forces a CORS
 * preflight, which the dashboard never approves, so a hostile page cannot
 * trigger a paid judge run through a cross-site form or `fetch`.
 */
export const STATS_ACTION_HEADER = "X-Omp-Stats-Action";

/** Header a same-origin dashboard page must echo on Open Design writes; minted per serving process. */
export const OPEN_DESIGN_TOKEN_HEADER = "X-Omp-OpenDesign-Token";

/** Refusal signal for a write whose origin and action header are fine but whose write token is missing or stale. */
export const OPEN_DESIGN_TOKEN_STALE_HEADER = "X-Omp-OpenDesign-Token-Stale";

/** Route that hands the page its per-process write token. */
export const OPEN_DESIGN_SESSION_PATH = `${OPEN_DESIGN_PREFIX}/session`;
