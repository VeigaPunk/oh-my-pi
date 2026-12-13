import { afterEach, describe, expect, it } from "bun:test";
import {
	OPEN_DESIGN_RELAY_AUTH_HEADER,
	OPEN_DESIGN_RELAY_AUTH_VALUE,
} from "../../coding-agent/src/tools/browser/relay/protocol";
import { createOpenDesignGateway } from "../extension/panel/open-design-gateway";
import type { OpenDesignGateway, OpenDesignRunInput } from "../extension/panel/open-design-model";
import type { WorkerClient } from "../extension/panel/worker-client";

const originalFetch = globalThis.fetch;
const credential = "ephemeral-test-value";
/** Preview scopes are 43-character capabilities; shorter test names fail core validation. */
const SCOPE = "s".repeat(43);

function credentialWorker(): WorkerClient {
	return {
		request: async (op: string) => {
			if (op !== "openDesign") throw new Error(`Unexpected worker request: ${op}`);
			return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: credential };
		},
	} as unknown as WorkerClient;
}

function runInput(): OpenDesignRunInput {
	return {
		projectId: "project-one",
		skillId: "skill-one",
		designSystemId: "system-one",
		agentId: "agent-one",
		prompt: "Make a page",
	};
}

/** One gateway method and the smallest daemon answer its response normalization accepts. */
interface GatewayCall {
	readonly name: string;
	/** Path below the relay mount; the method's first request must address it. */
	readonly expectedPath: string;
	readonly respond: () => Response;
	readonly run: (gateway: OpenDesignGateway) => Promise<unknown>;
}

