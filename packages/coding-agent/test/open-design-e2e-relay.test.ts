/**
 * End-to-end coverage for the browser relay's Open Design mount against a live daemon.
 *
 * The side panel reaches Open Design only through the relay: a paired extension gets a loopback base URL
 * and an opaque bearer minted to its live socket (never the daemon's own token), reads and writes with it,
 * and loses it when the socket goes away. This suite drives the real relay server over its real
 * `/ext` websocket and real HTTP routes with a live daemon behind it.
 *
 * External dependency: `OD_DAEMON_URL` (skipped when absent or unreachable).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { OpenDesignClient } from "@oh-my-pi/open-design";
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import { daemonUrlFromEnv, liveDaemonVersion } from "./open-design-e2e/harness";

const DAEMON_URL = daemonUrlFromEnv() ?? "";
const DAEMON_VERSION = await liveDaemonVersion(DAEMON_URL === "" ? undefined : DAEMON_URL);
const SKIP = DAEMON_VERSION === undefined;

/** The Chrome id of the suite's registered extension folder; the relay pairs only registered ids. */
let extensionId = "";
const extensionOrigin = () => `chrome-extension://${extensionId}`;

interface RelayMessage {
	t?: string;
	id?: number;
	ok?: boolean;
	result?: unknown;
}

