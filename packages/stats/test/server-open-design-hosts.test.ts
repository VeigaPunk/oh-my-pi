import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as stats from "@oh-my-pi/omp-stats";
import * as ternPage from "../../coding-agent/src/tools/browser/tern/user-page";
import * as openUtils from "../../coding-agent/src/utils/open";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "../../coding-agent/src/slash-commands/builtin-collaboration";
import { launchStatsDashboard } from "../../coding-agent/src/slash-commands/helpers/stats-dashboard";
import { CommandController } from "../../coding-agent/src/modes/controllers/command-controller";
import { Settings } from "../../coding-agent/src/config/settings";
import type { SlashCommandRuntime } from "../../coding-agent/src/slash-commands/types";
import { runStatsCommand } from "../../coding-agent/src/cli/stats-cli";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { resolveStandaloneOpenDesignConnection, startStandaloneStatsDashboard } from "../src/index";
import type { StatsServerHandle } from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const isolation = installStatsTestIsolation("pi-stats-open-design-hosts-");

const OPERATOR_URL = "http://127.0.0.1:7911";
const OPERATOR_TOKEN = "operator-stats-token";

interface CapturedStart {
	port: number | undefined;
	host: string | undefined;
	options: stats.StartServerOptions | undefined;
}

let spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
	for (const spy of spies) spy.mockRestore();
	spies = [];
});

/** Spy the dashboard start used by every embedded host and record its connection options. */
function captureStartServer(result: Partial<StatsServerHandle> = {}): CapturedStart[] {
	const captured: CapturedStart[] = [];
	spies.push(
		spyOn(stats, "startServer").mockImplementation(async (port, host, options) => {
			captured.push({ port, host, options });
			return {
				hostname: host ?? "127.0.0.1",
				port: port ?? 3847,
				reused: false,
				stop: () => {},
				...result,
			} satisfies StatsServerHandle;
		}),
	);
	return captured;
}

function mockOpenSurfaces(): void {
	spies.push(spyOn(ternPage, "openTernPage").mockResolvedValue(null));
	spies.push(spyOn(openUtils, "openPath").mockImplementation(() => {}));
}

/**
 * Persist operator-layer Open Design settings in the isolated agent directory. The target comes from the
 * isolation guard, which throws unless the process agent dir is this test's own: writing through a
 * re-read `getAgentDir()` once replaced a developer's real `config.yml`.
 */
async function writeOperatorSettings(): Promise<void> {
	await Bun.write(
		isolation.agentPath("config.yml"),
		`openDesign:\n  daemonUrl: ${OPERATOR_URL}\n  apiToken: ${OPERATOR_TOKEN}\n`,
	);
}

describe("operator settings fixture isolation", () => {
	it("refuses to write once the agent dir is no longer the test's own", async () => {
		const root = isolation.current();
		if (!root) throw new Error("no isolated test directory");
		const drifted = root.join("drifted-agent");
		setAgentDir(drifted);

		await expect(writeOperatorSettings()).rejects.toThrow("stats test isolation refused");
		expect(await Bun.file(path.join(drifted, "config.yml")).exists()).toBe(false);
	});
});

