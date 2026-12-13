/**
 * End-to-end coverage for the Open Design surface of the stats dashboard: a real
 * dashboard process (`startServer`) proxying a real Open Design daemon.
 *
 * Skips unless `OMP_E2E_OD_URL` names a reachable Open Design daemon (the lane
 * runner `scripts/e2e-open-design.ts` starts one and sets it). Nothing here
 * reaches the network: media generation uses the daemon's own stub renderer, so
 * the run costs nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	OPEN_DESIGN_TOKEN_HEADER,
	OPEN_DESIGN_TOKEN_STALE_HEADER,
	STATS_ACTION_HEADER,
	startServer,
	type StatsServerHandle,
} from "../../src/server";
import { installStatsTestIsolation } from "../helpers/temp-agent";
import { cspDirectives } from "./csp";

installStatsTestIsolation("pi-stats-e2e-open-design-");

const daemonUrl = process.env.OMP_E2E_OD_URL?.trim() ?? "";
/**
 * The daemon must itself be started with `OD_MEDIA_ALLOW_STUBS=1` to render placeholders, so without the operator's
 * opt-in these cases skip at registration (a visible skip) instead of failing.
 */
const mediaStubs = process.env.OMP_E2E_MEDIA_STUBS === "1";
/** Fixed port for the restart scenario; the lane reserves 17520-17529 for this worktree. */
const RESTART_PORT = Number(process.env.OMP_E2E_RESTART_PORT ?? 17522);

const unique = () => crypto.randomUUID().slice(0, 8);

interface Json {
	[key: string]: unknown;
}

async function json(response: Response): Promise<Json> {
	return (await response.json()) as Json;
}

