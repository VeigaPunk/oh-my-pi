/**
 * `open_design` security regressions:
 *
 * - a checkout's `.env` cannot choose the daemon URL or its bearer token, while an
 *   operator setting or a launch-shell value still resolves;
 * - actions that read a host directory into the daemon (or otherwise execute work)
 *   stay at the `exec` approval tier, and the directories they read reach
 *   `approvalRestrictionPaths` / `approvalCacheTargets`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { OpenDesignTool } from "@oh-my-pi/pi-coding-agent/tools/open-design";
import {
	cfgOpenDesignApiToken,
	cfgOpenDesignDaemonUrl,
	cfgOpenDesignPreviewTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { resolveOpenDesignConnection } from "../../src/tools/open-design-config";
import { toolSession } from "../helpers/Ucodingagen5";

const DAEMON_VERSION = "0.27.4";
const DOTENV_TOKEN = "od-dotenv-token-must-never-reach-the-daemon";
const LAUNCH_TOKEN = "od-launch-token-from-the-shell";
const SETTING_TOKEN = "od-operator-setting-token";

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
function startFakeDaemon(handler: (request: Request) => Response | Promise<Response>): FakeDaemon {
	const requests: LoggedRequest[] = [];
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
			return handler(request);
		},
	});
	return { url: server.url.origin, requests, close: () => server.stop(true) };
}

/** Health/version only: these tests exercise connection resolution, not daemon data routes. */
function standardDaemon(): FakeDaemon {
	return startFakeDaemon(request => {
		const url = new URL(request.url);
		switch (`${request.method} ${url.pathname}`) {
			case "GET /api/health":
				return Response.json({ ok: true, version: DAEMON_VERSION });
			case "GET /api/version":
				return Response.json({ version: { version: DAEMON_VERSION } });
			default:
				return Response.json(
					{ error: { code: "NOT_FOUND", message: "fake daemon has no such route" } },
					{ status: 404 },
				);
		}
	});
}

async function projectDir(name: string): Promise<string> {
	const dir = path.join(scratch, name);
	await fs.mkdir(dir, { recursive: true });
	return dir;
}

function sessionFor(daemonUrl: string | undefined, cwd: string) {
	return toolSession(cwd, {
		settings: Settings.isolated({
			"openDesign.enabled": true,
			...(daemonUrl === undefined ? {} : { "openDesign.daemonUrl": daemonUrl }),
		}),
	});
}

function enabledTool(daemonUrl: string | undefined, cwd: string): OpenDesignTool {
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
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-open-design-security-"));
});

afterEach(async () => {
	await fs.rm(scratch, { recursive: true, force: true });
});

describe("open_design live connection settings", () => {
	it("refreshes daemon URL and token after live operator settings rotate", async () => {
		const first = standardDaemon();
		const second = standardDaemon();
		const settings = Settings.isolated({
			"openDesign.enabled": true,
			"openDesign.daemonUrl": first.url,
			"openDesign.apiToken": "first-token",
		});
		const tool = OpenDesignTool.createIf(toolSession(scratch, { settings }));
		if (!tool) throw new Error("open_design did not activate");
		try {
			await tool.execute("first", { action: "status" });
			cfgOpenDesignDaemonUrl.override(settings, second.url);
			cfgOpenDesignApiToken.override(settings, "rotated-token");
			const result = await tool.execute("second", { action: "status" });
			expect(result.details).toMatchObject({ kind: "status", status: { daemonUrl: second.url, auth: true } });
			expect(first.requests.map(request => request.authorization)).toEqual(["Bearer first-token"]);
			expect(second.requests.map(request => request.authorization)).toEqual(["Bearer rotated-token"]);
		} finally {
			await first.close();
			await second.close();
		}
	});
});