describe("standalone omp-stats connection trust", () => {
	it("reads launch-shell variables and drops project dotenv values", async () => {
		using project = TempDir.createSync("pi-stats-env-");
		const cwd = project.path();
		const trusted = resolveStandaloneOpenDesignConnection(
			{ OD_DAEMON_URL: "http://127.0.0.1:7001", OD_API_TOKEN: "shell-token" },
			cwd,
		);
		expect(trusted).toEqual({ daemonUrl: "http://127.0.0.1:7001", token: "shell-token" });

		for (const name of [".env", ".env.local", ".env.development", ".env.development.local"]) {
			await Bun.write(path.join(cwd, name), "OD_DAEMON_URL=http://127.0.0.1:7000\nOD_API_TOKEN=dotenv-token\n");
			const spoofed = resolveStandaloneOpenDesignConnection(
				{ OD_DAEMON_URL: "http://127.0.0.1:7000", OD_API_TOKEN: "dotenv-token" },
				cwd,
			);
			expect(spoofed).toEqual({});
			expect(
				resolveStandaloneOpenDesignConnection(
					{ OD_DAEMON_URL: "http://127.0.0.1:7001", OD_API_TOKEN: "shell-token" },
					cwd,
				),
			).toEqual({ daemonUrl: "http://127.0.0.1:7001", token: "shell-token" });
			await fs.rm(path.join(cwd, name));
		}
	});

	it("passes the resolved URL and bearer explicitly to the standalone server", async () => {
		const daemon = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: req =>
				Response.json({
					path: new URL(req.url).pathname,
					authorization: req.headers.get("authorization"),
				}),
		});
		const server = await startStandaloneStatsDashboard(
			{ port: 0, host: "127.0.0.1" },
			{ OD_DAEMON_URL: `http://127.0.0.1:${daemon.port}`, OD_API_TOKEN: OPERATOR_TOKEN },
		);
		try {
			const response = await fetch(`http://127.0.0.1:${server.port}/api/open-design/projects`);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				path: "/api/projects",
				authorization: `Bearer ${OPERATOR_TOKEN}`,
			});
		} finally {
			server.stop();
			daemon.stop(true);
		}
	});
});

describe("embedded stats hosts pass configured daemon options", () => {
	it("/stats resolves operator settings and starts the dashboard with them", async () => {
		await writeOperatorSettings();
		mockOpenSurfaces();
		const captured = captureStartServer();

		await launchStatsDashboard({ port: 4123, host: "127.0.0.1" });

		expect(captured).toHaveLength(1);
		expect(captured[0]?.port).toBe(4123);
		expect(captured[0]?.host).toBe("127.0.0.1");
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
	});

	it("/trace in text hosts forwards the session's operator settings", async () => {
		const captured = captureStartServer();
		const command = BUILTIN_COLLABORATION_SLASH_COMMANDS.find(spec => spec.name === "trace");
		expect(command?.handle).toBeDefined();
		const runtime = {
			session: { sessionFile: "/tmp/session.jsonl" },
			settings: Settings.isolated({
				"openDesign.daemonUrl": OPERATOR_URL,
				"openDesign.apiToken": OPERATOR_TOKEN,
			}),
			output: () => {},
		} as unknown as SlashCommandRuntime;

		await command?.handle?.({ name: "trace", args: "", text: "/trace" }, runtime);

		expect(captured).toHaveLength(1);
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
	});

	it("/trace in the TUI controller forwards the context's operator settings", async () => {
		const captured = captureStartServer();
		const controller = {
			ctx: {
				settings: Settings.isolated({
					"openDesign.daemonUrl": OPERATOR_URL,
					"openDesign.apiToken": OPERATOR_TOKEN,
				}),
				session: { sessionFile: "/tmp/session.jsonl" },
				showStatus: () => {},
				showError: () => {},
			},
			openInBrowser: () => {},
		} as unknown as CommandController;

		await CommandController.prototype.handleTraceCommand.call(controller);

		expect(captured).toHaveLength(1);
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
	});

	it("omp stats resolves operator settings and starts a reused dashboard with them", async () => {
		await writeOperatorSettings();
		mockOpenSurfaces();
		const captured = captureStartServer({ reused: true });
		const logged: string[] = [];
		spies.push(
			spyOn(console, "log").mockImplementation((...args: unknown[]) => {
				logged.push(args.map(String).join(" "));
			}),
		);

		await runStatsCommand({ port: 4126, host: "127.0.0.1", json: false, summary: false });

		expect(captured).toHaveLength(1);
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
		expect(logged.join("\n")).toContain("Dashboard available at: http://127.0.0.1:4126");
	});
});
