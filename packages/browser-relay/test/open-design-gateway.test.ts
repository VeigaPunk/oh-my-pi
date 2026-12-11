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