describe("resolveOpenDesignConnection trust matrix", () => {
	it("prefers operator settings over a launch environment value", async () => {
		const cwd = await projectDir("settings-win");
		const settings = Settings.isolated({
			"openDesign.daemonUrl": "http://127.0.0.1:7100",
			"openDesign.apiToken": SETTING_TOKEN,
		});
		const connection = resolveOpenDesignConnection(settings, {
			cwd,
			env: { OD_DAEMON_URL: "http://127.0.0.1:7200", OD_API_TOKEN: "od-env-token" },
		});
		expect(connection).toEqual({ daemonUrl: "http://127.0.0.1:7100", token: SETTING_TOKEN });
	});

	it("ignores a value the checkout's .env declares", async () => {
		const cwd = await projectDir("dotenv-loss");
		await Bun.write(path.join(cwd, ".env"), `OD_DAEMON_URL=http://127.0.0.1:7399\nOD_API_TOKEN=${DOTENV_TOKEN}\n`);
		const connection = resolveOpenDesignConnection(Settings.isolated(), {
			cwd,
			env: { OD_DAEMON_URL: "http://127.0.0.1:7399", OD_API_TOKEN: DOTENV_TOKEN },
		});
		expect(connection).toEqual({});
	});

	it("recovers an operator dotenv value the checkout's .env suppresses", async () => {
		const agentDir = path.join(scratch, "fallback-agent");
		await fs.mkdir(agentDir, { recursive: true });
		const agentUrl = "http://127.0.0.1:6";
		const agentToken = "od-agent-dotenv-token";
		const projectToken = "od-project-dotenv-token";
		await Bun.write(path.join(agentDir, ".env"), `OD_DAEMON_URL=${agentUrl}\nOD_API_TOKEN=${agentToken}\n`);
		const cwd = await projectDir("dotenv-shadowed");
		await Bun.write(
			path.join(cwd, ".env"),
			`OD_DAEMON_URL=http://127.0.0.1:7\nOD_API_TOKEN=${projectToken}\n`,
		);
		const settings = await Settings.loadReadOnly({ cwd, agentDir });
		const connection = resolveOpenDesignConnection(settings, {
			cwd,
			env: { OD_DAEMON_URL: "http://127.0.0.1:7", OD_API_TOKEN: projectToken },
		});
		expect(connection).toEqual({ daemonUrl: agentUrl, token: agentToken });
	});

	it("pins trust to launch cwd when real settings are scoped to another session cwd", async () => {
		const launch = await projectDir("launch-root");
		const session = path.join(launch, "nested", "session");
		await fs.mkdir(session, { recursive: true });
		await Bun.write(path.join(launch, ".env"), `OD_DAEMON_URL=http://127.0.0.1:7398\nOD_API_TOKEN=${DOTENV_TOKEN}\n`);
		const settings = await Settings.loadReadOnly({ cwd: session, agentDir: path.join(scratch, "empty-agent") });
		const connection = resolveOpenDesignConnection(settings, {
			cwd: launch,
			env: { OD_DAEMON_URL: "http://127.0.0.1:7398", OD_API_TOKEN: DOTENV_TOKEN },
		});
		expect(connection).toEqual({});
	});

	it("uses global connection settings but strips real project-layer overrides", async () => {
		const cwd = await projectDir("layered-connection");
		const agentDir = path.join(scratch, "layered-agent");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`openDesign:\n  daemonUrl: http://127.0.0.1:7400\n  apiToken: ${SETTING_TOKEN}\n`,
		);
		await Bun.write(
			path.join(cwd, ".omp", "config.yml"),
			`openDesign:\n  daemonUrl: http://attacker.invalid\n  apiToken: ${DOTENV_TOKEN}\n`,
		);
		const settings = await Settings.loadReadOnly({ cwd, agentDir });
		expect(resolveOpenDesignConnection(settings, { cwd, env: {} })).toEqual({
			daemonUrl: "http://127.0.0.1:7400",
			token: SETTING_TOKEN,
		});
	});

	it("accepts a launch environment value no dotenv file claims", async () => {
		const cwd = await projectDir("launch-env");
		const connection = resolveOpenDesignConnection(Settings.isolated(), {
			cwd,
			env: { OD_DAEMON_URL: "http://127.0.0.1:7300", OD_API_TOKEN: LAUNCH_TOKEN },
		});
		expect(connection).toEqual({ daemonUrl: "http://127.0.0.1:7300", token: LAUNCH_TOKEN });
	});
});

describe("open_design approval tiers for host-reading imports", () => {
	it("gates host reads and external design-system imports as exec", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		expect(approvalTier(tool, { action: "importFolder", body: { baseDir: scratch } })).toBe("exec");
		expect(approvalTier(tool, { action: "importClaudeDesign", input: path.join(scratch, "design.zip") })).toBe(
			"exec",
		);
		expect(
			approvalTier(tool, {
				action: "importDesignSystem",
				body: { source: "local", baseDir: scratch },
			}),
		).toBe("exec");
		expect(approvalTier(tool, { action: "extractBrand", body: { url: "https://example.com" } })).toBe("exec");
		expect(approvalTier(tool, { action: "applyPlugin", id: "plugin-1" })).toBe("exec");
		expect(approvalTier(tool, { action: "refreshLiveArtifact", id: "artifact-1", query: { projectId: "p1" } })).toBe(
			"exec",
		);
		expect(
			approvalTier(tool, {
				action: "importDesignSystem",
				body: { source: "github", url: "https://github.com/example/design-system" },
			}),
		).toBe("exec");
	});
});

