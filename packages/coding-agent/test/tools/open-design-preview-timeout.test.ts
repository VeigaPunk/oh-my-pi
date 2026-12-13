/**
 * `openDesign.previewTimeoutMs` is an operator budget for proxied preview fetches. Every embedded
 * stats host resolves it with the daemon URL and token, and the dashboard server owns the 30 s
 * default, so a host must forward `undefined` rather than invent a value.
 *
 * Each host's `startServer` call is captured instead of starting a real dashboard; the browser
 * surfaces are stubbed the same way `packages/stats/test/server-open-design-hosts.test.ts` does.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as stats from "@oh-my-pi/omp-stats";
import { __saveDirsForTests, getAgentDir, isTestOnRealAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as path from "node:path";
import * as os from "node:os";
import { runStatsCommand } from "../../src/cli/stats-cli";
import { Settings } from "../../src/config/settings";
import { CommandController } from "../../src/modes/controllers/command-controller";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "../../src/slash-commands/builtin-collaboration";
import { launchStatsDashboard } from "../../src/slash-commands/helpers/stats-dashboard";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";
import * as ternPage from "../../src/tools/browser/tern/user-page";
import * as openUtils from "../../src/utils/open";

const OPERATOR_URL = "http://127.0.0.1:7911";
const OPERATOR_TOKEN = "operator-stats-token";
const PREVIEW_TIMEOUT_MS = 45_000;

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
function captureStartServer(result: { reused?: boolean } = {}): CapturedStart[] {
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
			};
		}),
	);
	return captured;
}

function mockOpenSurfaces(): void {
	spies.push(spyOn(ternPage, "openTernPage").mockResolvedValue(null));
	spies.push(spyOn(openUtils, "openPath").mockImplementation(() => {}));
}

/**
 * Run `body` with a fresh temp agent dir holding the operator's Open Design settings.
 *
 * `/stats` and `omp stats` resolve through `Settings.loadReadOnly`, so the only way to feed them a
 * preview budget is `config.yml` in the agent directory. That file is replaced whole, so this
 * refuses to write unless the directory is this test's own temp dir: the 2026-12-12 incident
 * replaced the developer's `~/.omp/agent/config.yml` exactly this way.
 */
async function withOperatorAgentConfig<T>(body: () => Promise<T>): Promise<T> {
	const previousAgentDir = getAgentDir();
	const restoreDirs = __saveDirsForTests();
	const tempDir = await TempDir.create("omp-open-design-preview-");
	try {
		const agentDir = tempDir.path();
		setAgentDir(agentDir);
		const resolvedAgentDir = path.resolve(agentDir);
		if (
			resolvedAgentDir === path.resolve(previousAgentDir) ||
			resolvedAgentDir === path.resolve(os.tmpdir()) ||
			!resolvedAgentDir.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`) ||
			isTestOnRealAgentDir()
		) {
			throw new Error(`refusing to write the operator's agent config: ${resolvedAgentDir}`);
		}
		await Bun.write(
			path.join(resolvedAgentDir, "config.yml"),
			`openDesign:\n  daemonUrl: ${OPERATOR_URL}\n  apiToken: ${OPERATOR_TOKEN}\n  previewTimeoutMs: 45000\n`,
		);
		return await body();
	} finally {
		restoreDirs();
		await tempDir.remove();
	}
}

describe("embedded stats hosts forward the operator's preview budget", () => {
	it("/stats resolves the configured budget and starts the dashboard with it", async () => {
		mockOpenSurfaces();
		const captured = captureStartServer();

		await withOperatorAgentConfig(() => launchStatsDashboard({ port: 4123, host: "127.0.0.1" }));

		expect(captured).toHaveLength(1);
		expect(captured[0]?.port).toBe(4123);
		expect(captured[0]?.host).toBe("127.0.0.1");
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
		expect(captured[0]?.options?.openDesignPreviewTimeoutMs).toBe(PREVIEW_TIMEOUT_MS);
	});

	it("/trace in text hosts forwards the session's preview budget", async () => {
		const captured = captureStartServer();
		const command = BUILTIN_COLLABORATION_SLASH_COMMANDS.find(spec => spec.name === "trace");
		expect(command?.handle).toBeDefined();
		const runtime = {
			session: { sessionFile: "/tmp/session.jsonl" },
			settings: Settings.isolated({
				"openDesign.daemonUrl": OPERATOR_URL,
				"openDesign.apiToken": OPERATOR_TOKEN,
				"openDesign.previewTimeoutMs": PREVIEW_TIMEOUT_MS,
			}),
			output: () => {},
		} as unknown as SlashCommandRuntime;

		await command?.handle?.({ name: "trace", args: "", text: "/trace" }, runtime);

		expect(captured).toHaveLength(1);
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
		expect(captured[0]?.options?.openDesignPreviewTimeoutMs).toBe(PREVIEW_TIMEOUT_MS);
	});

	it("/trace in the TUI controller forwards the context's preview budget", async () => {
		const captured = captureStartServer();
		const controller = {
			ctx: {
				settings: Settings.isolated({
					"openDesign.daemonUrl": OPERATOR_URL,
					"openDesign.apiToken": OPERATOR_TOKEN,
					"openDesign.previewTimeoutMs": PREVIEW_TIMEOUT_MS,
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
		expect(captured[0]?.options?.openDesignPreviewTimeoutMs).toBe(PREVIEW_TIMEOUT_MS);
	});

	it("omp stats resolves the configured budget and starts a reused dashboard with it", async () => {
		mockOpenSurfaces();
		const captured = captureStartServer({ reused: true });
		spies.push(spyOn(console, "log").mockImplementation(() => {}));

		await withOperatorAgentConfig(() =>
			runStatsCommand({ port: 4126, host: "127.0.0.1", json: false, summary: false }),
		);

		expect(captured).toHaveLength(1);
		expect(captured[0]?.options?.openDesignDaemonUrl).toBe(OPERATOR_URL);
		expect(captured[0]?.options?.openDesignToken).toBe(OPERATOR_TOKEN);
		expect(captured[0]?.options?.openDesignPreviewTimeoutMs).toBe(PREVIEW_TIMEOUT_MS);
	});

	it("leaves the budget unset for the server's default when the operator did not set it", async () => {
		const captured = captureStartServer();
		const command = BUILTIN_COLLABORATION_SLASH_COMMANDS.find(spec => spec.name === "trace");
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
		expect(captured[0]?.options?.openDesignPreviewTimeoutMs).toBeUndefined();
	});
});