describe.skipIf(SKIP)("browser relay Open Design mount against a live daemon", () => {
	let root: string;
	let relay: Bun.Subprocess<"pipe", "pipe", "pipe">;
	let port: number;
	let socket: WebSocket | undefined;
	let pairing: { baseUrl: string; token: string };
	let projectId: string;
	let callId = 0;
	/** Frames the relay pushed to the paired extension, awaited one at a time. */
	const frames: RelayMessage[] = [];
	const waiters: ((frame: RelayMessage) => void)[] = [];

	function nextFrame(): Promise<RelayMessage> {
		const pending = frames.shift();
		if (pending) return Promise.resolve(pending);
		const { promise, resolve } = Promise.withResolvers<RelayMessage>();
		waiters.push(resolve);
		return promise;
	}

	async function call(call_: Record<string, unknown>): Promise<RelayMessage> {
		callId += 1;
		socket?.send(JSON.stringify({ t: "call", id: callId, call: call_ }));
		for (;;) {
			const frame = await nextFrame();
			if (frame.t === "callResult" && frame.id === callId) return frame;
		}
	}

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-relay-e2e-"));
		const agentDir = path.join(root, "agent");
		const home = path.join(root, "home");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(home, { recursive: true });
		// One registered install: the relay admits an Open Design link only from an extension folder it knows,
		// and Chrome derives that id from the folder path.
		const extensionDir = path.join(root, "extension");
		await fs.mkdir(extensionDir, { recursive: true });
		await Bun.write(path.join(extensionDir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "omp" }));
		const registryFile = path.join(root, "relay-installs.json");
		await Bun.write(
			registryFile,
			JSON.stringify({ installs: [{ dir: extensionDir, ompVersion: null, writtenAt: Date.now() }] }),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ openDesign: { enabled: true, daemonUrl: DAEMON_URL, apiToken: "relay-daemon-token" } }),
		);
		relay = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "open-design-e2e/relay-host.ts")], {
			env: {
				PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				USERPROFILE: home,
				TMPDIR: Bun.env.TMPDIR ?? os.tmpdir(),
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
				PI_CODING_AGENT_DIR: agentDir,
				OMP_RELAY_E2E_REGISTRY: registryFile,
				OMP_RELAY_E2E_EXTENSION: extensionDir,
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		for await (const line of readLines(relay.stdout)) {
			const ready = /RELAY (\d+) ([a-p]{32})/.exec(new TextDecoder().decode(line));
			if (ready) {
				port = Number(ready[1]);
				extensionId = ready[2] ?? "";
				break;
			}
		}
		expect(port).toBeGreaterThan(0);

		// A project the panel can preview: the scope capability serves these bytes with no headers.
		projectId = crypto.randomUUID();
		await new OpenDesignClient({ daemonUrl: DAEMON_URL }).request("createProject", {
			body: { id: projectId, name: "Relay e2e project", skipDiscoveryBrief: true },
		});
		await new OpenDesignClient({ daemonUrl: DAEMON_URL }).request("clip", {
			body: {
				url: "https://example.com/relay-e2e",
				html: "<!doctype html><h1>relay-e2e</h1>",
				target: { projectId },
			},
		});
	}, 120_000);

	afterAll(async () => {
		socket?.close();
		try {
			relay?.stdin.end();
		} catch {
			// The child may have exited first.
		}
		relay?.kill();
		await relay?.exited;
		await new OpenDesignClient({ daemonUrl: DAEMON_URL }).request("deleteProject", { id: projectId }).catch(() => {});
		await fs.rm(root, { recursive: true, force: true }).catch(() => {});
	});

	it("pairs a real extension socket and hands it a loopback base URL with an opaque bearer", async () => {
		const url = `ws://127.0.0.1:${port}/ext`;
		const opened = Promise.withResolvers<void>();
		socket = new WebSocket(url, { headers: { Origin: extensionOrigin() } } as unknown as string[]);
		socket.onmessage = event => {
			const frame = JSON.parse(String(event.data)) as RelayMessage;
			const waiter = waiters.shift();
			if (waiter) waiter(frame);
			else frames.push(frame);
		};
		socket.addEventListener("open", () => opened.resolve());
		socket.addEventListener("error", event => opened.reject(new Error(`relay socket failed: ${String(event)}`)));
		await opened.promise;

		socket.send(
			JSON.stringify({
				t: "hello",
				instanceId: "open-design-e2e",
				userAgent: "test",
				browserVersion: "Chrome/151.0.0.0",
				discardedTabsProtocol: 1,
				panelProtocol: 1,
				tabs: [],
				attachedTabIds: [],
			}),
		);

		const answered = await call({ op: "openDesign" });
		expect(answered.ok).toBe(true);
		if (!isRecord(answered.result)) throw new Error("openDesign pairing did not answer with an object");
		const baseUrl = answered.result.baseUrl;
		const token = answered.result.token;
		if (typeof baseUrl !== "string" || typeof token !== "string") {
			throw new Error(`openDesign pairing returned ${JSON.stringify(answered.result)}`);
		}
		pairing = { baseUrl, token };
		expect(pairing.baseUrl).toBe(`http://127.0.0.1:${port}/api/open-design`);
		// The panel must never receive the daemon's own credential.
		expect(pairing.token).not.toBe("relay-daemon-token");
		expect(pairing.token.length).toBeGreaterThanOrEqual(24);
	}, 60_000);

	it("refuses the mount without the paired bearer or from a foreign origin", async () => {
		const url = `${pairing.baseUrl}/status`;
		const anonymous = await fetch(url);
		expect([401, 403]).toContain(anonymous.status);
		const foreign = await fetch(url, {
			headers: { origin: "http://evil.example", authorization: `Bearer ${pairing.token}` },
		});
		expect([401, 403]).toContain(foreign.status);
		expect(foreign.headers.get("access-control-allow-origin")).not.toBe("*");
	}, 60_000);

	it("reads and writes the daemon through the paired bearer", async () => {
		const headers = { origin: extensionOrigin(), authorization: `Bearer ${pairing.token}` };
		const status = await fetch(`${pairing.baseUrl}/status`, { headers });
		expect(status.status).toBe(200);
		const body = (await status.json()) as { reachable?: unknown; version?: unknown };
		expect(body.reachable).toBe(true);
		expect(body.version).toBe(DAEMON_VERSION);

		const projects = await fetch(`${pairing.baseUrl}/projects`, { headers });
		expect(projects.status).toBe(200);
		const listed = (await projects.json()) as { projects?: { id?: unknown }[] };
		expect(listed.projects?.some(project => project.id === projectId)).toBe(true);

		// A write goes through the paired bearer too, and the daemon persists it.
		const created = await fetch(`${pairing.baseUrl}/projects`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ name: "Relay created project" }),
		});
		expect(created.status).toBe(200);
		const createdBody = (await created.json()) as { project?: { id?: unknown; name?: unknown } };
		expect(createdBody.project?.name).toBe("Relay created project");
		if (typeof createdBody.project?.id === "string") {
			const removed = await fetch(`${pairing.baseUrl}/projects/${createdBody.project.id}`, {
				method: "DELETE",
				headers,
			});
			expect(removed.status).toBe(200);
		}
	}, 60_000);

	it("serves a minted preview scope to an iframe that sends no headers", async () => {
		const headers = { origin: extensionOrigin(), authorization: `Bearer ${pairing.token}` };
		const minted = await fetch(`${pairing.baseUrl}/projects/${projectId}/preview-scope`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ entry: "index.html" }),
		});
		expect(minted.status).toBe(200);
		const scope = (await minted.json()) as { scope?: unknown; url?: unknown };
		if (typeof scope.scope !== "string") throw new Error("preview-scope did not return a scope");
		expect(scope.url).toBe(`/api/open-design/preview/${scope.scope}/index.html`);

		const file = await fetch(`${pairing.baseUrl}/preview/${scope.scope}/index.html`);
		expect(file.status).toBe(200);
		expect(await file.text()).toContain("relay-e2e");
		expect(file.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
		expect(file.headers.get("x-content-type-options")).toBe("nosniff");
	}, 60_000);

	it("revokes the bearer and its preview scopes when the extension socket closes", async () => {
		const headers = { origin: extensionOrigin(), authorization: `Bearer ${pairing.token}` };
		const minted = await fetch(`${pairing.baseUrl}/projects/${projectId}/preview-scope`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: "{}",
		});
		const scope = (await minted.json()) as { scope?: unknown };
		if (typeof scope.scope !== "string") throw new Error("preview-scope did not return a scope");
		const closed = Promise.withResolvers<void>();
		socket?.addEventListener("close", () => closed.resolve());
		socket?.close();
		await closed.promise;

		// The relay learns of the close on its own side of the socket, so wait for the revocation it
		// reports rather than for a guessed duration.
		let revoked = 0;
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			revoked = (await fetch(`${pairing.baseUrl}/status`, { headers })).status;
			if (revoked === 401 || revoked === 403) break;
		}
		expect([401, 403]).toContain(revoked);
		const scoped = await fetch(`${pairing.baseUrl}/preview/${scope.scope}/index.html`);
		expect(scoped.status).toBe(404);
	}, 60_000);
});
