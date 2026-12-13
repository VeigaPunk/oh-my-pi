import { useCallback, useEffect, useRef, useState } from "react";
import { type DashboardSection, SECTIONS } from "../app/nav";
import type { TimeRange } from "../types";
import { TIME_RANGES } from "./range";

export interface HashRoute {
	section: DashboardSection;
	range: TimeRange;
	/** Deep-linked trace session file (traces only). */
	session: string | null;
	/** Open Design sub-location, `<tab>[/<id>]` (open-design only). */
	od: string | null;
}

export function parseHash(hash: string): HashRoute {
	const [pathPart, queryPart] = hash.replace(/^#\/?/, "").split("?");
	const section = (SECTIONS as readonly string[]).includes(pathPart) ? (pathPart as DashboardSection) : "overview";
	const params = new URLSearchParams(queryPart ?? "");
	const rangeParam = params.get("range");
	const range = (TIME_RANGES as readonly string[]).includes(rangeParam ?? "") ? (rangeParam as TimeRange) : "24h";
	return { section, range, session: params.get("s"), od: params.get("od") };
}

export function buildHash({ section, range, session, od }: HashRoute): string {
	const sessionPart = session ? `&s=${encodeURIComponent(session)}` : "";
	const odPart = od ? `&od=${encodeURIComponent(od)}` : "";
	return `#/${section}?range=${range}${sessionPart}${odPart}`;
}

/**
 * Dashboard location in the URL hash (`#/models?range=7d`). Setters update
 * state synchronously and push a history entry, so the UI never waits on the
 * `hashchange` round trip.
 */
export function useHashRoute() {
	const [route, setRoute] = useState(() => parseHash(window.location.hash));
	// The Open Design page stays mounted (hidden) while another page is shown. Its
	// sub-location leaves the URL with it, but the hidden page keeps rendering the
	// last one — so its views (and a running media watch) are paused, not torn
	// down — and coming back restores it.
	const heldOd = useRef(route.od);
	if (route.section === "open-design") heldOd.current = route.od;

	useEffect(() => {
		const onHashChange = () => setRoute(parseHash(window.location.hash));
		window.addEventListener("hashchange", onHashChange);
		window.addEventListener("popstate", onHashChange);
		// Canonicalize a missing/partial hash without adding a history entry.
		const canonical = buildHash(parseHash(window.location.hash));
		if (window.location.hash !== canonical) history.replaceState(null, "", canonical);
		return () => {
			window.removeEventListener("hashchange", onHashChange);
			window.removeEventListener("popstate", onHashChange);
		};
	}, []);

	const navigate = useCallback((next: HashRoute, replace = false) => {
		setRoute(next);
		const hash = buildHash(next);
		if (window.location.hash === hash) return;
		if (replace) history.replaceState(null, "", hash);
		else history.pushState(null, "", hash);
	}, []);

	const setSection = useCallback(
		(section: DashboardSection) =>
			// The deep-linked session only applies to the traces view.
			navigate({
				...route,
				section,
				session: section === "traces" ? route.session : null,
				od: section === "open-design" ? heldOd.current : null,
			}),
		[route, navigate],
	);
	const setOd = useCallback(
		(od: string | null, replace = false) => navigate({ ...route, od }, replace),
		[route, navigate],
	);
	const setRange = useCallback((range: TimeRange) => navigate({ ...route, range }), [route, navigate]);
	const setSession = useCallback((session: string | null) => navigate({ ...route, session }), [route, navigate]);

	/** `od` is the Open Design sub-location to render: the URL's, or the held one while another page is shown. */
	return { ...route, od: heldOd.current, setSection, setRange, setSession, setOd };
}
