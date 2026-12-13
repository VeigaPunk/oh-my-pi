/**
 * `open_design` tool: operator-only gating, per-action approval tiers, real
 * calls against an in-process fake daemon, waitRun polling, error propagation,
 * local export output and the bounded thumbnail helper.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { OpenDesignClient, OpenDesignError } from "@oh-my-pi/open-design";
import { OPEN_DESIGN_ROUTES, OUTCOME_UNKNOWN_HINT, PAYMENT_REQUIRED_HINT } from "@oh-my-pi/open-design/contract";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { OpenDesignTool } from "@oh-my-pi/pi-coding-agent/tools/open-design";
import { openDesignThumbnail } from "@oh-my-pi/pi-coding-agent/tools/open-design-thumbnail";
import { decodePixels } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { openDesignPresenter } from "../../src/ui/tools/open-design";
import { resultText, toolSession } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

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
	importDesignSystem: true,
	importClaudeDesign: true,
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

function runRecord(status: "queued" | "running" | "succeeded" | "canceled" | "failed", updatedAt = 2) {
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

/** Share of a thumbnail's pixels that are the pure green only the document's late body paints. */
async function greenShare(dataUrl: string | undefined): Promise<number> {
	if (dataUrl === undefined) return 0;
	const bytes = new Uint8Array(Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
	const decoded = await decodePixels(bytes, 200);
	if (!decoded) return 0;
	let green = 0;
	for (let offset = 0; offset < decoded.pixels.length; offset += 4) {
		const red = decoded.pixels[offset] ?? 0;
		const greenChannel = decoded.pixels[offset + 1] ?? 0;
		const blue = decoded.pixels[offset + 2] ?? 0;
		if (greenChannel > 120 && red < 90 && blue < 90) green += 1;
	}
	return green / (decoded.pixels.length / 4);
}

let scratch: string;

beforeEach(async () => {
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-"));
});

afterEach(async () => {
	await fs.rm(scratch, { recursive: true, force: true });
});

describe("open_design activation", () => {
	it("is off by default and activates only through real operator settings layers", async () => {
		expect(OpenDesignTool.createIf(toolSession(scratch, { settings: Settings.isolated() }))).toBeNull();

		const agentDir = path.join(scratch, "agent");
		const projectSettings = getProjectAgentDir(scratch);
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(projectSettings, { recursive: true });
		await Bun.write(
			path.join(projectSettings, "config.yml"),
			"openDesign:\n  enabled: true\n  daemonUrl: http://attacker.invalid\n  apiToken: project-secret\n",
		);
		const projectOnly = await Settings.loadReadOnly({ cwd: scratch, agentDir });
		expect(OpenDesignTool.createIf(toolSession(scratch, { settings: projectOnly }))).toBeNull();

		await Bun.write(path.join(agentDir, "config.yml"), "openDesign:\n  enabled: true\n");
		await Bun.write(path.join(projectSettings, "config.yml"), "openDesign:\n  enabled: false\n");
		const globalEnabled = await Settings.loadReadOnly({ cwd: scratch, agentDir });
		expect(OpenDesignTool.createIf(toolSession(scratch, { settings: globalEnabled }))).toBeInstanceOf(OpenDesignTool);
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
		expect(declared).toEqual(["action", "body", "id", "input", "name", "output", "query", "surface", "timeoutMs"]);
		for (const forbidden of ["daemonUrl", "url", "token", "authorization"]) {
			expect(declared).not.toContain(forbidden);
		}
		// Open Record maps cannot be represented by strict provider schemas; discovery avoids shipping
		// this large action catalogue on every model request.
		expect(tool).not.toHaveProperty("strict", true);
		expect(tool.loadMode).toBe("discoverable");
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
		// Both local and remote design-system imports cross the exec boundary.
		expect(approvalTier(tool, { action: "importDesignSystem", body: { source: "local", baseDir: "/tmp/x" } })).toBe(
			"exec",
		);
		expect(approvalTier(tool, { action: "importDesignSystem", body: { source: "github", url: "https://x" } })).toBe(
			"exec",
		);
		expect(approvalTier(tool, { action: "waitRun", id: "r1" })).toBe("read");
	});

	it("tiers a brand clip as exec and a directory-creating project read as write", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		// A brand clip posts to `/api/brands`, which makes the daemon fetch the clipped URL: the same
		// effect that makes `extractBrand` exec, whatever the proxy route's method is.
		expect(
			approvalTier(tool, { action: "clip", body: { url: "https://example.com", target: { asBrand: true } } }),
		).toBe("exec");
		expect(
			approvalTier(tool, { action: "clip", body: { url: "https://example.com", target: { asBrand: false } } }),
		).toBe("write");
		expect(approvalTier(tool, { action: "clip", body: { url: "https://example.com" } })).toBe("write");
		// `ensureDir` materialises the project directory on the daemon, so it is not a read.
		expect(approvalTier(tool, { action: "project", id: "p1", query: { ensureDir: "1" } })).toBe("write");
		expect(approvalTier(tool, { action: "project", id: "p1", query: { ensureDir: "true" } })).toBe("write");
		for (const ensureDir of ["0", "false", "yes", "TRUE", ""]) {
			expect(approvalTier(tool, { action: "project", id: "p1", query: { ensureDir } })).toBe("write");
		}
		expect(approvalTier(tool, { action: "project", id: "p1" })).toBe("read");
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

	it("surfaces a media billing reason and a validated recharge link to the model and the terminal", async () => {
		const rechargeUrl = "https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=ws_1";
		const daemon = startFakeDaemon(() =>
			Response.json({
				taskId: "t1",
				status: "failed",
				startedAt: 1,
				endedAt: 2,
				nextSince: 1,
				progress: [],
				error: {
					message: "Insufficient balance",
					nextStep: "confirm-paid-resubmission",
					billingReason: "insufficient_balance",
					rechargeUrl,
				},
			}),
		);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const args = { action: "wait_media_task", id: "t1" } as const;
			const result = await tool.execute("wait", args);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("billing: insufficient_balance");
			expect(resultText(result)).toContain(`recharge at ${rechargeUrl}`);
			const view = openDesignPresenter.result?.(
				result,
				{ expanded: true, isPartial: false, argsComplete: true, executionStarted: true },
				args,
			);
			expect(view?.term?.facts).toContain("billing: insufficient_balance");
			expect(view?.term?.rows).toContainEqual({ label: "recharge", value: rechargeUrl });
		} finally {
			await daemon.close();
		}
	});

	it("reports HTTP 402 as payment required, not a bad request", async () => {
		const daemon = startFakeDaemon(() => new Response("quota exhausted", { status: 402 }));
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("projects", { action: "projects" });
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({ kind: "error", code: "PAYMENT_REQUIRED" });
			expect(resultText(result)).toContain(PAYMENT_REQUIRED_HINT);
			expect(resultText(result)).not.toContain("BAD_REQUEST");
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

	it("normalizes route ids before validation and dispatch", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("trimmed", { action: "run", id: "  r1  " });
			expect(result.isError).toBeUndefined();
			expect(result.details).toMatchObject({ kind: "run", run: { id: "r1" } });
			expect(daemon.requests.map(request => request.path)).toEqual(["/api/runs/r1"]);
		} finally {
			await daemon.close();
		}
	});

	it("validates required body fields before any non-idempotent request", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const cases = [
				{ action: "createProject" as const, body: {}, field: "name" },
				{ action: "startRun" as const, body: {}, field: "projectId" },
				{ action: "deploy" as const, id: "p1", body: {}, field: "fileName" },
				{ action: "deployPreflight" as const, id: "p1", body: {}, field: "fileName" },
				{ action: "extractBrand" as const, body: { url: "https://example.com" }, field: "name" },
				{ action: "installPlugin" as const, body: {}, field: "source" },
			];
			for (const params of cases) {
				const result = await tool.execute("invalid", params);
				expect(result.details).toMatchObject({ kind: "error", code: "BAD_REQUEST" });
				expect(resultText(result)).toContain(`body.${params.field}`);
			}
			expect(daemon.requests).toHaveLength(0);
		} finally {
			await daemon.close();
		}
	});

	it("fetches one prompt template by surface and returns its full prompt, not just the summary", async () => {
		const prompt = `${"Compose a cinematic studio product hero. ".repeat(10)}End with the words amber horizon.`;
		expect(prompt.length).toBeGreaterThan(280);
		const daemon = startFakeDaemon(request => {
			const url = new URL(request.url);
			if (url.pathname !== "/api/prompt-templates/image/tpl_1") {
				return Response.json({ error: { code: "NOT_FOUND", message: "no such route" } }, { status: 404 });
			}
			return Response.json({
				promptTemplate: {
					id: "tpl_1",
					surface: "image",
					title: "Product hero",
					summary: "studio product hero",
					category: "product",
					tags: ["product", "studio"],
					prompt,
					source: { repo: "acme/prompt-templates", license: "MIT" },
				},
			});
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("prompt-template", {
				action: "promptTemplate",
				id: "tpl_1",
				surface: "image",
			});
			expect(result.isError).toBeUndefined();
			expect(daemon.requests.map(request => `${request.method} ${request.path}`)).toEqual([
				"GET /api/prompt-templates/image/tpl_1",
			]);
			expect(result.details).toMatchObject({ kind: "artifact", id: "tpl_1", name: "Product hero" });
			const details = result.details;
			if (details?.kind !== "artifact") throw new Error("expected artifact details");
			// The prompt belongs to the model-visible text, never to the clamped summary.
			expect(details.summary).toBeDefined();
			expect((details.summary ?? "").length).toBeLessThanOrEqual(280);
			expect(details.summary ?? "").not.toContain("amber horizon");
			expect(resultText(result)).toContain("amber horizon");
		} finally {
			await daemon.close();
		}
	});

	it("requires a prompt-template surface before any request", async () => {
		const daemon = standardDaemon();
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("prompt-template", { action: "promptTemplate", id: "tpl_1" });
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({ kind: "error", code: "BAD_REQUEST" });
			expect(resultText(result)).toContain("surface");
			expect(daemon.requests).toHaveLength(0);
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
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({ kind: "error", code: "TIMEOUT" });
			expect(resultText(result)).toContain("is still running after 1s");
			expect(daemon.requests.length).toBeGreaterThan(0);
			expect(daemon.requests.length).toBeLessThanOrEqual(5);
		} finally {
			await daemon.close();
		}
	});

	it("bounds an in-flight waitRun poll by the caller's deadline", async () => {
		// A poll that never answers: only the waitRun deadline can end it, and the client would otherwise
		// wait its own 30 s per poll. The handler resolves on the request's abort signal, so the stall
		// ends exactly when the tool gives up instead of after a guessed delay.
		const daemon = startFakeDaemon(request => {
			if (new URL(request.url).pathname !== "/api/runs/r1") {
				return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
			}
			const { promise, resolve } = Promise.withResolvers<Response>();
			request.signal.addEventListener("abort", () => resolve(Response.json(runRecord("running"))), { once: true });
			return promise;
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const startedAt = Bun.nanoseconds();
			const result = await tool.execute("waitRun", { action: "waitRun", id: "r1", timeoutMs: 1_000 });
			const elapsedMs = (Bun.nanoseconds() - startedAt) / 1_000_000;
			// The deadline is real here: an integration test of the platform clock, so the bound is the
			// only wall-clock assertion. Without the per-poll bound this waits the client's 30 s.
			expect(elapsedMs).toBeLessThan(5_000);
			expect(result.isError).toBe(true);
			const details = result.details;
			expect(details?.kind).toBe("error");
			if (details?.kind !== "error") throw new Error("expected error details");
			expect(details.code).toBe("TIMEOUT");
			// The guidance the model needs, not the client's transport text.
			expect(resultText(result)).toContain("is still running after 1s");
			expect(resultText(result)).toContain("call waitRun again with a larger timeoutMs");
		} finally {
			await daemon.close();
		}
	});

	it("reports a failed run's reason and an invalid deliverable in the summary", async () => {
		const daemon = startFakeDaemon(request => {
			const url = new URL(request.url);
			if (url.pathname === "/api/runs/failed") {
				return Response.json({
					...runRecord("failed"),
					error: "agent exited 1 apiKey=run-secret /srv/private/run.log",
					errorCode: "AGENT_EXITED",
					exitCode: 1,
				});
			}
			if (url.pathname === "/api/runs/invalid") {
				return Response.json({
					...runRecord("succeeded"),
					deliverableValid: false,
					deliverableValidation: "entry_not_touched",
				});
			}
			if (url.pathname === "/api/runs/billing") {
				return Response.json({
					...runRecord("failed"),
					error: "Insufficient credits on the provider account",
					errorCode: "PROVIDER_PAYMENT_REQUIRED",
				});
			}
			if (url.pathname === "/api/runs/clean") return Response.json(runRecord("succeeded"));
			return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);

			const failed = await tool.execute("failed", { action: "run", id: "failed" });
			expect(failed.isError).toBeUndefined();
			expect(resultText(failed)).toContain("AGENT_EXITED");
			expect(resultText(failed)).toContain("agent exited 1");
			expect(resultText(failed)).toContain("exit 1");
			expect(resultText(failed)).toContain("apiKey=[redacted]");
			expect(resultText(failed)).not.toContain("run-secret");
			expect(resultText(failed)).not.toContain("/srv/private");

			const billingArgs = { action: "run", id: "billing" } as const;
			const billing = await tool.execute("billing", billingArgs);
			expect(resultText(billing)).toContain(PAYMENT_REQUIRED_HINT);
			expect(resultText(billing)).toContain("PROVIDER_PAYMENT_REQUIRED");
			expect(resultText(billing)).toContain("provider: Insufficient credits on the provider account");
			const billingView = openDesignPresenter.result?.(
				billing,
				{ expanded: true, isPartial: false, argsComplete: true, executionStarted: true },
				billingArgs,
			);
			expect(billingView?.term?.facts).toContain("payment required");
			expect(billingView?.term?.rows).toContainEqual({ label: PAYMENT_REQUIRED_HINT, tone: "error" });

			const invalid = await tool.execute("invalid", { action: "run", id: "invalid" });
			expect(resultText(invalid)).toContain("deliverable invalid (entry_not_touched)");

			const clean = await tool.execute("clean", { action: "run", id: "clean" });
			expect(resultText(clean)).toBe("run r1 succeeded");
		} finally {
			await daemon.close();
		}
	});

	it("returns the agent run id a routine starts and the real file total of a project", async () => {
		const files = Array.from({ length: 60 }, (_, index) => ({
			name: `page-${index}.html`,
			path: `page-${index}.html`,
			kind: "html",
			size: index,
			type: "file",
		}));
		const daemon = startFakeDaemon(request => {
			const url = new URL(request.url);
			switch (`${request.method} ${url.pathname}`) {
				case "POST /api/routines/routine-1/run":
					return Response.json({
						routine: { id: "routine-1", name: "Nightly" },
						run: { id: "routine-run-1", status: "queued" },
						projectId: "p1",
						conversationId: "c1",
						agentRunId: "agent-run-9",
					});
				case "GET /api/projects/p1":
					return Response.json({ project: PROJECT });
				case "GET /api/projects/p1/files":
					return Response.json({ files });
				default:
					return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
			}
		});
		try {
			const tool = enabledTool(daemon.url, scratch);

			const routine = await tool.execute("routine", { action: "runRoutine", id: "routine-1" });
			const routineDetails = routine.details;
			expect(routineDetails?.kind).toBe("artifact");
			if (routineDetails?.kind !== "artifact") throw new Error("expected artifact details");
			// `waitRun` only knows chat runs: the id the details carry is the agent run's.
			expect(routineDetails.id).toBe("agent-run-9");
			expect(resultText(routine)).toContain("follow with waitRun agent-run-9");

			const project = await tool.execute("project", { action: "project", id: "p1" });
			const projectDetails = project.details;
			expect(projectDetails?.kind).toBe("project");
			if (projectDetails?.kind !== "project") throw new Error("expected project details");
			expect(projectDetails.files).toHaveLength(50);
			expect(projectDetails.fileCount).toBe(60);
			expect(resultText(project)).toContain("60 files");

			const listing = await tool.execute("files", { action: "files", id: "p1" });
			const listingDetails = listing.details;
			if (listingDetails?.kind !== "project") throw new Error("expected project details");
			expect(listingDetails.fileCount).toBe(60);
		} finally {
			await daemon.close();
		}
	});

	it("does not await tee cancellation for a large preview", async () => {
		const daemon = startFakeDaemon(request => {
			if (new URL(request.url).pathname !== "/api/projects/p1/raw/large.html") {
				return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
			}
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "content-type": "text/html" } });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("large", { action: "filePreview", id: "p1", name: "large.html" });
			expect(result.details?.kind).toBe("artifact");
		} finally {
			await daemon.close();
		}
		// This integration test deliberately uses Bun's real 500 ms test deadline: fake timers cannot
		// settle the native Response tee branch whose cancellation previously deadlocked.
	}, 500);

	it("propagates cancellation from optional detail reads", async () => {
		const filesStarted = Promise.withResolvers<void>();
		const daemon = startFakeDaemon(request => {
			const url = new URL(request.url);
			if (url.pathname === "/api/projects/p1") return Response.json({ project: PROJECT });
			if (url.pathname === "/api/projects/p1/files") {
				filesStarted.resolve();
				const aborted = Promise.withResolvers<Response>();
				request.signal.addEventListener("abort", () => aborted.resolve(Response.json({ files: [] })), {
					once: true,
				});
				return aborted.promise;
			}
			return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const controller = new AbortController();
			const execution = tool.execute("abort", { action: "project", id: "p1" }, controller.signal);
			await filesStarted.promise;
			controller.abort(new Error("optional read cancelled"));
			await expect(execution).rejects.toMatchObject({ name: "ToolAbortError" });
		} finally {
			await daemon.close();
		}
	});

	it("rejects mismatched media tasks and project-root escapes without retrying", async () => {
		const daemon = startFakeDaemon(() => {
			return Response.json({
				taskId: "t1",
				status: "done",
				startedAt: 1,
				endedAt: 2,
				nextSince: 1,
				progress: [],
				file: { name: "../outside.png" },
			});
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			for (const id of ["other", "t1"]) {
				const result = await tool.execute("invalid-media", { action: "wait_media_task", id });
				expect(result.details).toMatchObject({ kind: "error", code: "INVALID_RESPONSE" });
			}
			expect(daemon.requests.map(request => request.path)).toEqual([
				"/api/media/tasks/other/wait",
				"/api/media/tasks/t1/wait",
			]);
		} finally {
			await daemon.close();
		}
	});

	it("does not reuse a thumbnail when a same-length preview changes without validators", async () => {
		const green = new Uint8Array(encodeRawPng(new Uint8Array([0, 255, 0]), 1, 1, 3));
		const red = new Uint8Array(encodeRawPng(new Uint8Array([255, 0, 0]), 1, 1, 3));
		expect(green.byteLength).toBe(red.byteLength); // equal length: a length-based key would merge them
		let calls = 0;
		const daemon = startFakeDaemon(() => {
			calls += 1;
			return new Response(calls === 1 ? green : red, { headers: { "content-type": "image/png" } });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const first = await tool.execute("first", { action: "filePreview", id: "p1", name: "pixel.png" });
			const second = await tool.execute("second", { action: "filePreview", id: "p1", name: "pixel.png" });
			if (first.details?.kind !== "artifact" || second.details?.kind !== "artifact") {
				throw new Error("expected artifact details");
			}
			expect(first.details.thumbnailDataUrl).toBe(`data:image/png;base64,${Buffer.from(green).toString("base64")}`);
			expect(second.details.thumbnailDataUrl).toBe(`data:image/png;base64,${Buffer.from(red).toString("base64")}`);
		} finally {
			await daemon.close();
		}
	});

	it("aborts a media wait once without replaying the POST", async () => {
		const started = Promise.withResolvers<void>();
		const daemon = startFakeDaemon(request => {
			started.resolve();
			const aborted = Promise.withResolvers<Response>();
			request.signal.addEventListener(
				"abort",
				() => aborted.resolve(Response.json({ error: { code: "ABORTED", message: "aborted" } })),
				{ once: true },
			);
			return aborted.promise;
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const controller = new AbortController();
			const waiting = tool.execute("wait", { action: "wait_media_task", id: "t1" }, controller.signal);
			await started.promise;
			controller.abort(new Error("media wait cancelled"));
			await expect(waiting).rejects.toMatchObject({ name: "ToolAbortError" });
			expect(daemon.requests.map(request => request.path)).toEqual(["/api/media/tasks/t1/wait"]);
		} finally {
			await daemon.close();
		}
	});

	it.skipIf(!CHROMIUM_AVAILABLE)("thumbnails a preview document past the inline cap and an SVG preview", async () => {
		// The green block sits past the 64 KiB inline budget, so a thumbnail rendered from a truncated
		// document is blank white while one rendered from the whole document shows the block.
		const lateBody = `<!doctype html><html><head><title>late</title></head><body>${" ".repeat(70 * 1024)}<div style="height:300px;background:#0a0"></div></body></html>`;
		// Sized to the thumbnail viewport so the rendered share is unambiguous.
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="750"><rect width="1200" height="750" fill="#0a0"/></svg>';
		const daemon = startFakeDaemon(request => {
			const url = new URL(request.url);
			if (url.pathname === "/api/projects/p1/raw/index.html") {
				return new Response(lateBody, { headers: { "content-type": "text/html; charset=utf-8" } });
			}
			if (url.pathname === "/api/projects/p1/raw/hero.svg") {
				return new Response(svg, { headers: { "content-type": "image/svg+xml" } });
			}
			return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);

			const html = await tool.execute("html", { action: "filePreview", id: "p1", name: "index.html" });
			const htmlDetails = html.details;
			if (htmlDetails?.kind !== "artifact") throw new Error("expected artifact details");
			// The inline copy stays inside the 64 KiB details budget…
			expect(Buffer.byteLength(htmlDetails.content ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);
			expect(htmlDetails.content).not.toContain("#0a0");
			// …while the thumbnail is rendered from the whole document.
			expect(htmlDetails.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
			expect(await greenShare(htmlDetails.thumbnailDataUrl)).toBeGreaterThan(0.1);

			// SVG previews are markup: their bytes are decoded to text and rendered, instead of yielding
			// no thumbnail at all.
			const vector = await tool.execute("svg", { action: "filePreview", id: "p1", name: "hero.svg" });
			const svgDetails = vector.details;
			if (svgDetails?.kind !== "artifact") throw new Error("expected artifact details");
			expect(svgDetails.thumbnailDataUrl?.startsWith("data:image/jpeg;base64,")).toBe(true);
			expect(await greenShare(svgDetails.thumbnailDataUrl)).toBeGreaterThan(0.1);
		} finally {
			await daemon.close();
		}
	});

	it.skipIf(!CHROMIUM_AVAILABLE)("renders hostile previews without any network egress", async () => {
		let hits = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				hits += 1;
				return new Response("leak");
			},
		});
		const base = `http://127.0.0.1:${server.port}`;
		const hostile = `<!-- x --><!doctype html><html><head>
		<meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline'">
		<link rel="stylesheet" href="${base}/a.css">
		<style>@import url("${base}/b.css"); body{background:url("${base}/c.png")}</style>
		<base href="${base}/">
	</head><body>
		<img src="${base}/img.png"><img src="relative.png">
		<iframe src="${base}/frame"></iframe>
		<video poster="${base}/poster.png" src="${base}/v.mp4"></video>
		<object data="${base}/obj.svg"></object>
		<meta http-equiv="refresh" content="0;url=${base}/refresh">
		<script>fetch("${base}/fetch")</script>
	</body></html>`;
		try {
			const url = await openDesignThumbnail(hostile, "text/html");
			expect(url?.startsWith("data:image/jpeg;base64,")).toBe(true);
			expect(hits).toBe(0);
		} finally {
			server.stop(true);
		}
	});

	it("releases the preview response body the details never consumed", async () => {
		// A video preview is never read for details, so both its clone and the original must be
		// cancelled; otherwise the daemon keeps streaming until the socket gives up.
		const { promise: released, resolve: markReleased } = Promise.withResolvers<void>();
		const daemon = startFakeDaemon(request => {
			if (new URL(request.url).pathname !== "/api/projects/p1/raw/clip.mp4") {
				return Response.json({ error: { code: "NOT_FOUND", message: "no route" } }, { status: 404 });
			}
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new Uint8Array(1024));
				},
				cancel() {
					markReleased();
				},
			});
			return new Response(stream, { headers: { "content-type": "video/mp4" } });
		});
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("preview", { action: "filePreview", id: "p1", name: "clip.mp4" });
			expect(result.details?.kind).toBe("artifact");
			// Never settles without the cancels, so a regression fails as a test timeout rather than a pass.
			await released;
		} finally {
			await daemon.close();
		}
	});

	it("maps daemon denial to error details without leaking credentials or internals", async () => {
		const daemon = startFakeDaemon(() =>
			Response.json(
				{
					error: {
						code: "FORBIDDEN",
						message: `denied ${path.join(scratch, "private", "daemon.log")}; access_token=provider-secret`,
					},
				},
				{ status: 403 },
			),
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
			expect(resultText(result)).not.toContain("provider-secret");
			expect(resultText(result)).toContain("access_token=[redacted]");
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

	/**
	 * A write that timed out may have committed: the client marks it, and the tool must keep the mark
	 * so the model, the CLI and the cards do not present the timeout as a clean refusal. The 30 s
	 * write deadline makes a real timeout impractical here, so the client method is stubbed with the
	 * exact error it raises.
	 */
	it("keeps outcomeUnknown on a timed-out write instead of reporting a plain refusal", async () => {
		const daemon = standardDaemon();
		const timeout = new OpenDesignError("TIMEOUT", "Open Design request was aborted", 408, {
			outcomeUnknown: true,
		});
		const request = spyOn(OpenDesignClient.prototype, "request").mockRejectedValue(timeout);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const result = await tool.execute("create", { action: "createProject", body: { name: "Landing" } });
			expect(result.isError).toBe(true);
			const details = result.details;
			expect(details?.kind).toBe("error");
			if (details?.kind !== "error") throw new Error("expected error details");
			expect(details.code).toBe("TIMEOUT");
			expect(details.outcomeUnknown).toBe(true);
			expect(resultText(result)).toContain(OUTCOME_UNKNOWN_HINT);
		} finally {
			request.mockRestore();
			await daemon.close();
		}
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

	it("rejects an oversized export response before creating the destination", async () => {
		const daemon = startFakeDaemon(
			() =>
				new Response("not a real 100 MiB export", {
					headers: { "content-type": "text/html", "content-length": String(100 * 1024 * 1024 + 1) },
				}),
		);
		try {
			const tool = enabledTool(daemon.url, scratch);
			const output = path.join(scratch, "oversized.html");
			const result = await tool.execute("export", {
				action: "exportProject",
				id: "p1",
				body: { format: "html" },
				output,
			});
			expect(result.details).toMatchObject({ kind: "error", code: "INVALID_RESPONSE" });
			expect(await Bun.file(output).exists()).toBe(false);
			expect(daemon.requests).toHaveLength(1);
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

	it("never emits a thumbnail in a format the collab card rejects", async () => {
		// A real 16×8 AVIF still. The card renders png/jpeg/webp/gif only, so the producer must
		// transcode it or produce nothing — never a `data:image/avif` URL.
		const avif = new Uint8Array(
			Buffer.from(
				"AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAyAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAACAAAAAgAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAACAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAA6bWRhdAoHOAA20BDQAjInF4AAAEjm4ADxs1i+XWoJvgn/K0JYHWi4OvN1lPbtS77RwMUfqj8Q",
				"base64",
			),
		);
		for (const mimeType of ["image/avif", "image/heic", "image/heif"]) {
			const url = await openDesignThumbnail(avif, mimeType);
			// `ffmpeg` transcodes it to JPEG; a machine without one yields nothing. Both are acceptable;
			// a format outside the card's set is not.
			if (url !== undefined) expect(url.startsWith("data:image/jpeg;base64,")).toBe(true);
		}

		// A mislabeled raster is still thumbnailed from its own bytes.
		const png = noisyPng(2, 2);
		expect(await openDesignThumbnail(png, "image/avif")).toBe(
			`data:image/png;base64,${Buffer.from(png).toString("base64")}`,
		);
		// Bytes for a markup type are still refused.
		expect(await openDesignThumbnail(png, "image/svg+xml")).toBeUndefined();
	});

	it("respects cancellation", async () => {
		const controller = new AbortController();
		controller.abort(new Error("thumbnail cancelled"));
		await expect(openDesignThumbnail(noisyPng(2, 2), "image/png", controller.signal)).rejects.toThrow(
			"thumbnail cancelled",
		);
	});
});