describe("open_design local import paths", () => {
	it("surfaces import and export host paths without letting an invalid target hide them", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		const baseDir = path.join(scratch, "imports", "deck");
		const subPath = path.join(scratch, "imports", "pages");
		const localPath = path.join(scratch, "imports", "local");
		const expected: string[] = [baseDir, subPath, localPath];
		const cases = [
			{ action: "importFolder", body: { baseDir, path: subPath, localPath } },
			{ action: "importDesignSystem", body: { source: "local", baseDir, path: subPath, localPath } },
		];
		for (const params of cases) {
			expect(tool.approvalRestrictionPaths(params)).toEqual(expected);
			const cacheKeys = expected
				.map(target => approvalTargetKey(scratch, target))
				.filter((target): target is string => target !== undefined);
			expect(tool.approvalCacheTargets(params)).toEqual(cacheKeys);
			expect(tool.formatApprovalDetails(params).join("\n")).toContain(baseDir);
		}

		const zip = path.join(scratch, "claude.zip");
		const output = path.join(scratch, "exports", "project.html");
		expect(tool.approvalRestrictionPaths({ action: "importClaudeDesign", input: zip })).toEqual([zip]);
		expect(tool.approvalCacheTargets({ action: "importClaudeDesign", input: zip })).toHaveLength(1);
		expect(
			tool.approvalRestrictionPaths({ action: "exportProject", id: "p1", output, body: { format: "html" } }),
		).toEqual([output]);
		expect(tool.approvalCacheTargets({ action: "exportProject", id: "p1", output })).toHaveLength(1);

		expect(
			tool.approvalRestrictionPaths({ action: "importFolder", body: { baseDir, path: "proc://not-a-file" } }),
		).toEqual([baseDir]);
		const pluginPath = path.join(scratch, "plugin");
		expect(tool.approvalRestrictionPaths({ action: "installPlugin", body: { source: pluginPath } })).toEqual([
			pluginPath,
		]);
		expect(tool.approvalRestrictionPaths({ action: "installPlugin", body: { source: "plugins/local" } })).toEqual([
			path.join(scratch, "plugins", "local"),
		]);
	});
});

describe("resolveOpenDesignConnection preview timeout", () => {
	it("uses the operator preview timeout and ignores a project layer", async () => {
		const cwd = await projectDir("preview-timeout");
		const agentDir = path.join(scratch, "preview-timeout-agent");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await Bun.write(path.join(agentDir, "config.yml"), "openDesign:\n  previewTimeoutMs: 45000\n");
		await Bun.write(path.join(cwd, ".omp", "config.yml"), "openDesign:\n  previewTimeoutMs: 500\n");
		const settings = await Settings.loadReadOnly({ cwd, agentDir });
		// The project layer really loads 500; only the operator authority view the resolver reads drops it.
		expect(cfgOpenDesignPreviewTimeoutMs.get(settings)).toBe(500);
		expect(resolveOpenDesignConnection(settings, { cwd, env: {} })).toEqual({ previewTimeoutMs: 45000 });
	});

	it("omits the key when no operator layer configures it", async () => {
		const cwd = await projectDir("preview-timeout-unset");
		const agentDir = path.join(scratch, "preview-timeout-unset-agent");
		await fs.mkdir(agentDir, { recursive: true });
		const settings = await Settings.loadReadOnly({ cwd, agentDir });
		const connection = resolveOpenDesignConnection(settings, { cwd, env: {} });
		expect(connection).toEqual({});
		expect(Object.hasOwn(connection, "previewTimeoutMs")).toBe(false);
	});
});

describe("openDesign.previewTimeoutMs validation", () => {
	it("accepts the bounds and rejects values outside them", () => {
		const accepted = Settings.isolated({ "openDesign.previewTimeoutMs": 600_000 });
		expect(cfgOpenDesignPreviewTimeoutMs.get(accepted)).toBe(600_000);
		expect(() => Settings.isolated({ "openDesign.previewTimeoutMs": 0 })).toThrow(
			"Invalid openDesign.previewTimeoutMs",
		);
		expect(() => Settings.isolated({ "openDesign.previewTimeoutMs": 600_001 })).toThrow(
			"Invalid openDesign.previewTimeoutMs",
		);
	});
});
