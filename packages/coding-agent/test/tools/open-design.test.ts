/**
 * `open_design` tool: operator-only gating, per-action approval tiers, real
 * calls against an in-process fake daemon, waitRun polling, error propagation,
 * local export output and the bounded thumbnail helper.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { OPEN_DESIGN_ROUTES } from "@oh-my-pi/open-design/contract";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { OpenDesignTool } from "@oh-my-pi/pi-coding-agent/tools/open-design";
import { openDesignThumbnail } from "@oh-my-pi/pi-coding-agent/tools/open-design-thumbnail";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { openDesignPresenter } from "../../src/ui/tools/open-design";
import { resultText, toolSession } from "../helpers/Ucodingagen5";

const DAEMON_VERSION = "0.27.4";
/** Actions that launch daemon-owned work and therefore sit above plain state writes. */
const EXEC_ACTIONS: Record<string, true> = {
	startRun: true,
	generate_media: true,
	installPlugin: true,
	applyPlugin: true,
	runRoutine: true,
	deploy: true,
	critique: true,
	refreshLiveArtifact: true,
	extractBrand: true,
	importFolder: true,
};
const TOKEN = "od-test-token-not-a-real-credential";

interface LoggedRequest {
	method: string;
	path: string;
	authorization: string | null;
}

interface FakeDaemon {
	url: string;
	requests: LoggedRequest[];
	close(): Promise<void>;
}

/** Start a real local HTTP server so the client speaks over fetch, not a mock. */
function startFakeDaemon(
	handler: (request: Request, state: { runPolls: number }) => Response | Promise<Response>,
): FakeDaemon {
	const requests: LoggedRequest[] = [];
	const state = { runPolls: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			requests.push({
				method: request.method,
				path: url.pathname,
				authorization: request.headers.get("authorization"),
			});
			return handler(request, state);
		},
	});
	return { url: server.url.origin, requests, close: () => server.stop(true) };
}

const PROJECT = {
	id: "p1",
	name: "Launch deck",
	skillId: null,
	designSystemId: "agentic",
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_100_000,
	status: { value: "succeeded" as const },
	// Daemon-private fields that must not reach agent-visible details.
	metadata: { baseDir: "/srv/open-design/private" },
	resolvedDir: "/srv/open-design/private",
};

const DESIGN_SYSTEM = {
	id: "agentic",
	title: "Agentic",
	category: "Themed & Unique",
	summary: "Bundled Open Design package for Agentic.",
	swatches: ["#ffffff", "#111827"],
	surface: "web" as const,
	source: "built-in" as const,
	status: "published" as const,
};

const DESIGN_SYSTEM_DETAIL = {
	...DESIGN_SYSTEM,
	body: "# Agentic\n\nEditorial, high-contrast, restrained.",
};

function runRecord(status: "queued" | "running" | "succeeded" | "canceled", updatedAt = 2) {
	return {
		id: "r1",
		projectId: "p1",
		conversationId: null,
		assistantMessageId: null,
		agentId: null,
		status,
		createdAt: 1,
		updatedAt,
	};
}

const EXPORT_BODY = "<!doctype html><title>Launch deck</title><h1>Exported</h1>";

/** Fake daemon routes the tool exercises; every other route is a 404. */
function standardDaemon(): FakeDaemon {
	return startFakeDaemon((request, state) => {
		const url = new URL(request.url);
		switch (`${request.method} ${url.pathname}`) {
			case `GET /api/health`:
				return Response.json({ ok: true, version: DAEMON_VERSION });
			case `GET /api/version`:
				return Response.json({ version: { version: DAEMON_VERSION } });
			case `GET /api/projects`:
				return Response.json({ projects: [PROJECT] });
			case `GET /api/design-systems/agentic`:
				return Response.json({ ...DESIGN_SYSTEM_DETAIL, designSystem: DESIGN_SYSTEM_DETAIL });
			case `GET /api/runs/r1`:
				state.runPolls++;
				return Response.json(runRecord(state.runPolls >= 2 ? "succeeded" : "running", state.runPolls + 1));
			case `POST /api/projects/p1/export`:
				return new Response(EXPORT_BODY, {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-disposition": 'attachment; filename="launch-deck.html"',
					},
				});
			default:
				return Response.json(
					{ error: { code: "NOT_FOUND", message: "fake daemon has no such route" } },
					{ status: 404 },
				);
		}
	});
}