function gatewayCalls(): readonly GatewayCall[] {
	let previewStep = 0;
	const previewRespond = (): Response => {
		previewStep++;
		if (previewStep === 1)
			return Response.json({
				url: "daemon://ignored",
				file: "index.html",
				csp: "",
				iframeSandbox: "",
				opaqueOrigin: true,
				expiresAt: 0,
			});
		return Response.json({
			scope: SCOPE,
			url: `/api/open-design/preview/${SCOPE}/index.html`,
			expiresAt: 1_800_000_000_000,
		});
	};

	return [
		{
			name: "status",
			expectedPath: "/status",
			respond: () =>
				Response.json({
					reachable: true,
					daemonUrl: "http://127.0.0.1:7456",
					version: "0.27.4",
					auth: false,
				}),
			run: gateway => gateway.status(),
		},
		{
			name: "projects",
			expectedPath: "/projects",
			respond: () => Response.json({ projects: [{ id: "p1", name: "Valid" }] }),
			run: gateway => gateway.projects(),
		},
		{
			name: "designSystems",
			expectedPath: "/design-systems",
			respond: () => Response.json({ designSystems: [{ id: "d1", title: "Valid", swatches: ["#fff"] }] }),
			run: gateway => gateway.designSystems(),
		},
		{
			name: "skills",
			expectedPath: "/skills",
			respond: () => Response.json({ skills: [{ id: "s1", name: "Valid" }] }),
			run: gateway => gateway.skills(),
		},
		{
			name: "agents",
			expectedPath: "/agents",
			respond: () => Response.json({ agents: [{ id: "a1", name: "Valid", available: true }] }),
			run: gateway => gateway.agents(),
		},
		{
			name: "plugins",
			expectedPath: "/plugins",
			respond: () => Response.json({ plugins: [{ id: "x1", title: "Valid" }] }),
			run: gateway => gateway.plugins(),
		},
		{
			name: "clip",
			expectedPath: "/clip",
			respond: () => Response.json({ project: { id: "project-one", name: "Example" } }),
			run: gateway =>
				gateway.clip({
					url: "https://example.com",
					title: "Example",
					html: "<html></html>",
					target: { kind: "new", name: "Example" },
					clientRequestId: "clip-key",
				}),
		},
		{
			name: "startRun",
			expectedPath: "/runs",
			respond: () => Response.json({ runId: "run-one", appliedPluginSnapshotId: "snapshot-one" }, { status: 202 }),
			run: gateway => gateway.startRun(runInput()),
		},
		{
			name: "run",
			expectedPath: "/runs/run-one",
			respond: () => Response.json({ id: "run-one", projectId: "project-one", status: "running" }),
			run: gateway => gateway.run("run-one"),
		},
		{
			name: "cancelRun",
			expectedPath: "/runs/run-one/cancel",
			respond: () => Response.json({ run: { id: "run-one", projectId: "project-one", status: "canceled" } }),
			run: gateway => gateway.cancelRun("run-one"),
		},
		{
			name: "runEvents",
			expectedPath: "/runs/run-one/events",
			respond: () =>
				new Response('id: 2\nevent: end\ndata: {"status":"succeeded"}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
			run: async gateway => {
				const controller = new AbortController();
				for await (const event of gateway.runEvents("run-one", controller.signal)) {
					controller.abort();
					return event;
				}
				throw new Error("runEvents yielded no events");
			},
		},
		{
			name: "preview",
			expectedPath: "/projects/project-one/preview-url",
			respond: previewRespond,
			run: gateway => gateway.preview("project-one"),
		},
		{
			name: "exportProject",
			expectedPath: "/projects/project-one/export",
			respond: () =>
				new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
					headers: {
						"content-type": "application/zip",
						"content-disposition": 'attachment; filename="project-one.zip"',
					},
				}),
			run: gateway => gateway.exportProject("project-one", "zip"),
		},
		{
			name: "applyPlugin",
			expectedPath: "/plugins/plugin-one/apply",
			respond: () => Response.json({ appliedPlugin: { snapshotId: "" } }),
			run: gateway => gateway.applyPlugin("project-one", "plugin-one"),
		},
		{
			name: "duplicateProject",
			expectedPath: "/projects/project-one/duplicate",
			respond: () => Response.json({ project: { id: "project-one-copy", name: "Copy" } }),
			run: gateway => gateway.duplicateProject("project-one"),
		},
		{
			name: "deleteProject",
			expectedPath: "/projects/project-one",
			respond: () => Response.json({ shareResiduals: [] }),
			run: gateway => gateway.deleteProject("project-one"),
		},
	];
}

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("createOpenDesignGateway", () => {
	it("adds the relay credential to every proxy request without putting it in the URL", async () => {
		let target = "";
		let init: RequestInit | undefined;
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, requestInit?: RequestInit) => {
			target = String(input);
			init = requestInit;
			return Response.json({ reachable: true, daemonUrl: "http://127.0.0.1:7456", version: "0.27.4", auth: false });
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		expect(await gateway.status()).toEqual({
			reachable: true,
			daemonUrl: "http://127.0.0.1:7456",
			version: "0.27.4",
			auth: false,
		});
		expect(target).toBe("http://127.0.0.1:43123/api/open-design/status");
		expect(target).not.toContain(credential);
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential}`);
		expect(init?.credentials).toBe("omit");
	});

	it("sends the relay credential outside the URL for every gateway method", async () => {
		for (const { name, expectedPath, respond, run } of gatewayCalls()) {
			const captured: { input: string; init: RequestInit | undefined }[] = [];
			Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
				captured.push({ input: String(input), init });
				return respond();
			});

			const gateway = await createOpenDesignGateway(credentialWorker());
			await run(gateway);

			const paths = captured.map(request => new URL(request.input).pathname);
			expect(paths[0], name).toBe(`/api/open-design${expectedPath}`);
			for (const request of captured) {
				expect(request.input, name).toStartWith("http://127.0.0.1:43123/api/open-design/");
				expect(new Headers(request.init?.headers).get("authorization"), name).toBe(`Bearer ${credential}`);
				expect(request.init?.credentials, name).toBe("omit");
				expect(request.input, name).not.toContain(credential);
				expect(request.input, name).not.toContain("token=");
			}
		}
	});

	it("refreshes the relay bearer once when a request answers 401", async () => {
		let credentialCalls = 0;
		const worker = {
			request: async (op: string) => {
				if (op !== "openDesign") throw new Error(`Unexpected worker request: ${op}`);
				credentialCalls++;
				return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: `relay-${credentialCalls}` };
			},
		} as unknown as WorkerClient;
		const authorizations: (string | null)[] = [];
		Reflect.set(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
			authorizations.push(new Headers(init?.headers).get("authorization"));
			if (authorizations.length === 1)
				return Response.json(
					{ error: { code: "UNAUTHORIZED", message: "expired" } },
					{ status: 401, headers: { [OPEN_DESIGN_RELAY_AUTH_HEADER]: OPEN_DESIGN_RELAY_AUTH_VALUE } },
				);
			return Response.json({ reachable: true, daemonUrl: "http://127.0.0.1:7456", version: null, auth: false });
		});

		const gateway = await createOpenDesignGateway(worker);
		// Recorded at notification time: listeners hear of the new bearer before the refused request is replayed.
		const notices: number[] = [];
		const unsubscribe = gateway.onCredentialRefresh(() => notices.push(authorizations.length));
		await gateway.status();
		expect(credentialCalls).toBe(2);
		expect(authorizations).toEqual(["Bearer relay-1", "Bearer relay-2"]);
		expect(notices).toEqual([1]);

		unsubscribe();
		authorizations.length = 0;
		await gateway.status();
		expect(notices).toEqual([1]);
	});

	it("does not notify credential listeners when a refresh hands back the same bearer", async () => {
		let credentialCalls = 0;
		const worker = {
			request: async () => {
				credentialCalls++;
				return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: "relay-same" };
			},
		} as unknown as WorkerClient;
		Reflect.set(globalThis, "fetch", async () =>
			Response.json(
				{ error: { code: "UNAUTHORIZED", message: "expired" } },
				{ status: 401, headers: { [OPEN_DESIGN_RELAY_AUTH_HEADER]: OPEN_DESIGN_RELAY_AUTH_VALUE } },
			),
		);

		const gateway = await createOpenDesignGateway(worker);
		let notices = 0;
		gateway.onCredentialRefresh(() => notices++);
		await gateway.status().catch(() => {});
		expect(credentialCalls).toBe(2);
		expect(notices).toBe(0);
	});

	it("shares one relay credential refresh across concurrent 401 responses", async () => {
		let credentialCalls = 0;
		const authorizations: (string | null)[] = [];
		const worker = {
			request: async () => {
				credentialCalls++;
				return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: `relay-${credentialCalls}` };
			},
		} as unknown as WorkerClient;
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const target = String(input);
			const authorization = new Headers(init?.headers).get("authorization");
			authorizations.push(authorization);
			if (authorization === "Bearer relay-1")
				return Response.json(
					{ error: { code: "UNAUTHORIZED", message: "stale pair" } },
					{ status: 401, headers: { [OPEN_DESIGN_RELAY_AUTH_HEADER]: OPEN_DESIGN_RELAY_AUTH_VALUE } },
				);
			if (target.endsWith("/status")) return Response.json({ reachable: true, daemonUrl: "http://127.0.0.1:7456" });
			return Response.json({ projects: [] });
		});

		const gateway = await createOpenDesignGateway(worker);
		await Promise.all([gateway.status(), gateway.projects()]);
		expect(credentialCalls).toBe(2);
		expect(authorizations).toHaveLength(4);
		expect(authorizations.filter(value => value === "Bearer relay-2")).toHaveLength(2);
	});

	it("streams run events with the relay credential, Accept header, and resume cursor", async () => {
		let target = "";
		let headers: Headers | undefined;
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			target = String(input);
			headers = new Headers(init?.headers);
			return new Response('id: 2\nevent: end\ndata: {"status":"succeeded"}\n\n', {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		const controller = new AbortController();
		const events = [];
		for await (const event of gateway.runEvents("run-one", controller.signal, "1")) events.push(event);

		expect(target).toBe("http://127.0.0.1:43123/api/open-design/runs/run-one/events?after=1");
		expect(target).not.toContain(credential);
		expect(headers?.get("authorization")).toBe(`Bearer ${credential}`);
		expect(headers?.get("accept")).toContain("text/event-stream");
		expect(events).toEqual([{ id: "2", event: "end", data: '{"status":"succeeded"}' }]);
	});

	it("replays a write once after the relay's own authentication refusal", async () => {
		let credentialCalls = 0;
		let fetches = 0;
		const worker = {
			request: async () => {
				credentialCalls++;
				return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: `relay-${credentialCalls}` };
			},
		} as unknown as WorkerClient;
		Reflect.set(globalThis, "fetch", async () => {
			fetches++;
			if (fetches === 1)
				return Response.json(
					{ error: { code: "UNAUTHORIZED", message: "stale pair" } },
					{ status: 401, headers: { [OPEN_DESIGN_RELAY_AUTH_HEADER]: OPEN_DESIGN_RELAY_AUTH_VALUE } },
				);
			return Response.json({ shareResiduals: [] });
		});

		const gateway = await createOpenDesignGateway(worker);
		await gateway.deleteProject("project-one");
		expect(fetches).toBe(2);
		expect(credentialCalls).toBe(2);
	});

	it("does not refresh or replay a daemon 401, even for a non-idempotent write", async () => {
		let credentialCalls = 0;
		let fetches = 0;
		const worker = {
			request: async (op: string) => {
				if (op !== "openDesign") throw new Error(`Unexpected worker request: ${op}`);
				credentialCalls++;
				return { baseUrl: "http://127.0.0.1:43123/api/open-design", token: credential };
			},
		} as unknown as WorkerClient;
		Reflect.set(globalThis, "fetch", async () => {
			fetches++;
			return Response.json({ error: { code: "UNAUTHORIZED", message: "daemon token required" } }, { status: 401 });
		});

		const gateway = await createOpenDesignGateway(worker);
		await expect(gateway.deleteProject("project-one")).rejects.toThrow("daemon token required");
		expect(fetches).toBe(1);
		expect(credentialCalls).toBe(1);
	});

	it("refuses a worker base URL outside the relay loopback mount before sending its bearer", async () => {
		for (const baseUrl of [
			"https://127.0.0.1:43123/api/open-design",
			"http://evil.example/api/open-design",
			"http://127.0.0.1:43123/other",
			"http://127.0.0.1:43123/api/open-design?target=evil",
		]) {
			const worker = {
				request: async () => ({ baseUrl, token: credential }),
			} as unknown as WorkerClient;
			await expect(createOpenDesignGateway(worker)).rejects.toThrow("untrusted base URL");
		}
	});

	it("mints a scoped HTML preview without fetching the file through filePreview", async () => {
		const requests: string[] = [];
		let scopeBody = "";
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const target = String(input);
			requests.push(target);
			if (target.endsWith("/projects/project-one/preview-url")) {
				return Response.json({
					url: "daemon://ignored",
					file: "index.html",
					csp: "",
					iframeSandbox: "",
					opaqueOrigin: true,
					expiresAt: 0,
				});
			}
			if (target.endsWith("/projects/project-one/preview-scope")) {
				scopeBody = String(init?.body);
				return Response.json({
					scope: SCOPE,
					url: `/api/open-design/preview/${SCOPE}/index.html`,
					expiresAt: 1_800_000_000_000,
				});
			}
			throw new Error(`Unexpected request: ${target}`);
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		expect(await gateway.preview("project-one")).toEqual({
			contentType: "text/html; charset=utf-8",
			url: `http://127.0.0.1:43123/api/open-design/preview/${SCOPE}/index.html`,
			expiresAt: 1_800_000_000_000,
		});
		expect(JSON.parse(scopeBody)).toEqual({ entry: "index.html" });
		expect(requests.some(target => target.includes("/files/"))).toBe(false);
		expect(requests.some(target => target.includes("daemon://"))).toBe(false);
	});

	it("refuses preview capabilities from another origin or outside the preview prefix", async () => {
		for (const scoped of [
			`https://evil.example/api/open-design/preview/${SCOPE}/index.html`,
			"//evil.example/preview",
			"/api/open-design/files/index.html",
		]) {
			Reflect.set(globalThis, "fetch", async (input: string | URL | Request) => {
				const target = String(input);
				if (target.endsWith("/preview-url")) return Response.json({ file: "index.html" });
				if (target.endsWith("/preview-scope"))
					return Response.json({ scope: SCOPE, url: scoped, expiresAt: 1_800_000_000_000 });
				throw new Error(`Unexpected request: ${target}`);
			});
			const gateway = await createOpenDesignGateway(credentialWorker());
			await expect(gateway.preview("project-one")).rejects.toThrow("invalid preview scope");
		}
	});

	it("renders a validated document preview and rejects malformed previews", async () => {
		let document: unknown = { kind: "pdf", title: "Plan", sections: [{ title: "Page 1", lines: ["Hello"] }] };
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request) => {
			const target = String(input);
			if (target.endsWith("/preview-url")) return Response.json({ file: "brief.pdf" });
			if (target.includes("/files/"))
				return Response.json(document, { headers: { "content-type": "application/json; charset=utf-8" } });
			throw new Error(`Unexpected request: ${target}`);
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		const rendered = await gateway.preview("project-one");
		expect(rendered.contentType).toBe("text/html; charset=utf-8");
		expect(rendered.html).toContain("Plan");
		expect(rendered.html).toContain("Hello");

		for (const malformed of [
			{ kind: "bogus", title: "Plan", sections: [] },
			{ kind: "pdf", title: "Plan", sections: [{ title: 1, lines: [] }] },
			{ kind: "pdf", title: "Plan", sections: [{ title: "Page", lines: [1] }] },
		]) {
			document = malformed;
			await expect(gateway.preview("project-one")).rejects.toThrow("invalid document preview");
		}
	});

	it("drops malformed catalog rows instead of letting daemon drift crash the panel", async () => {
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request) => {
			const target = String(input);
			if (target.endsWith("/projects"))
				return Response.json({ projects: [{ id: "p1", name: "Valid" }, { id: "bad" }] });
			if (target.endsWith("/design-systems"))
				return Response.json({
					designSystems: [{ id: "d1", title: "Valid", swatches: ["#fff", 7] }, { title: "No id" }],
				});
			if (target.endsWith("/skills")) return Response.json({ skills: [{ id: "s1", name: "Valid" }, null] });
			if (target.endsWith("/agents"))
				return Response.json({
					agents: [
						{ id: "a1", name: "Valid", available: true },
						{ id: "a2", name: 2 },
					],
				});
			if (target.endsWith("/plugins"))
				return Response.json({ plugins: [{ id: "x1", title: "Valid" }, { manifest: {} }] });
			throw new Error(`Unexpected request: ${target}`);
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		expect(await gateway.projects()).toEqual([{ id: "p1", name: "Valid" }]);
		expect(await gateway.designSystems()).toEqual([{ id: "d1", name: "Valid", swatches: [] }]);
		expect(await gateway.skills()).toEqual([{ id: "s1", name: "Valid" }]);
		expect(await gateway.agents()).toEqual([{ id: "a1", name: "Valid", available: true }]);
		expect(await gateway.plugins()).toEqual([{ id: "x1", name: "Valid" }]);
	});

	it("keeps unavailable agents visible with the first error diagnostic as the reason", async () => {
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request) => {
			const target = String(input);
			if (!target.endsWith("/agents")) throw new Error(`Unexpected request: ${target}`);
			return Response.json({
				agents: [
					{ id: "a1", name: "Ready", available: true, diagnostics: [{ severity: "warning", message: "slow" }] },
					{
						id: "a2",
						name: "Needs token",
						available: false,
						authMessage: "Run `login` first",
						diagnostics: [
							{ severity: "warning", message: "checked credentials" },
							{ severity: "error", message: " No token " },
						],
					},
					{ id: "a3", name: "Auth only", available: false, authMessage: " Sign in first " },
					{
						id: "a4",
						name: "Diagnosed",
						available: false,
						diagnostics: [{ severity: "info", message: "binary missing" }],
					},
					{ id: "a5", name: "Unexplained", available: false },
				],
			});
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		expect(await gateway.agents()).toEqual([
			{ id: "a1", name: "Ready", available: true },
			{ id: "a2", name: "Needs token", available: false, unavailableReason: "No token" },
			{ id: "a3", name: "Auth only", available: false, unavailableReason: "Sign in first" },
			{ id: "a4", name: "Diagnosed", available: false, unavailableReason: "binary missing" },
			{ id: "a5", name: "Unexplained", available: false },
		]);
	});

	it("requests ZIP as the contract format and names the downloaded archive", async () => {
		let exportBody = "";
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const target = String(input);
			if (!target.endsWith("/projects/project-one/export")) throw new Error(`Unexpected request: ${target}`);
			exportBody = String(init?.body);
			return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
				headers: {
					"content-type": "application/zip",
					"content-disposition": `attachment; filename="project-one.zip"`,
				},
			});
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		const archive = await gateway.exportProject("project-one", "zip");
		expect(JSON.parse(exportBody)).toEqual({ format: "zip" });
		expect(archive.filename).toBe("project-one.zip");
		expect(archive.blob.size).toBe(4);
		expect(archive.blob.type).toBe("application/zip");
	});

	it("names the run's plugin so the daemon resolves a snapshot, never an empty snapshot id", async () => {
		const runBodies: Record<string, unknown>[] = [];
		let applyBody = "";
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const target = String(input);
			if (target.endsWith("/plugins/plugin-one/apply")) {
				applyBody = String(init?.body);
				// What the pinned daemon answers: the snapshot row is created by the run, not by apply.
				return Response.json({ appliedPlugin: { snapshotId: "" } });
			}
			if (target.endsWith("/runs")) {
				runBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json(
					{ runId: `run-${runBodies.length}`, appliedPluginSnapshotId: "snapshot-one" },
					{ status: 202 },
				);
			}
			throw new Error(`Unexpected request: ${target}`);
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		await gateway.applyPlugin("project-one", "plugin-one");
		await gateway.startRun({ ...runInput(), pluginId: "plugin-one" });
		await gateway.startRun(runInput());

		expect(JSON.parse(applyBody)).toEqual({ inputs: {} });
		expect(runBodies[0]?.pluginId).toBe("plugin-one");
		expect(runBodies[0]).not.toHaveProperty("appliedPluginSnapshotId");
		expect(runBodies[0]?.message).toBe("Make a page");
		expect(runBodies[0]?.sessionMode).toBe("design");
		expect(runBodies[1]).not.toHaveProperty("pluginId");
		expect(runBodies[1]).not.toHaveProperty("appliedPluginSnapshotId");
	});

	it("pins a new-project clip to its idempotency key and sends none for other targets", async () => {
		const clipBodies: Record<string, unknown>[] = [];
		Reflect.set(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
			clipBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Response.json({ project: { id: "project-one", name: "Example" } });
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		const page = { url: "https://example.com", title: "Example", html: "<html></html>" };
		await gateway.clip({ ...page, target: { kind: "new", name: "Example" }, clientRequestId: "clip-key" });
		await gateway.clip({
			...page,
			target: { kind: "existing", projectId: "project-one" },
			clientRequestId: "clip-key",
		});
		await gateway.clip({ ...page, target: { kind: "brand", name: "Example" }, clientRequestId: "clip-key" });
		await gateway.clip({ ...page, target: { kind: "new", name: "Example" } });

		expect(clipBodies[0]?.clientRequestId).toBe("clip-key");
		expect(clipBodies[0]?.target).toEqual({ newProjectName: "Example" });
		expect(clipBodies[1]).not.toHaveProperty("clientRequestId");
		expect(clipBodies[2]).not.toHaveProperty("clientRequestId");
		expect(clipBodies[3]).not.toHaveProperty("clientRequestId");
	});

	it("uses the brand name as the clip's new project name", async () => {
		let clipBody = "";
		Reflect.set(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
			clipBody = String(init?.body);
			return Response.json({ brand: { id: "brand-one" } });
		});
		const gateway = await createOpenDesignGateway(credentialWorker());
		await gateway.clip({
			url: "https://example.com",
			title: "Example",
			html: "<html></html>",
			target: { kind: "brand", name: "Example Brand" },
		});
		expect(JSON.parse(clipBody).target).toEqual({ asBrand: true, newProjectName: "Example Brand" });
	});
});
