import { describe, expect, it } from "bun:test";
import { OPEN_DESIGN_SESSION_PATH, OPEN_DESIGN_TOKEN_HEADER, STATS_ACTION_HEADER } from "../src/open-design-protocol";
import { createOdSessionStore, createOdTokenFetch } from "../src/client/open-design/client";
import { odPreviewScopeEpoch } from "../src/client/open-design/invalidate";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The dashboard marks its own stale-token refusal; a daemon 403 has no such header. */
const STALE = { "X-Omp-OpenDesign-Token-Stale": "1" };

/** A page's write client: session store + token-carrying fetch, no globals. */
function page(fetchImpl: Fetch, onToken?: (obtained: boolean) => void) {
	return createOdTokenFetch(fetchImpl, createOdSessionStore(fetchImpl), onToken);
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
						{ status: 403, headers: STALE },
					);
		};
		const post = page(fetchImpl);

		expect((await post("/api/open-design/projects/1/duplicate", { method: "POST" })).status).toBe(403);
		issued = "second-process";
		expect((await post("/api/open-design/projects/1/duplicate", { method: "POST" })).status).toBe(200);
		// Stale token, then stale token again for the previous request's retry, then the fresh one.
		expect(sent).toEqual(["first-process", "first-process", "second-process"]);
	});

	it("bumps the preview-scope epoch only when the dashboard's token is stale", async () => {
		// Scopes are minted by the stats-server process: only the dashboard's own
		// stale-token answer proves the process that minted them is gone.
		let issued = "first-process";
		const restarted: (string | null)[] = [];
		const restartedFetch: Fetch = async (input, init) => {
			if (input === OPEN_DESIGN_SESSION_PATH) return Response.json({ token: issued });
			const token = new Headers(init?.headers).get(OPEN_DESIGN_TOKEN_HEADER);
			restarted.push(token);
			if (token === "first-process") {
				// The dashboard restarted after the page read its token: refuse it as stale.
				issued = "second-process";
				return Response.json({ error: { code: "FORBIDDEN", message: "stale" } }, { status: 403, headers: STALE });
			}
			return Response.json({ ok: true });
		};
		const initial = odPreviewScopeEpoch();
		expect((await page(restartedFetch)("/api/open-design/projects/1/duplicate", { method: "POST" })).status).toBe(
			200,
		);
		expect(restarted).toEqual(["first-process", "second-process"]);
		expect(odPreviewScopeEpoch()).toBe(initial + 1);

		// A daemon 403 is not the dashboard's stale-token answer: no retry, no reset.
		const refused: (string | null)[] = [];
		let refusedSessions = 0;
		const refusedFetch: Fetch = async (input, init) => {
			if (input === OPEN_DESIGN_SESSION_PATH) {
				refusedSessions++;
				return Response.json({ token: "valid" });
			}
			refused.push(new Headers(init?.headers).get(OPEN_DESIGN_TOKEN_HEADER));
			return Response.json(
				{ error: { code: "FORBIDDEN", message: "the daemon refused this project" } },
				{ status: 403 },
			);
		};
		const beforeDaemon = odPreviewScopeEpoch();
		expect((await page(refusedFetch)("/api/open-design/projects/p1/deploy", { method: "POST" })).status).toBe(403);
		expect(odPreviewScopeEpoch()).toBe(beforeDaemon);
		expect(refused).toEqual(["valid"]);
		expect(refusedSessions).toBe(1);

		// The fresh token is stale too, so both the first and the retried answer bump.
		const refusedTwice: (string | null)[] = [];
		const twiceFetch: Fetch = async (input, init) => {
			if (input === OPEN_DESIGN_SESSION_PATH) return Response.json({ token: "stale" });
			refusedTwice.push(new Headers(init?.headers).get(OPEN_DESIGN_TOKEN_HEADER));
			return Response.json({ error: { code: "FORBIDDEN", message: "nope" } }, { status: 403, headers: STALE });
		};
		const beforeTwice = odPreviewScopeEpoch();
		expect((await page(twiceFetch)("/api/open-design/projects", { method: "POST" })).status).toBe(403);
		expect(refusedTwice).toEqual(["stale", "stale"]);
		expect(odPreviewScopeEpoch()).toBe(beforeTwice + 2);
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
			return Response.json({ error: { code: "FORBIDDEN", message: "nope" } }, { status: 403, headers: STALE });
		};
		const post = page(fetchImpl);

		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(403);
		expect(sent).toEqual(["token-0", "token-1"]);
		expect(sessions.length).toBe(2);

		// The refusal cleared the token, so the next write asks for a new one.
		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(403);
		expect(sent).toEqual(["token-0", "token-1", "token-2", "token-3"]);
	});

	it("never replays a daemon refusal, so a write the daemon acted on is sent once", async () => {
		const attempts: (string | null)[] = [];
		let sessions = 0;
		const fetchImpl: Fetch = async (input, init) => {
			if (input === "/api/open-design/session") {
				sessions++;
				return Response.json({ token: "valid" });
			}
			attempts.push(new Headers(init?.headers).get("X-Omp-OpenDesign-Token"));
			// The daemon answers 403 after doing part of the work: a retry would repeat it.
			return Response.json(
				{ error: { code: "FORBIDDEN", message: "the daemon refused this project" } },
				{ status: 403 },
			);
		};

		const res = await page(fetchImpl)("/api/open-design/projects/p1/deploy", { method: "POST" });
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: { code: "FORBIDDEN", message: "the daemon refused this project" } });
		expect(attempts).toEqual(["valid"]);
		expect(sessions).toBe(1);
	});

	it("releases the refused response before retrying", async () => {
		let cancelled = false;
		let writes = 0;
		const fetchImpl: Fetch = async input => {
			if (input === "/api/open-design/session") return Response.json({ token: "t" });
			writes++;
			if (writes > 1) return Response.json({ ok: true });
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("refused"));
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ status: 403, headers: STALE },
			);
		};

		const res = await page(fetchImpl)("/api/open-design/projects", { method: "POST" });
		expect(res.status).toBe(200);
		expect(writes).toBe(2);
		expect(cancelled).toBe(true);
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
		expect(seen[0].get(STATS_ACTION_HEADER)).toBeNull();
	});

	it("marks every write with the action header the dashboard requires", async () => {
		const seen: Headers[] = [];
		const fetchImpl: Fetch = async (input, init) => {
			if (input === OPEN_DESIGN_SESSION_PATH) return Response.json({ token: "t" });
			seen.push(new Headers(init?.headers));
			return Response.json({ ok: true });
		};

		expect((await page(fetchImpl)("/api/open-design/projects", { method: "POST" })).status).toBe(200);
		expect((await page(fetchImpl)("/api/open-design/projects/p1", { method: "DELETE" })).status).toBe(200);
		expect(seen.map(headers => headers.get(STATS_ACTION_HEADER))).toEqual(["1", "1"]);
		expect(seen.map(headers => headers.get(OPEN_DESIGN_TOKEN_HEADER))).toEqual(["t", "t"]);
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
			return new Response("forbidden", { status: 403, headers: STALE });
		};

		// The refused response's body was released for the retry, so the refusal
		// stands on its status alone.
		const res = await page(fetchImpl)("/api/open-design/projects", { method: "DELETE" });
		expect(res.status).toBe(403);
		expect(await res.text()).toBe("");
		expect(sessionCalls).toBe(2);
	});
});