/** Set the daemon token for one test and restore whatever the environment had before. */
function withDaemonToken(token: string): () => void {
	const previous = process.env.OD_API_TOKEN;
	process.env.OD_API_TOKEN = token;
	return () => {
		if (previous === undefined) delete process.env.OD_API_TOKEN;
		else process.env.OD_API_TOKEN = previous;
	};
}

function sessionFor(daemonUrl: string, cwd: string) {
	return toolSession(cwd, {
		settings: Settings.isolated({
			"openDesign.enabled": true,
			"openDesign.daemonUrl": daemonUrl,
		}),
	});
}

function enabledTool(daemonUrl: string, cwd: string): OpenDesignTool {
	const tool = OpenDesignTool.createIf(sessionFor(daemonUrl, cwd));
	if (!tool) throw new Error("open_design did not activate for operator-enabled settings");
	return tool;
}

function approvalTier(tool: OpenDesignTool, args: Record<string, unknown>): string {
	const approval = tool.approval;
	if (typeof approval !== "function") throw new Error("open_design must choose its approval tier per call");
	const decision = approval(args);
	return typeof decision === "string" ? decision : decision.tier;
}

let scratch: string;

beforeEach(async () => {
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-"));
});

afterEach(async () => {
	await fs.rm(scratch, { recursive: true, force: true });
});

describe("open_design activation", () => {
	it("is off by default and activates only through operator-authorized settings", () => {
		expect(OpenDesignTool.createIf(toolSession(scratch, { settings: Settings.isolated() }))).toBeNull();

		const settings = Settings.isolated({ "openDesign.enabled": true });
		const enabled = toolSession(scratch, { settings });
		expect(OpenDesignTool.createIf(enabled)).toBeInstanceOf(OpenDesignTool);

		// A project-derived layer reporting the setting on must not activate the tool.
		spyOn(settings, "grantAuthority").mockReturnValue(Settings.isolated());
		expect(OpenDesignTool.createIf(enabled)).toBeNull();
	});

	it("exposes media tool names, waitRun and the other proxy actions without daemon overrides", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		const schema = tool.parameters;
		for (const action of Object.keys(OPEN_DESIGN_ROUTES)) {
			const exposed = !["runEvents", "generateMedia", "waitMediaTask"].includes(action);
			expect(schema({ action }) instanceof type.errors).toBe(!exposed);
		}
		for (const action of ["generate_media", "wait_media_task"]) {
			expect(schema({ action }) instanceof type.errors).toBe(false);
		}
		expect(schema({ action: "waitRun", id: "r1" }) instanceof type.errors).toBe(false);
		expect(
			schema({
				action: "status",
				id: "p1",
				name: "index.html",
				query: { projectId: "p1" },
				body: {},
				input: "design.zip",
				output: "export.html",
				timeoutMs: 1_000,
			}) instanceof type.errors,
		).toBe(false);

		const jsonSchema = schema.toJsonSchema() as { properties?: Record<string, unknown> };
		const declared = Object.keys(jsonSchema.properties ?? {}).sort();
		expect(declared).toEqual(["action", "body", "id", "input", "name", "output", "query", "timeoutMs"]);
		for (const forbidden of ["daemonUrl", "url", "token", "authorization"]) {
			expect(declared).not.toContain(forbidden);
		}
		// `strict` makes the model-side schema reject undeclared arguments on the wire.
		expect(tool.strict).toBe(true);
	});

	it("classifies GETs as read, state mutations as write and agent work as exec", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		for (const [action, route] of Object.entries(OPEN_DESIGN_ROUTES)) {
			if (action === "runEvents") continue;
			const name =
				action === "generateMedia" ? "generate_media" : action === "waitMediaTask" ? "wait_media_task" : action;
			const expected =
				route.method === "GET" || name === "wait_media_task"
					? "read"
					: EXEC_ACTIONS[name] === true
						? "exec"
						: "write";
			expect(approvalTier(tool, { action: name })).toBe(expected);
		}
		// A local design-system import reads a host directory, so it is exec only for that source.
		expect(approvalTier(tool, { action: "importDesignSystem", body: { source: "local", baseDir: "/tmp/x" } })).toBe(
			"exec",
		);
		expect(approvalTier(tool, { action: "importDesignSystem", body: { source: "github", url: "https://x" } })).toBe(
			"write",
		);
		expect(approvalTier(tool, { action: "waitRun", id: "r1" })).toBe("read");
	});
});