describe.skipIf(daemonUrl === "")("Open Design dashboard proxy e2e", () => {
	let server: StatsServerHandle;
	let token = "";

	function origin(): string {
		return `http://127.0.0.1:${server.port}`;
	}

	/** A read through the proxy as the dashboard page would make it. */
	async function read(routePath: string, headers: Record<string, string> = {}): Promise<Response> {
		return fetch(`${origin()}/api/open-design${routePath}`, { headers: { origin: origin(), ...headers } });
	}

	/** A write through the proxy: exact origin, the action header and the page's write token. */
	async function write(
		routePath: string,
		body: unknown,
		options: { token?: string | null; action?: boolean } = {},
	): Promise<Response> {
		const writeToken = options.token === undefined ? token : options.token;
		const headers: Record<string, string> = { origin: origin(), "content-type": "application/json" };
		if (options.action !== false) headers[STATS_ACTION_HEADER] = "1";
		if (writeToken !== null) headers[OPEN_DESIGN_TOKEN_HEADER] = writeToken;
		return fetch(`${origin()}/api/open-design${routePath}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
	}

	/** The daemon's own task list for a project, read around the proxy. */
	async function daemonTasks(projectId: string): Promise<Json[]> {
		const response = await fetch(`${daemonUrl}/api/projects/${projectId}/media/tasks?includeDone=1`, {
			signal: AbortSignal.timeout(15_000),
		});
		const body = await json(response);
		return Array.isArray(body.tasks) ? (body.tasks as Json[]) : [];
	}

	beforeAll(async () => {
		const probe = await fetch(`${daemonUrl}/api/version`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
		if (probe?.ok !== true) throw new Error(`OMP_E2E_OD_URL is not a reachable daemon: ${daemonUrl}`);
		server = await startServer(0, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
		const session = await read("/session");
		expect(session.status).toBe(200);
		token = String((await json(session)).token);
		expect(token.length).toBeGreaterThan(20);
	});

	afterAll(() => {
		server?.stop();
	});

	describe("proxy access rules", () => {
		it("answers the dashboard's own page and refuses every other caller", async () => {
			expect((await read("/status")).status).toBe(200);

			const foreign = await fetch(`${origin()}/api/open-design/status`, {
				headers: { origin: "https://evil.test" },
			});
			expect(foreign.status).toBe(403);
			expect(await foreign.text()).toContain("own origin");

			const proxied = await read("/status", { "x-forwarded-for": "203.0.113.7" });
			expect(proxied.status).toBe(403);
			expect(await proxied.text()).toContain("proxied");

			const wrongHost = await fetch(`${origin()}/api/open-design/status`, { headers: { Host: "localhost" } });
			expect(wrongHost.status).toBe(403);
			expect(await wrongHost.text()).toContain("127.0.0.1");

			const crossSite = await read("/status", { "sec-fetch-site": "cross-site" });
			expect(crossSite.status).toBe(403);
		});

		it("gates every write on the per-process token, and flags a stale one", async () => {
			const tokenless = await write("/projects", { name: `no-token-${unique()}` }, { token: null });
			expect(tokenless.status).toBe(403);
			expect(tokenless.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");

			const stale = await write("/projects", { name: `stale-${unique()}` }, { token: "not-the-token" });
			expect(stale.status).toBe(403);
			expect(stale.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");

			// A correct token with no action header is refused without the stale signal: re-reading the session
			// would not help, and the page must not retry.
			const noAction = await write("/projects", { name: `no-action-${unique()}` }, { action: false });
			expect(noAction.status).toBe(403);
			expect(noAction.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBeNull();

			const session = await read("/session");
			expect(session.headers.get("cache-control")).toBe("no-store");
			expect(session.headers.get("x-content-type-options")).toBe("nosniff");
			const post = await fetch(`${origin()}/api/open-design/session`, {
				method: "POST",
				headers: { origin: origin() },
			});
			expect(post.status).toBe(405);
			expect(post.headers.get("allow")).toBe("GET");
		});
	});

	describe("workspace", () => {
		it("imports a folder, then serves its project, files and sandboxed scoped preview", async () => {
			using folder = TempDir.createSync("pi-stats-e2e-project-");
			await Bun.write(
				path.join(folder.path(), "index.html"),
				'<!doctype html><html><body><h1 id="e2e">scoped preview</h1><script>document.body.dataset.ran="1"</script></body></html>',
			);
			const imported = await write("/import/folder", {
				baseDir: folder.path(),
				name: `e2e ${unique()}`,
			});
			expect(imported.status).toBe(200);
			const projectId = String(((await json(imported)).project as Json).id);

			const project = await read(`/projects/${encodeURIComponent(projectId)}`);
			expect(project.status).toBe(200);

			const files = await read(`/projects/${encodeURIComponent(projectId)}/files`);
			expect(files.status).toBe(200);
			const names = ((await json(files)).files as Json[]).map(entry => String(entry.path));
			expect(names).toContain("index.html");

			const mint = await write(`/projects/${encodeURIComponent(projectId)}/preview-scope`, { entry: "index.html" });
			expect(mint.status).toBe(200);
			const minted = await json(mint);
			const scopeUrl = String(minted.url);
			expect(scopeUrl.startsWith("/api/open-design/preview/")).toBe(true);
			const expiresAt = Number(minted.expiresAt);
			expect(expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);
			expect(expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60_000);

			// A scope URL is an iframe navigation: no Origin, no headers, only the unguessable scope.
			const scoped = await fetch(`${origin()}${scopeUrl}`);
			expect(scoped.status).toBe(200);
			// Hardening directives may be added around it; losing the sandbox may not happen.
			expect(cspDirectives(scoped.headers.get("content-security-policy"))).toContain("sandbox allow-scripts");
			expect(scoped.headers.get("referrer-policy")).toBe("no-referrer");
			expect(scoped.headers.get("x-content-type-options")).toBe("nosniff");
			expect(await scoped.text()).toContain("scoped preview");

			// The scope is bound to its own project: reaching another project's directory is a bare 404.
			const escape = await fetch(`${origin()}${scopeUrl.replace(/\/index\.html$/, "/../../secret.txt")}`);
			expect(escape.status).toBe(404);
		});

		it("mints a scope only for a write-authorized caller", async () => {
			// The right origin and action header but no write token: the page may recover by re-reading its token.
			const denied = await fetch(`${origin()}/api/open-design/projects/any-project/preview-scope`, {
				method: "POST",
				headers: {
					origin: origin(),
					"content-type": "application/json",
					[STATS_ACTION_HEADER]: "1",
				},
				body: JSON.stringify({ entry: "index.html" }),
			});
			expect(denied.status).toBe(403);
			expect(denied.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");

			// A foreign page cannot mint one even with its own origin saying so.
			const foreign = await fetch(`${origin()}/api/open-design/projects/any-project/preview-scope`, {
				method: "POST",
				headers: { origin: "https://evil.test", "content-type": "application/json" },
				body: JSON.stringify({ entry: "index.html" }),
			});
			expect(foreign.status).toBe(403);
		});

		it("reaches a user design system whose id contains a colon", async () => {
			using source = TempDir.createSync("pi-stats-e2e-ds-");
			await Bun.write(path.join(source.path(), "DESIGN.md"), "# E2E design system\n\nAccent: #c62a4a\n");
			await Bun.write(path.join(source.path(), "tokens.css"), ":root { --brand-accent: #c62a4a; }\n");
			await Bun.write(
				path.join(source.path(), "package.json"),
				JSON.stringify({ name: `e2e-ds-${unique()}`, version: "1.0.0" }),
			);

			const imported = await write("/design-systems/import", { source: "local", baseDir: source.path() });
			expect(imported.status).toBe(201);
			const importedSystem = (await json(imported)).designSystem as Json;
			const id = String(importedSystem.id);
			expect(id.startsWith("user:")).toBe(true);

			// The colon must survive the proxy's path decoding, not be rejected before the daemon is asked.
			const detail = await read(`/design-systems/${encodeURIComponent(id)}`);
			expect(detail.status).toBe(200);
			expect(String(((await json(detail)).designSystem as Json).id)).toBe(id);
			expect((await read(`/design-systems/${encodeURIComponent(id)}/showcase`)).status).toBe(200);

			const preview = await read(`/design-systems/${encodeURIComponent(id)}/preview`);
			expect(preview.status).toBe(200);
			// Hardening directives may be added around it; losing the sandbox may not happen.
			expect(cspDirectives(preview.headers.get("content-security-policy"))).toContain("sandbox allow-scripts");
		});

		it("lists runs, catalogs and the export manifest of a real project", async () => {
			using folder = TempDir.createSync("pi-stats-e2e-export-");
			await Bun.write(path.join(folder.path(), "index.html"), "<!doctype html><h1>export me</h1>");
			const imported = await write("/import/folder", { baseDir: folder.path(), name: `e2e export ${unique()}` });
			expect(imported.status).toBe(200);
			const projectId = String(((await json(imported)).project as Json).id);

			for (const routePath of ["/projects", "/runs", "/design-systems", "/skills", "/plugins", "/templates"]) {
				expect((await read(routePath)).status).toBe(200);
			}
			const manifest = await read(`/projects/${encodeURIComponent(projectId)}/export/manifest`);
			expect(manifest.status).toBe(200);
			const exported = await write(`/projects/${encodeURIComponent(projectId)}/export`, { format: "html" });
			expect(exported.status).toBe(200);
			expect(exported.headers.get("content-disposition") ?? "").toContain("attachment");
		});
	});

	describe("media", () => {
		/** A project of this test's own, so task-list counts are not shared with other runs. */
		async function newProject(): Promise<string> {
			const created = await write("/projects", { name: `media ${unique()}` });
			expect(created.status).toBe(200);
			return String(((await json(created)).project as Json).id);
		}

		it.skipIf(!mediaStubs)(
			"refuses a generation without a literal confirm and never reaches the daemon",
			async () => {
				const projectId = await newProject();
				const before = await daemonTasks(projectId);
				const body = { surface: "video", model: "minimax-video-01", prompt: "unconfirmed generation" };

				const missing = await write(`/projects/${encodeURIComponent(projectId)}/media/generate`, body);
				expect(missing.status).toBe(400);
				expect(JSON.stringify(await json(missing))).toContain("confirm");

				const rejected = await write(`/projects/${encodeURIComponent(projectId)}/media/generate`, {
					...body,
					confirm: false,
				});
				expect(rejected.status).toBe(400);

				// The daemon itself accepts a confirm-less body, so an unchanged task list is what proves the proxy
				// refused before it forwarded anything: nothing was reserved and nothing can be charged.
				expect(await daemonTasks(projectId)).toHaveLength(before.length);
			},
		);

		it.skipIf(!mediaStubs)(
			"generates a placeholder task, polls it with nextSince, and stopping the watch cancels nothing",
			async () => {
				const projectId = await newProject();
				// `providerId` is not part of the generation body: the daemon derives the provider from the model id,
				// and the proxy rejects any field outside its closed shape.
				const created = await write(`/projects/${encodeURIComponent(projectId)}/media/generate`, {
					surface: "video",
					model: "minimax-video-01",
					prompt: "e2e placeholder",
					confirm: true,
				});
				expect([200, 202]).toContain(created.status);
				const receipt = await json(created);
				const taskId = String(receipt.taskId);
				expect(taskId.length).toBeGreaterThan(10);

				const first = await write(`/media/tasks/${encodeURIComponent(taskId)}/wait`, { since: 0, timeoutMs: 2000 });
				expect(first.status).toBe(200);
				const snapshot = await json(first);
				expect(snapshot.status).toBe("done");
				const file = snapshot.file as Json;
				// The stub renderer's placeholder is what the Media tab warns about: synthetic media that is not a
				// deliverable, produced with no provider call and therefore no charge.
				expect(file.intentionalStub).toBe(true);
				expect(file.usedStubFallback).toBe(false);
				expect(file.providerId).toBe("minimax");

				// Resume from the cursor the daemon returned: a repeated poll is idempotent and terminal.
				const resumed = await write(`/media/tasks/${encodeURIComponent(taskId)}/wait`, {
					since: Number(snapshot.nextSince),
					timeoutMs: 1000,
				});
				expect(resumed.status).toBe(200);
				expect((await json(resumed)).status).toBe("done");

				// Stop watching: abandon a pending long poll, then read the daemon directly. The wait route is a read,
				// so nothing was cancelled and the placeholder file is still there.
				const controller = new AbortController();
				const pending = fetch(`${origin()}/api/open-design/media/tasks/${encodeURIComponent(taskId)}/wait`, {
					method: "POST",
					headers: {
						origin: origin(),
						"content-type": "application/json",
						[STATS_ACTION_HEADER]: "1",
						[OPEN_DESIGN_TOKEN_HEADER]: token,
					},
					body: JSON.stringify({ since: 0, timeoutMs: 25_000 }),
					signal: controller.signal,
				});
				controller.abort();
				await expect(pending).rejects.toThrow();

				const tasks = await daemonTasks(projectId);
				const task = tasks.find(entry => String(entry.taskId) === taskId);
				expect(task?.status).toBe("done");
				expect(String((task?.file as Json | undefined)?.name)).toBe(String(file.name));
			},
		);

		it("serves the static media catalog the Media tab renders", async () => {
			const models = await read("/media/models");
			expect(models.status).toBe(200);
			const catalog = await json(models);
			for (const surface of ["image", "video"]) {
				expect(Array.isArray(catalog[surface])).toBe(true);
				expect((catalog[surface] as Json[]).length).toBeGreaterThan(0);
			}
			expect(Array.isArray(catalog.providers)).toBe(true);
		});
	});

	describe("restart", () => {
		it("flags the previous process's token as stale, and a re-read recovers the page", async () => {
			const first = await startServer(RESTART_PORT, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
			let staleToken = "";
			try {
				const session = await fetch(`http://127.0.0.1:${first.port}/api/open-design/session`, {
					headers: { origin: `http://127.0.0.1:${first.port}` },
				});
				expect(session.status).toBe(200);
				staleToken = String((await json(session)).token);
			} finally {
				first.stop();
			}

			const second = await startServer(RESTART_PORT, "127.0.0.1", { openDesignDaemonUrl: daemonUrl });
			try {
				const pageOrigin = `http://127.0.0.1:${second.port}`;
				const writeWith = async (writeToken: string): Promise<Response> =>
					fetch(`${pageOrigin}/api/open-design/projects`, {
						method: "POST",
						headers: {
							origin: pageOrigin,
							"content-type": "application/json",
							[STATS_ACTION_HEADER]: "1",
							[OPEN_DESIGN_TOKEN_HEADER]: writeToken,
						},
						body: JSON.stringify({ name: `after restart ${unique()}` }),
					});

				const refused = await writeWith(staleToken);
				expect(refused.status).toBe(403);
				expect(refused.headers.get(OPEN_DESIGN_TOKEN_STALE_HEADER)).toBe("1");

				const fresh = await fetch(`${pageOrigin}/api/open-design/session`, { headers: { origin: pageOrigin } });
				const freshToken = String((await json(fresh)).token);
				expect(freshToken).not.toBe(staleToken);
				expect((await writeWith(freshToken)).status).toBe(200);
			} finally {
				second.stop();
			}
		});
	});
});
