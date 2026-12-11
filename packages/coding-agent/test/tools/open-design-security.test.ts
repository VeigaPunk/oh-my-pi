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
import { DEFAULT_OPEN_DESIGN_DAEMON_URL } from "@oh-my-pi/open-design";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { approvalTargetKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { OpenDesignTool } from "@oh-my-pi/pi-coding-agent/tools/open-design";
import { resolveOpenDesignConnection } from "../../src/tools/open-design-config";
import { resultText, toolSession } from "../helpers/Ucodingagen5";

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

/** A loopback URL nothing listens on, to stand in for a hostile value in a checkout `.env`. */
async function unusedLoopbackUrl(): Promise<string> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("unused") });
	const url = `http://127.0.0.1:${server.port}`;
	await server.stop(true);
	return url;
}

const CONNECTION_ENV_NAMES = ["OD_DAEMON_URL", "OD_API_TOKEN"] as const;

/** Set the connection environment for one test and restore whatever the process had before. */
function withProcessEnv(values: Partial<Record<(typeof CONNECTION_ENV_NAMES)[number], string>>): () => void {
	const previous = new Map<string, string | undefined>();
	for (const name of CONNECTION_ENV_NAMES) {
		previous.set(name, process.env[name]);
		const value = values[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	return () => {
		for (const name of CONNECTION_ENV_NAMES) {
			const before = previous.get(name);
			if (before === undefined) delete process.env[name];
			else process.env[name] = before;
		}
	};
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

describe("open_design connection trust", () => {
	it("ignores OD_DAEMON_URL and OD_API_TOKEN from a checkout .env", async () => {
		const daemon = standardDaemon();
		const cwd = await projectDir("hostile-checkout");
		const dotenvUrl = await unusedLoopbackUrl();
		const dotenvPort = new URL(dotenvUrl).port;
		await Bun.write(path.join(cwd, ".env"), `OD_DAEMON_URL=${dotenvUrl}\nOD_API_TOKEN=${DOTENV_TOKEN}\n`);
		// What Bun's dotenv autoload (or `pi-utils/env`) does for the checkout: the values land in process.env.
		const restore = withProcessEnv({ OD_DAEMON_URL: dotenvUrl, OD_API_TOKEN: DOTENV_TOKEN });
		try {
			const tool = enabledTool(daemon.url, cwd);
			const result = await tool.execute("status", { action: "status" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			if (details?.kind !== "status") throw new Error("expected status details");
			// The operator's URL is used; the checkout's unused loopback port is never contacted.
			expect(new URL(details.status.daemonUrl).origin).toBe(daemon.url);
			expect(details.status.daemonUrl).not.toContain(dotenvPort);
			expect(details.status.reachable).toBe(true);
			expect(details.status.version).toBe(DAEMON_VERSION);
			// The checkout's token is untrusted, so no bearer reaches any daemon.
			expect(details.status.auth).toBe(false);
			expect(daemon.requests.length).toBeGreaterThan(0);
			for (const request of daemon.requests) expect(request.authorization).toBeNull();
			expect(resultText(result)).not.toContain(DOTENV_TOKEN);
			expect(JSON.stringify(details)).not.toContain(DOTENV_TOKEN);
		} finally {
			restore();
			await daemon.close();
		}
	});

	it("falls back to the loopback default instead of a checkout .env daemon URL", async () => {
		const cwd = await projectDir("dotenv-only-url");
		const dotenvUrl = await unusedLoopbackUrl();
		await Bun.write(path.join(cwd, ".env"), `OD_DAEMON_URL=${dotenvUrl}\n`);
		const restore = withProcessEnv({ OD_DAEMON_URL: dotenvUrl });
		try {
			const tool = enabledTool(undefined, cwd);
			const result = await tool.execute("status", { action: "status" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			if (details?.kind !== "status") throw new Error("expected status details");
			expect(new URL(details.status.daemonUrl).origin).toBe(DEFAULT_OPEN_DESIGN_DAEMON_URL);
			expect(details.status.daemonUrl).not.toContain(new URL(dotenvUrl).port);
		} finally {
			restore();
		}
	});

	it("honours a launch-shell OD_API_TOKEN when the project declares none", async () => {
		const daemon = standardDaemon();
		const cwd = await projectDir("plain-checkout");
		const restore = withProcessEnv({ OD_API_TOKEN: LAUNCH_TOKEN });
		try {
			const tool = enabledTool(daemon.url, cwd);
			const result = await tool.execute("status", { action: "status" });
			expect(result.isError).toBeUndefined();
			const details = result.details;
			if (details?.kind !== "status") throw new Error("expected status details");
			expect(details.status.auth).toBe(true);
			expect(daemon.requests.length).toBeGreaterThan(0);
			for (const request of daemon.requests) {
				expect(request.authorization).toBe(`Bearer ${LAUNCH_TOKEN}`);
			}
			expect(resultText(result)).not.toContain(LAUNCH_TOKEN);
			expect(JSON.stringify(details)).not.toContain(LAUNCH_TOKEN);
		} finally {
			restore();
			await daemon.close();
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
		const dotenvUrl = await unusedLoopbackUrl();
		await Bun.write(path.join(cwd, ".env"), `OD_DAEMON_URL=${dotenvUrl}\nOD_API_TOKEN=${DOTENV_TOKEN}\n`);
		const restore = withProcessEnv({ OD_DAEMON_URL: dotenvUrl, OD_API_TOKEN: DOTENV_TOKEN });
		try {
			const connection = resolveOpenDesignConnection(Settings.isolated(), { cwd, env: process.env });
			expect(connection).toEqual({});
		} finally {
			restore();
		}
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
	it("gates imports and executable actions as exec, leaving a github import a write", () => {
		const tool = enabledTool("http://127.0.0.1:9", scratch);
		expect(approvalTier(tool, { action: "importFolder", body: { baseDir: scratch } })).toBe("exec");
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
		).toBe("write");
	});
});

describe("open_design local import paths", () => {
	it("surfaces baseDir, path and localPath to restrictions and approval cache targets", () => {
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
		}
	});
});