describe("open_design against a fake daemon", () => {
	it("requires approval before a single media submission, then polls progress and returns the project file", async () => {
		const receipt = { taskId: "t1", status: "running", startedAt: 10 };
		const file = { name: "assets/kite.png", size: 4332, mime: "image/png" };
		const submitted: unknown[] = [];
		const daemon = startFakeDaemon(async request => {
			const url = new URL(request.url);
			if (url.pathname === "/api/media/models") {
				return Response.json({
					source: "account_workspace_catalogue",
					image: [{ id: "workspace/illustration" }],
					video: [],
				});
			}
			submitted.push(await request.json());
			if (url.pathname === "/api/projects/p1/media/generate") return Response.json(receipt, { status: 202 });
			if (url.pathname !== "/api/media/tasks/t1/wait") return new Response(null, { status: 404 });
			if (submitted.length === 2)
				return Response.json({ ...receipt, nextSince: 1, endedAt: null, progress: ["drawing"] });
			return Response.json({ ...receipt, status: "done", nextSince: 2, endedAt: 42, progress: ["saved"], file });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const models = await tool.execute("models", {
				action: "mediaModels",
				query: { cloud: "true", projectId: "p1" },
			});
			expect(resultText(models)).toContain("workspace/illustration");
			const body = {
				model: "workspace/illustration",
				surface: "image",
				image: "refs/seed.jpg",
				prompt: "kite over water",
			};
			const args = { action: "generate_media", id: "p1" } as const;
			for (const invalid of [body, { ...body, confirm: false }]) {
				const rejection = await tool.execute("reject", { ...args, body: invalid });
				expect(rejection.isError).toBe(true);
				expect(rejection.details).toMatchObject({ kind: "error", code: "BAD_REQUEST" });
			}
			expect(submitted).toHaveLength(0);
			const approval = tool.formatApprovalDetails({ ...args, body }).join(" ");
			expect(approval).toContain("may incur charges");
			expect(approval).toContain("workspace/illustration");
			expect(approval).not.toContain(body.prompt);
			const accepted = await tool.execute("submit", { ...args, body: { ...body, confirm: true } });
			expect(accepted.details).toMatchObject({ kind: "mediaTask", projectId: "p1", task: receipt });
			expect(resultText(accepted)).toContain("wait_media_task");
			expect(submitted).toEqual([body]);
			const wait = { action: "wait_media_task", id: "t1" } as const;
			const running = await tool.execute("progress", { ...wait, body: { timeoutMs: 50000 } });
			expect(resultText(running)).toContain("body.since=1");
			expect(resultText(running)).not.toContain("done");
			const done = await tool.execute("finish", { ...wait, body: { since: 1, timeoutMs: 0 } });
			expect(done.details).toMatchObject({ kind: "mediaTask", task: { status: "done", file } });
			expect(resultText(done)).toContain(file.name);
			expect(submitted).toEqual([body, { since: 0, timeoutMs: 25000 }, { since: 1, timeoutMs: 0 }]);
			const view = openDesignPresenter.result?.(
				done,
				{ expanded: true, isPartial: false, argsComplete: true, executionStarted: true },
				wait,
			);
			expect(view?.term).toMatchObject({ action: "wait media task", subject: "t1", facts: ["done"] });
			expect(JSON.stringify(view?.term)).toContain(file.name);
		} finally {
			await daemon.close();
		}
	});

	it("reports classified provider failures without resubmitting or disclosing provider credentials", async () => {
		const daemon = startFakeDaemon(() =>
			Response.json({
				taskId: "t1",
				status: "failed",
				startedAt: 1,
				endedAt: 2,
				nextSince: 1,
				progress: ["Bearer sensitive-value"],
				error: { code: "WAIVER", message: "apiKey=private-value", nextStep: "confirm-paid-resubmission" },
			}),
		);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("wait", { action: "wait_media_task", id: "t1" });
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({
				kind: "mediaTask",
				task: { status: "failed", error: { nextStep: "confirm-paid-resubmission" } },
			});
			expect(resultText(result)).toContain("confirm-paid-resubmission");
			expect(JSON.stringify(result)).not.toContain("sensitive-value");
			expect(JSON.stringify(result)).not.toContain("private-value");
			expect(daemon.requests.map(request => request.path)).toEqual(["/api/media/tasks/t1/wait"]);
		} finally {
			await daemon.close();
		}
	});

	it("reports status without echoing the daemon token", async () => {
		const daemon = standardDaemon();
		const restoreToken = withDaemonToken(TOKEN);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("status", { action: "status" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			expect(details?.kind).toBe("status");
			if (details?.kind !== "status") throw new Error("expected status details");
			expect(details.status.reachable).toBe(true);
			expect(new URL(details.status.daemonUrl).origin).toBe(daemon.url);
			expect(details.status.version).toBe(DAEMON_VERSION);
			expect(details.status.auth).toBe(true);
			expect(resultText(result)).not.toContain(TOKEN);
			expect(JSON.stringify(details)).not.toContain(TOKEN);
			expect(daemon.requests.some(request => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
		} finally {
			restoreToken();
			await daemon.close();
		}
	});

	it("lists projects and strips daemon-private paths from details", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("projects", { action: "projects" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			expect(details?.kind).toBe("projectList");
			if (details?.kind !== "projectList") throw new Error("expected projectList details");
			expect(details.projects.map(project => project.id)).toEqual(["p1"]);
			expect(JSON.stringify(details)).not.toContain("/srv/open-design/private");
		} finally {
			await daemon.close();
		}
	});

	it("returns a design system and tolerates an unavailable optional preview", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("designSystem", { action: "designSystem", id: "agentic" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			expect(details?.kind).toBe("designSystem");
			if (details?.kind !== "designSystem") throw new Error("expected designSystem details");
			expect(details.designSystem.id).toBe("agentic");
			expect(details.designSystem.title).toBe("Agentic");
			expect(details.previewUrl).toBe("/design-systems/agentic/preview");
		} finally {
			await daemon.close();
		}
	});

	it("polls waitRun to a real terminal state and stops polling", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("waitRun", { action: "waitRun", id: "r1", timeoutMs: 5_000 });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			expect(details?.kind).toBe("run");
			if (details?.kind !== "run") throw new Error("expected run details");
			expect(details.run.status).toBe("succeeded");
			// Exactly one request per observed state: polling stopped at the terminal run.
			expect(daemon.requests.filter(request => request.path === "/api/runs/r1")).toHaveLength(2);
		} finally {
			await daemon.close();
		}
	});

	it("bounds waitRun by its timeout", async () => {
		const daemon = startFakeDaemon(() => Response.json(runRecord("running")));
		try {
			const tool = enabledTool(daemon.url, scratch);
			const startedAt = Bun.nanoseconds();
			const result = await tool.execute("waitRun", { action: "waitRun", id: "r1", timeoutMs: 150 });
			const elapsedMs = (Bun.nanoseconds() - startedAt) / 1_000_000;
			expect(elapsedMs).toBeLessThan(3_000);
			// Either the last snapshot or a timeout error is acceptable; polling must stop.
			if (result.isError) {
				expect(result.details?.kind).toBe("error");
			} else {
				expect(result.details?.kind).toBe("run");
			}
			expect(daemon.requests.length).toBeGreaterThan(0);
		} finally {
			await daemon.close();
		}
	});

	it("maps daemon denial to error details without leaking credentials or internals", async () => {
		const daemon = startFakeDaemon(() =>
			Response.json({ error: { code: "FORBIDDEN", message: "denied by fake policy" } }, { status: 403 }),
		);
		const restoreToken = withDaemonToken(TOKEN);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("projects", { action: "projects" });
			expect(result.isError).toBe(true);
			const details = result.details;
			expect(details?.kind).toBe("error");
			if (details?.kind !== "error") throw new Error("expected error details");
			expect(details.code).toBe("FORBIDDEN");
			expect(details.message.length).toBeGreaterThan(0);
			expect(resultText(result)).not.toContain(TOKEN);
			expect(JSON.stringify(details)).not.toContain(TOKEN);
			expect(resultText(result)).not.toContain(scratch);
		} finally {
			restoreToken();
			await daemon.close();
		}
	});

	it("reports an unreachable daemon as a status, not an exception", async () => {
		const daemon = standardDaemon();
		const url = daemon.url;
		await daemon.close();
		const tool = enabledTool(url, scratch);
		const result = await tool.execute("status", { action: "status" });
		expect(result.isError).toBeUndefined();
		const details = result.details;
		expect(details?.kind).toBe("status");
		if (details?.kind !== "status") throw new Error("expected status details");
		expect(details.status.reachable).toBe(false);
	});

	it("propagates an unreachable daemon for a data action as UNREACHABLE", async () => {
		const daemon = standardDaemon();
		const url = daemon.url;
		await daemon.close();
		const tool = enabledTool(url, scratch);
		const result = await tool.execute("projects", { action: "projects" });
		expect(result.isError).toBe(true);
		const details = result.details;
		expect(details?.kind).toBe("error");
		if (details?.kind !== "error") throw new Error("expected error details");
		expect(details.code).toBe("UNREACHABLE");
		expect(resultText(result)).not.toContain(scratch);
	});
});

