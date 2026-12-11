import { describe, expect, it } from "bun:test";
import { createOdSessionStore, createOdTokenFetch } from "../src/client/open-design/client";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A page's write client: session store + token-carrying fetch, no globals. */
function page(fetchImpl: Fetch) {
	return createOdTokenFetch(fetchImpl, createOdSessionStore(fetchImpl));
}

describe("Open Design write token", () => {
	it("recovers from a stats-server restart without a reload", async () => {
		// The dashboard mints a new token per server process; the page still holds the old one.
		let issued = "first-process";
		const sent: (string | null)[] = [];
		const fetchImpl: Fetch = async (input, init) => {
			const token = new Headers(init?.headers).get("X-Omp-OpenDesign-Token");
			if (input === "/api/open-design/session") return Response.json({ token: issued });
			sent.push(token);
			return token === "second-process"
				? Response.json({ ok: true })
				: Response.json(
						{ error: { code: "FORBIDDEN", message: "Open Design writes require host authorization" } },
						{ status: 403 },
					);
		};
		const post = page(fetchImpl);

		expect((await post("/api/open-design/projects/1/duplicate", { method: "POST" })).status).toBe(403);
		issued = "second-process";
		expect((await post("/api/open-design/projects/1/duplicate", { method: "POST" })).status).toBe(200);
		// Stale token, then stale token again for the previous request's retry, then the fresh one.
		expect(sent).toEqual(["first-process", "first-process", "second-process"]);
	});

	it("retries exactly once when the fresh token is also refused, then clears it", async () => {
		const sent: (string | null)[] = [];
		const sessions: string[] = [];
		const fetchImpl: Fetch = async (input, init) => {
			if (input === "/api/open-design/session") {
				const token = `token-${sessions.length}`;
				sessions.push(token);
				return Response.json({ token });
			}
			sent.push(new Headers(init?.headers).get("X-Omp-OpenDesign-Token"));
			return Response.json({ error: { code: "FORBIDDEN", message: "nope" } }, { status: 403 });
		};
		const post = page(fetchImpl);

		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(403);
		expect(sent).toEqual(["token-0", "token-1"]);
		expect(sessions.length).toBe(2);

		// The refusal cleared the token, so the next write asks for a new one.
		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(403);
		expect(sent).toEqual(["token-0", "token-1", "token-2", "token-3"]);
	});

	it("keeps reads header-free and never retries them", async () => {
		const seen: Headers[] = [];
		const fetchImpl: Fetch = async (_input, init) => {
			seen.push(new Headers(init?.headers));
			return Response.json({ projects: [] });
		};

		expect((await page(fetchImpl)("/api/open-design/projects")).status).toBe(200);
		expect(seen.length).toBe(1);
		expect(seen[0].get("X-Omp-OpenDesign-Token")).toBeNull();
		expect(seen[0].get("X-Omp-Stats-Action")).toBeNull();
	});

	it("surfaces the refusal when a fresh token cannot be fetched", async () => {
		let sessionCalls = 0;
		const fetchImpl: Fetch = async input => {
			if (input === "/api/open-design/session") {
				sessionCalls++;
				return sessionCalls === 1
					? Response.json({ token: "stale" })
					: new Response("loopback only", { status: 403 });
			}
			return new Response("forbidden", { status: 403 });
		};

		const res = await page(fetchImpl)("/api/open-design/projects", { method: "DELETE" });
		expect(res.status).toBe(403);
		expect(await res.text()).toBe("forbidden");
		expect(sessionCalls).toBe(2);
	});
});
