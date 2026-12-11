import { afterEach, describe, expect, it } from "bun:test";
import { createOpenDesignGateway } from "../extension/panel/open-design-gateway";
import type { OpenDesignRunInput } from "../extension/panel/open-design-model";
import type { WorkerClient } from "../extension/panel/worker-client";

const originalFetch = globalThis.fetch;
const credential = "ephemeral-test-value";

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
		});
		expect(target).toBe("http://127.0.0.1:43123/api/open-design/status");
		expect(target).not.toContain(credential);
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential}`);
		expect(init?.credentials).toBe("omit");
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
			if (authorizations.length === 1) return Response.json({ error: "expired" }, { status: 401 });
			return Response.json({ reachable: true, daemonUrl: "http://127.0.0.1:7456", version: null, auth: false });
		});

		const gateway = await createOpenDesignGateway(worker);
		await gateway.status();
		expect(credentialCalls).toBe(2);
		expect(authorizations).toEqual(["Bearer relay-1", "Bearer relay-2"]);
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
					scope: "scope-one",
					url: "/api/open-design/preview/scope-one/index.html",
					expiresAt: 1_800_000_000_000,
				});
			}
			throw new Error(`Unexpected request: ${target}`);
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		expect(await gateway.preview("project-one")).toEqual({
			contentType: "text/html; charset=utf-8",
			url: "http://127.0.0.1:43123/api/open-design/preview/scope-one/index.html",
			expiresAt: 1_800_000_000_000,
		});
		expect(JSON.parse(scopeBody)).toEqual({ entry: "index.html" });
		expect(requests.some(target => target.includes("/files/"))).toBe(false);
		expect(requests.some(target => target.includes("daemon://"))).toBe(false);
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

	it("consumes a staged plugin snapshot only after the project's next accepted run", async () => {
		const runBodies: Record<string, unknown>[] = [];
		let applyBody = "";
		Reflect.set(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const target = String(input);
			if (target.endsWith("/plugins/plugin-one/apply")) {
				applyBody = String(init?.body);
				return Response.json({ appliedPlugin: { snapshotId: "snapshot-one" } });
			}
			if (target.endsWith("/runs")) {
				runBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json({ runId: `run-${runBodies.length}` }, { status: 202 });
			}
			throw new Error(`Unexpected request: ${target}`);
		});

		const gateway = await createOpenDesignGateway(credentialWorker());
		await gateway.applyPlugin("project-one", "plugin-one");
		await gateway.startRun(runInput());
		await gateway.startRun(runInput());

		expect(JSON.parse(applyBody)).toEqual({ inputs: {} });
		expect(runBodies[0]?.appliedPluginSnapshotId).toBe("snapshot-one");
		expect(runBodies[0]?.message).toBe("Make a page");
		expect(runBodies[0]?.sessionMode).toBe("design");
		expect(runBodies[1]).not.toHaveProperty("appliedPluginSnapshotId");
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
