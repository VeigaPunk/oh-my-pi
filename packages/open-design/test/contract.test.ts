import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { isStreamAction, OPEN_DESIGN_ROUTES, type OpenDesignAction, requiresProjectId } from "../src/contract";

const CONTRACT = readFileSync(new URL("../CONTRACT.md", import.meta.url), "utf8");

/** Capability routes that sit beside the route table and are not `OPEN_DESIGN_ROUTES` entries. */
const BESIDE_THE_TABLE: Record<string, true> = {
	"POST /projects/:id/preview-scope": true,
	"GET /preview/:scope/*path": true,
};

/** Every `METHOD /path` a reader can lift out of CONTRACT.md's proxy tables. */
function documentedRoutes(): Set<string> {
	const routes = new Set<string>();
	for (const match of CONTRACT.matchAll(/`(GET|POST|DELETE) (\/[^`]*)`/g)) {
		const [, method, path] = match;
		// The third column cites daemon routes, which are not proxy routes; prose may quote a query
		// (`GET /projects/:id?ensureDir=1`), which is a behaviour note rather than another route.
		if (method === undefined || path === undefined || path.startsWith("/api/") || path.includes("?")) continue;
		const label = `${method} ${path}`;
		if (BESIDE_THE_TABLE[label] === true) continue;
		routes.add(label);
	}
	return routes;
}

describe("proxy route table", () => {
	it("matches CONTRACT.md exactly: 55 routes, nothing documented is missing", () => {
		const implemented = new Set(Object.values(OPEN_DESIGN_ROUTES).map(route => `${route.method} ${route.path}`));
		expect(implemented.size).toBe(55);
		expect(Object.keys(OPEN_DESIGN_ROUTES).length).toBe(55);

		const documented = documentedRoutes();
		const missingFromDocs = [...implemented].filter(route => !documented.has(route)).sort();
		const missingFromCode = [...documented].filter(route => !implemented.has(route)).sort();
		expect({ missingFromDocs, missingFromCode }).toEqual({ missingFromDocs: [], missingFromCode: [] });
	});
});

describe("action classifiers", () => {
	it("isStreamAction covers exactly the two SSE actions", () => {
		const streaming = (Object.keys(OPEN_DESIGN_ROUTES) as OpenDesignAction[]).filter(isStreamAction);
		expect(streaming.sort()).toEqual(["installPlugin", "runEvents"]);
	});

	it("requiresProjectId covers exactly the three live-artifact actions", () => {
		const scoped = (Object.keys(OPEN_DESIGN_ROUTES) as OpenDesignAction[]).filter(requiresProjectId);
		expect(scoped.sort()).toEqual(["liveArtifactPreview", "liveArtifacts", "refreshLiveArtifact"]);
	});
});
