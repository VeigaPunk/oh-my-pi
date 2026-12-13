import { describe, expect, it } from "bun:test";
import { createOpenDesignBrowserClient } from "../src/browser";
import { OpenDesignClient, OpenDesignError } from "../src/client";
import type { GenerateMediaRequest, OpenDesignAction } from "../src/contract";
import { createOpenDesignRouter } from "../src/router";

const PROJECT = "/projects/p1/media/generate";
const WAIT = "/media/tasks/t1/wait";
const PREFIX = "http://surface.local/api/open-design";
const receipt = { taskId: "t1", status: "running", startedAt: 100 } as const;
const snapshot = { ...receipt, endedAt: null, nextSince: 3, progress: ["rendering"] };
const generation = { surface: "image", model: "workspace/model-v2", prompt: "paper kite" } as const;
const token = "test-only-daemon-secret";
const basic = `Basic ${Buffer.from(`open-design:${token}`).toString("base64")}`;

function setup(reply: (request: Request) => Response | Promise<Response>, authorize = true) {
	const calls: Request[] = [];
	const client = new OpenDesignClient({
		token,
		fetch: async (url, init) => {
			const request = new Request(url, init);
			calls.push(request);
			return reply(request);
		},
	});
	const router = createOpenDesignRouter({ client, authorizeWrite: () => authorize });
	const fetch = async (url: string, init?: RequestInit) => {
		const response = await router(new Request(url, init));
		if (!response) throw new Error("Request outside proxy prefix");
		return response;
	};
	const browser = createOpenDesignBrowserClient({ baseUrl: PREFIX, fetch });
	const post = (path: string, body: unknown) =>
		fetch(PREFIX + path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	return { client, router, browser, post, calls };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

describe("Open Design project media", () => {
	it("requires host authorization before reading either POST and keeps both routes exact", async () => {
		const { router, calls } = setup(() => Response.json({}), false);
		for (const path of [PROJECT, WAIT]) {
			const request = new Request(PREFIX + path, { method: "POST", body: "malformed" });
			expect((await router(request))?.status).toBe(403);
			expect(request.bodyUsed).toBe(false);
			expect((await router(new Request(PREFIX + path)))?.status).toBe(405);
		}
		for (const path of ["/tools/media/generate", "/media/tasks/t1/cancel", PROJECT + "/more"]) {
			expect((await router(new Request(PREFIX + path, { method: "POST" })))?.status).toBe(404);
		}
		expect(calls).toHaveLength(0);
	});

	it("requires an explicit boolean confirmation on direct, raw, and proxied submissions", async () => {
		const { client, post, calls } = setup(() => Response.json(receipt, { status: 202 }));
		// Dynamic dispatch, e.g. a CLI parsing untyped JSON, cannot rely on the TS confirmation literal.
		const submit = (action: OpenDesignAction, body: unknown) => client.request(action, { id: "p1", body });
		for (const body of [
			undefined,
			generation,
			{ ...generation, confirm: false },
			{ ...generation, confirm: "true" },
		]) {
			await expect(submit("generateMedia", body)).rejects.toMatchObject({ code: "BAD_REQUEST", status: 400 });
			const response = await post(PROJECT, body);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
			await expect(client.execute("generateMedia", { id: "p1", body })).rejects.toMatchObject({
				code: "BAD_REQUEST",
				status: 400,
			});
		}
		for (const path of [`/api${PROJECT}`, `/api${PROJECT.toUpperCase()}?confirm=true`, "/api/tools/media/generate"]) {
			await expect(client.send(path, { method: "POST" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(calls).toHaveLength(0);
		const response = await post(PROJECT, { ...generation, confirm: true });
		expect(response.status).toBe(202);
		expect(await response.json()).toEqual(receipt);
		expect(calls).toHaveLength(1);
		expect(await calls[0]!.json()).toEqual(generation);
	});

	it("forwards provider-neutral image, video and audio controls once, keeping references project-relative", async () => {
		const { browser, calls } = setup(() => Response.json(receipt, { status: 202 }));
		const requests: GenerateMediaRequest[] = [
			{
				confirm: true,
				...generation,
				output: "art/sky.png",
				aspect: "3:2",
				quality: "high",
				image: "refs/a.jpg",
				images: ["refs/b.webp", "second image.PNG"],
			},
			{
				confirm: true,
				surface: "video",
				model: "custom/studio/video",
				resolution: "720p",
				length: 6,
				compositionDir: "compositions/scene",
				images: ["ref.gif"],
			},
			{
				confirm: true,
				surface: "audio",
				model: "voice-v3",
				duration: 2.5,
				voice: "chosen-voice",
				audioKind: "speech",
				language: "fr",
				loop: false,
				promptInfluence: 0,
			},
		];
		for (const [index, body] of requests.entries()) {
			expect(await browser.generateMedia({ id: "p1", body })).toEqual(receipt);
			expect(calls).toHaveLength(index + 1);
			const request = calls[index]!;
			expect(new URL(request.url).pathname).toBe(`/api${PROJECT}`);
			expect(request.method).toBe("POST");
			expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
			const { confirm: _confirm, ...expected } = body;
			expect(await request.json()).toEqual(expected);
		}
	});

	it("rejects transport overrides, unsafe paths, excessive references and invalid field types locally", async () => {
		const { post, calls } = setup(() => Response.json(receipt));
		for (const invalid of [
			{ surface: "other" },
			{ model: " " },
			{ model: "https://provider.invalid" },
			{ model: "/home/model" },
			{ apiKey: "forbidden" },
			{ token: "forbidden" },
			{ baseUrl: "https://provider.invalid" },
			{ prompt: {} },
			{ output: "../escape" },
			{ compositionDir: "C:/host" },
			{ image: " /home/x.jpg" },
			{ image: "data:image/png;base64,x" },
			{ images: ["safe.jpg", "%2e%2e/escape.png"] },
			{ images: ["https://example.invalid/ref.png"] },
			{ image: "ref.svg" },
			{ images: Array(17).fill("ref.png") },
			{ images: [{ path: "a.jpg" }] },
			{ audioKind: "narrate" },
			{ duration: "2" },
			{ loop: 1 },
		]) {
			expect((await post(PROJECT, { ...generation, ...invalid, confirm: true })).status).toBe(400);
		}
		expect((await post(PROJECT + "?token=forbidden", { ...generation, confirm: true })).status).toBe(400);
		for (const invalid of [{ since: -1 }, { since: 1.25 }, { timeoutMs: "25" }, { token: "forbidden" }]) {
			expect((await post(WAIT, invalid)).status).toBe(400);
		}
		expect(calls).toHaveLength(0);
	});

	it("passes the wait cursor, caps both timeout extremes and uses API-token Basic rather than a run grant", async () => {
		const { browser, calls } = setup(() => Response.json(snapshot));
		for (const [timeoutMs, capped] of [
			[60_000, 25_000],
			[-2, 0],
			[180, 180],
		] as const) {
			const result = await browser.waitMediaTask({ id: "t1", body: { since: 2, timeoutMs } });
			expect(result).toEqual(snapshot);
			const call = calls.at(-1)!;
			expect(new URL(call.url).pathname).toBe(`/api${WAIT}`);
			expect(call.headers.get("authorization")).toBe(basic);
			expect(await call.json()).toEqual({ since: 2, timeoutMs: capped });
		}
		expect(calls).toHaveLength(3);
	});

	it("returns done file metadata without daemon filesystem details and rejects missing or mismatched tasks", async () => {
		const file = { name: "outputs/movie.mp4", size: 401, mtime: 12345, kind: "video", mime: "video/mp4" };
		const { client, browser } = setup(request => {
			if (request.url.includes("missing")) return Response.json({ error: "task not found" }, { status: 404 });
			return Response.json({
				...snapshot,
				status: "done",
				endedAt: 200,
				file: { ...file, path: "/home/private/movie.mp4" },
			});
		});
		expect((await client.request("waitMediaTask", { id: "t1" })).file).toEqual(file);
		await expect(browser.waitMediaTask({ id: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
		await expect(browser.waitMediaTask({ id: "different" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
	});

	it("keeps placeholder flags and warning metadata without exposing raw provider diagnostics", async () => {
		const file = {
			name: "assets/placeholder.png",
			model: generation.model,
			providerId: "configured",
			usedStubFallback: true,
			warnings: ["adjusted duration"],
		};
		const { client } = setup(() =>
			Response.json({
				...snapshot,
				status: "done",
				endedAt: 210,
				file: { ...file, providerError: "private", providerNote: "provider-specific data" },
			}),
		);
		const result = await client.request("waitMediaTask", { id: "t1" });
		expect(result.file).toEqual(file);
	});

	it("redacts nested failures and progress on success responses without losing the daemon's next step", async () => {
		const message = `${token} ${basic} api_key=private-value Bearer no-leaks /home/secret/place`;
		const failure = {
			...snapshot,
			status: "failed",
			endedAt: 210,
			elapsed: 110,
			progress: [message],
			progressCount: 1,
			error: { message, nextStep: "confirm-paid-resubmission", retryable: false, code: "WAIVER", apiKey: "never" },
		};
		const { browser } = setup(request => Response.json(request.method === "POST" ? failure : { tasks: [failure] }));
		for (const task of [
			await browser.waitMediaTask({ id: "t1" }),
			(await browser.mediaTasks({ id: "p1" })).tasks[0]!,
		]) {
			expect(task.error).toMatchObject({ nextStep: "confirm-paid-resubmission", retryable: false, code: "WAIVER" });
			for (const secret of [token, basic, "private-value", "no-leaks", "never", "/home/secret"])
				expect(JSON.stringify(task)).not.toContain(secret);
		}
	});

	it("carries billing fields on failed tasks and drops an unsafe recharge link", async () => {
		const rechargeUrl = "https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=ws_1";
		const failed = (error: Record<string, unknown>) => ({
			...snapshot,
			status: "failed",
			endedAt: 210,
			elapsed: 110,
			progressCount: 1,
			error: { message: "insufficient balance", nextStep: "confirm-paid-resubmission", ...error },
		});
		const project = async (error: Record<string, unknown>) => {
			const { browser } = setup(request =>
				Response.json(request.method === "POST" ? failed(error) : { tasks: [failed(error)] }),
			);
			return [
				(await browser.waitMediaTask({ id: "t1" })).error,
				(await browser.mediaTasks({ id: "p1" })).tasks[0]?.error,
			];
		};

		for (const error of await project({ billingReason: "insufficient_balance", rechargeUrl })) {
			// The query string survives: the link is validated, never run through the message scrub.
			expect(error).toEqual({
				message: "insufficient balance",
				nextStep: "confirm-paid-resubmission",
				billingReason: "insufficient_balance",
				rechargeUrl,
			});
		}
		for (const error of await project({ billingReason: "x".repeat(500) })) {
			expect(error?.billingReason).toHaveLength(120);
		}
		for (const unsafe of [
			"javascript:alert(1)",
			"https://user:pass@open-design.ai/cloud/dashboard",
			"not a url",
			"/cloud/dashboard?billing=recharge",
			"http://open-design.ai/cloud/dashboard",
			`https://open-design.ai/${"a".repeat(2100)}`,
			42,
		]) {
			for (const error of await project({ billingReason: "insufficient_balance", rechargeUrl: unsafe })) {
				expect(error?.billingReason).toBe("insufficient_balance");
				expect(error).not.toHaveProperty("rechargeUrl");
			}
		}
		for (const error of await project({ rechargeUrl: "http://127.0.0.1:17456/billing?x=1" })) {
			expect(error?.rechargeUrl).toBe("http://127.0.0.1:17456/billing?x=1");
		}
	});

	it("does not retry uncertain generation or expose credentials from HTTP errors", async () => {
		for (const response of [
			Response.json({ error: `Bearer ${token} apiKey=private-value` }, { status: 503 }),
			Response.redirect("https://example.invalid"),
			Response.json({}),
		]) {
			const { post, calls } = setup(() => response);
			const result = await post(PROJECT, { ...generation, confirm: true });
			expect(result.status).toBeGreaterThanOrEqual(500);
			const text = await result.text();
			expect(text).not.toContain(token);
			expect(text).not.toContain("private-value");
			expect(calls).toHaveLength(1);
		}
	});

	it("preserves scoped cloud and static catalogues without fabricating availability", async () => {
		const cloud = {
			source: "account_workspace_catalogue" as const,
			image: [{ id: "workspace/image", label: "Image", hint: "", provider: "configured", caps: ["t2i"] }],
			video: [],
		};
		const local = {
			image: [],
			video: [],
			audio: { music: [], speech: [], sfx: [] },
			providers: [],
			aspects: [],
			videoLengthsSec: [],
			audioDurationsSec: [],
		};
		const { browser, calls } = setup(request => Response.json(new URL(request.url).search ? cloud : local));
		expect(await browser.mediaModels({ query: { cloud: "true", projectId: "p1" } })).toEqual(cloud);
		expect(new URL(calls[0]!.url).search).toBe("?cloud=true&projectId=p1");
		expect(await browser.mediaModels()).toEqual(local);
	});

	it("marks a cut media response body as an unknown outcome for writes only", async () => {
		const cut = (failure: unknown) => {
			const { client } = setup(
				() =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"taskId":'));
								controller.error(failure);
							},
						}),
						{ status: 200 },
					),
			);
			return client;
		};

		const aborted = (await rejectionOf(
			cut(new DOMException("The operation was aborted", "AbortError")).request("generateMedia", {
				id: "p1",
				body: { ...generation, confirm: true },
			}),
		)) as OpenDesignError;
		expect(aborted).toMatchObject({ code: "TIMEOUT", status: 408, outcomeUnknown: true });

		const broken = (await rejectionOf(
			cut(new TypeError("terminated")).request("waitMediaTask", { id: "t1" }),
		)) as OpenDesignError;
		expect(broken).toMatchObject({ code: "INVALID_RESPONSE", outcomeUnknown: true });

		const read = (await rejectionOf(
			cut(new TypeError("terminated")).request("mediaTasks", { id: "p1" }),
		)) as OpenDesignError;
		expect(read).toMatchObject({ code: "INVALID_RESPONSE" });
		expect(read.outcomeUnknown).toBeUndefined();
	});

	it("validates media task list rows and keeps a valid row's progress metadata", async () => {
		const row = {
			taskId: "t1",
			sequence: 2,
			batchId: "batch-1",
			batchIndex: 0,
			batchSize: 2,
			runId: "run-1",
			status: "failed" as const,
			startedAt: 100,
			endedAt: 200,
			elapsed: 100,
			surface: "image",
			model: generation.model,
			progress: ["rendering", "saving"],
			progressCount: 5,
			file: { name: "outputs/movie.mp4", size: 401, path: "/home/private" },
			error: { message: "provider unavailable", nextStep: "retry-later", retryable: true, apiKey: "never" },
		};
		const listed = (tasks: unknown[]) => {
			const { browser } = setup(() => Response.json({ tasks }));
			return browser.mediaTasks({ id: "p1" });
		};

		expect((await listed([row])).tasks).toEqual([
			{
				...row,
				file: { name: "outputs/movie.mp4", size: 401 },
				error: { message: "provider unavailable", nextStep: "retry-later", retryable: true },
			},
		]);
		await expect(listed([])).resolves.toEqual({ tasks: [] });

		for (const task of [
			null,
			"row",
			{ ...row, taskId: 7 },
			{ ...row, taskId: "." },
			{ ...row, status: "exploded" },
			{ ...row, startedAt: "100" },
			{ ...row, endedAt: "soon" },
			{ ...row, elapsed: "100" },
			{ ...row, progress: [42] },
			{ ...row, progressCount: -1 },
			{ ...row, progress: ["a", "b"], progressCount: 1 },
			{ ...row, progress: Array(9).fill("line"), progressCount: 9 },
			{ ...row, sequence: 1.5 },
			{ ...row, batchId: 7 },
			{ ...row, batchIndex: -1 },
			{ ...row, batchSize: 1.5 },
			{ ...row, runId: null },
			{ ...row, surface: null },
			{ ...row, model: 7 },
			{ ...row, file: 7 },
			{ ...row, error: "private" },
		]) {
			const failure = (await rejectionOf(listed([task]))) as OpenDesignError;
			expect(failure).toMatchObject({ code: "INVALID_RESPONSE", status: 502 });
			expect(failure.outcomeUnknown).toBeUndefined();
		}
	});

	it("keeps the write/list outcome distinction for unparseable bodies", async () => {
		const { client } = setup(() => new Response("not json", { status: 200 }));
		const generated = (await rejectionOf(
			client.request("generateMedia", { id: "p1", body: { ...generation, confirm: true } }),
		)) as OpenDesignError;
		expect(generated).toMatchObject({ code: "INVALID_RESPONSE", status: 502, outcomeUnknown: true });
		const listed = (await rejectionOf(client.request("mediaTasks", { id: "p1" }))) as OpenDesignError;
		expect(listed).toMatchObject({ code: "INVALID_RESPONSE" });
		expect(listed.outcomeUnknown).toBeUndefined();
	});

	it("flags a malformed generation body but not a malformed task list", async () => {
		const { client } = setup(() => Response.json({ taskId: "t1" }));

		const generated = (await rejectionOf(
			client.request("generateMedia", { id: "p1", body: { ...generation, confirm: true } }),
		)) as OpenDesignError;
		expect(generated).toMatchObject({ code: "INVALID_RESPONSE", status: 502, outcomeUnknown: true });

		const listed = (await rejectionOf(client.request("mediaTasks", { id: "p1" }))) as OpenDesignError;
		expect(listed).toMatchObject({ code: "INVALID_RESPONSE" });
		expect(listed.outcomeUnknown).toBeUndefined();
	});
});