describe("open_design export output", () => {
	it("requires an explicit output path before touching the daemon", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("export", {
				action: "exportProject",
				id: "p1",
				body: { format: "html", fileName: "index.html" },
			});
			expect(result.isError).toBe(true);
			const details = result.details;
			expect(details?.kind).toBe("error");
			if (details?.kind !== "error") throw new Error("expected error details");
			expect(details.message).toMatch(/output/);
			expect(daemon.requests).toHaveLength(0);
		} finally {
			await daemon.close();
		}
	});

	it("streams the export into an explicit output file and reports bounded metadata", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const output = path.join(scratch, "launch-deck.html");
			const result = await tool.execute("export", {
				action: "exportProject",
				id: "p1",
				body: { format: "html", fileName: "index.html" },
				output,
			});
			expect(result.isError).toBeUndefined();
			const details = result.details;
			expect(details?.kind).toBe("export");
			if (details?.kind !== "export") throw new Error("expected export details");
			expect(details.format).toBe("html");
			expect(details.bytes).toBe(Buffer.byteLength(EXPORT_BODY, "utf8"));
			expect(details.fileName).toBe("launch-deck.html");
			expect(await Bun.file(output).text()).toBe(EXPORT_BODY);
			expect(daemon.requests).toContainEqual(
				expect.objectContaining({ method: "POST", path: "/api/projects/p1/export" }),
			);
			// The agent gets metadata, never the whole export body.
			expect(resultText(result)).not.toContain(EXPORT_BODY);
		} finally {
			await daemon.close();
		}
	});

	it("refuses to overwrite an existing output file", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const output = path.join(scratch, "existing.html");
			await Bun.write(output, "keep me");
			const params = {
				action: "exportProject" as const,
				id: "p1",
				body: { format: "html", fileName: "index.html" },
				output,
			};
			const result = await tool.execute("export", params);
			expect(result.isError).toBe(true);
			const details = result.details;
			expect(details?.kind).toBe("error");
			if (details?.kind !== "error") throw new Error("expected error details");
			expect(details.code).toBe("BAD_REQUEST");
			expect(details.message).toMatch(/overwrite|exist/i);
			expect(await Bun.file(output).text()).toBe("keep me");
		} finally {
			await daemon.close();
		}
	});
});