describe("Open Design session store", () => {
	it("asks again after a refused session instead of failing forever", async () => {
		let sessionCalls = 0;
		const writes: (string | null)[] = [];
		const fetchImpl: Fetch = async (input, init) => {
			if (input === "/api/open-design/session") {
				sessionCalls++;
				// The dashboard was restarting: the first request never reaches it.
				if (sessionCalls === 1) throw new TypeError("Failed to fetch");
				return Response.json({ token: "fresh" });
			}
			writes.push(new Headers(init?.headers).get("X-Omp-OpenDesign-Token"));
			return Response.json({ ok: true });
		};
		const post = page(fetchImpl);

		await expect(post("/api/open-design/projects", { method: "POST" })).rejects.toThrow("Failed to fetch");
		expect(sessionCalls).toBe(1);
		expect(writes).toEqual([]);

		const res = await post("/api/open-design/projects", { method: "POST" });
		expect(res.status).toBe(200);
		expect(sessionCalls).toBe(2);
		expect(writes).toEqual(["fresh"]);
	});

	it("keeps a token it obtained, so writes do not re-fetch the session", async () => {
		let sessionCalls = 0;
		const fetchImpl: Fetch = async input => {
			if (input === "/api/open-design/session") {
				sessionCalls++;
				return Response.json({ token: "one" });
			}
			return Response.json({ ok: true });
		};
		const post = page(fetchImpl);

		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(200);
		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(200);
		expect(sessionCalls).toBe(1);
	});

	it("tells the page whether a write could get a token", async () => {
		const outcomes: boolean[] = [];
		let sessionCalls = 0;
		const fetchImpl: Fetch = async input => {
			if (input === "/api/open-design/session") {
				sessionCalls++;
				if (sessionCalls === 1) return new Response("loopback only", { status: 403 });
				return Response.json({ token: "fresh" });
			}
			return Response.json({ ok: true });
		};
		const post = page(fetchImpl, obtained => outcomes.push(obtained));

		await expect(post("/api/open-design/projects", { method: "POST" })).rejects.toThrow("localhost");
		expect((await post("/api/open-design/projects", { method: "POST" })).status).toBe(200);
		expect(outcomes).toEqual([false, true]);
	});
});