describe("openDesignThumbnail", () => {
	/** A deterministic xorshift image whose PNG encoding is incompressible. */
	function noisyPng(width: number, height: number): Uint8Array {
		const pixels = new Uint8Array(width * height * 3);
		let state = 0x9e3779b9;
		for (let index = 0; index < pixels.length; index++) {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			pixels[index] = (state >>> 24) & 0xff;
		}
		return new Uint8Array(encodeRawPng(pixels, width, height, 3));
	}

	it("keeps raster thumbnails inside the 64 KiB contract cap", async () => {
		const png = noisyPng(900, 900);
		expect(png.byteLength).toBeGreaterThan(64 * 1024);
		const url = await openDesignThumbnail(png, "image/png");
		expect(url).toBeDefined();
		expect(url!.startsWith("data:image/")).toBe(true);
		expect(Buffer.byteLength(url!, "utf8")).toBeLessThanOrEqual(64 * 1024);
	});

	it("passes a raster that already fits through as real base64", async () => {
		const png = noisyPng(2, 2);
		const url = await openDesignThumbnail(png, "image/png");
		expect(url).toBe(`data:image/png;base64,${Buffer.from(png).toString("base64")}`);
	});

	it("omits preview types it cannot thumbnail instead of throwing", async () => {
		expect(await openDesignThumbnail("plain text preview", "text/plain")).toBeUndefined();
	});

	it("respects cancellation", async () => {
		const controller = new AbortController();
		controller.abort(new Error("thumbnail cancelled"));
		await expect(openDesignThumbnail(noisyPng(2, 2), "image/png", controller.signal)).rejects.toThrow(
			"thumbnail cancelled",
		);
	});
});
