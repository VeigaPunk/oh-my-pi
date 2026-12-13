/**
 * Pairs the unpacked omp extension with a relay in headless Chromium.
 *
 * Chain: extension service worker → `chrome.runtime.connectNative(NATIVE_HOST)` → the launcher this repo installs
 * → `omp browser-relay native-host` → a relay the host serves itself and publishes through discovery. The panel
 * then reaches the relay's `/api/open-design` mount with a bearer minted per paired socket.
 *
 * THREE THINGS THAT ARE NOT OBVIOUS AND COST HOURS:
 *
 * 1. **Native-messaging manifests move with `--user-data-dir`.** With a custom `--user-data-dir`, Chromium reads
 *    host manifests from `<user-data-dir>/NativeMessagingHosts/`, NOT from
 *    `$XDG_CONFIG_HOME/<product>/NativeMessagingHosts/` — which is where {@link writeRelayNativeHost} puts them,
 *    because that helper targets a user's real browser install. Writing only the XDG location reproducibly logs
 *    `WARNING:chrome/browser/extensions/api/messaging/launch_context.cc:148] Can't find manifest for native
 *    messaging host sh.omp.browser` and never pairs. This file writes both.
 * 2. **The host owns the relay.** `serveRelayLink` starts its own relay and publishes the port through discovery
 *    (`<configRoot>/browser-relay/endpoints/<pid>-<port>`); a relay the test started itself is never dialed. So
 *    pairing means waiting for that endpoint file.
 * 3. **The relay's Open Design mount reads the operator's settings.** `mountOpenDesign` resolves
 *    `openDesign.daemonUrl`/`apiToken` from `Settings.loadReadOnly(cwd)` of the process serving the relay — for
 *    this harness, the native host, whose agent dir is `<scratch>/home/<PI_CONFIG_DIR>/agent`. Without a
 *    `config.yml` there, the mount points at the default loopback daemon and every panel read answers
 *    `UNREACHABLE`, which the panel reports as a permanent "Checking…". {@link PairOptions.daemonUrl} writes that
 *    config before the browser starts.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { extensionIdForPath } from "../../../coding-agent/src/tools/browser/relay/extension-files";
import { writeRelayNativeHost } from "../../../coding-agent/src/tools/browser/relay/native-host-manifest";
import { NATIVE_HOST } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { type CdpBrowser, type CdpPage, launchBrowser } from "./cdp";

const PAIR_DEADLINE_MS = 60_000;

export interface PairedPanel {
	extensionId: string;
	relayPort: number;
	relayUrl: string;
	browser: CdpBrowser;
	page: CdpPage;
	/** `<scratch>/home`, also the native host's `HOME`. */
	home: string;
	/** `openDesign.daemonUrl` the host's relay mount was configured with. */
	daemonUrl: string;
	close(): Promise<void>;
}

export interface PairOptions {
	extensionDir: string;
	chromium: string;
	scratch: TempDir;
	/** Open Design daemon the host's relay mount must proxy. */
	daemonUrl: string;
	/** Optional bearer the daemon expects; absent writes no token. */
	daemonToken?: string;
	/** Extra tabs opened before the panel, so clipping has a page to capture. */
	pages?: readonly string[];
}

async function publishedRelayPort(configRoot: string): Promise<number | null> {
	const dir = path.join(configRoot, "browser-relay", "endpoints");
	const names = (await fs.readdir(dir).catch(() => [] as string[])).sort().reverse();
	for (const name of names) {
		const port = Number(name.split("-").pop());
		if (!Number.isInteger(port) || port <= 0) continue;
		const alive = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) })
			.then(response => response.ok)
			.catch(() => false);
		if (alive) return port;
	}
	return null;
}

export async function pairPanel(options: PairOptions): Promise<PairedPanel> {
	const { scratch, extensionDir, chromium, daemonUrl } = options;
	const home = scratch.join("home");
	const configHome = scratch.join("home", ".config");
	const configRoot = scratch.join("home", process.env.PI_CONFIG_DIR || ".omp");
	const profileDir = scratch.join("chrome-profile");
	for (const dir of [
		home,
		configHome,
		profileDir,
		scratch.join("data"),
		scratch.join("state"),
		scratch.join("cache"),
	]) {
		await fs.mkdir(dir, { recursive: true });
	}
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		PI_CONFIG_DIR: process.env.PI_CONFIG_DIR || ".omp",
		XDG_CONFIG_HOME: configHome,
		XDG_DATA_HOME: scratch.join("data"),
		XDG_STATE_HOME: scratch.join("state"),
		XDG_CACHE_HOME: scratch.join("cache"),
	};

	// Point the relay's mount at the test daemon: without this the mount uses the default loopback daemon and
	// every panel read is UNREACHABLE (see finding 3 above).
	const agentDir = path.join(configRoot, "agent");
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(
		path.join(agentDir, "config.yml"),
		`openDesign:\n  enabled: true\n  daemonUrl: ${daemonUrl}\n${options.daemonToken ? `  apiToken: ${options.daemonToken}\n` : ""}`,
	);

	const extensionId = extensionIdForPath(extensionDir);
	const manifests = await writeRelayNativeHost([extensionId], {
		dir: scratch.join("native-host"),
		// Chrome starts the launcher with the desktop environment; the launcher pins this checkout's entry.
		command: [process.execPath, path.join(import.meta.dir, "../../../coding-agent/src/cli.ts")],
		home,
		configHome,
		env,
	});
	const chromiumManifest = manifests.find(file => file.includes(`${path.sep}chromium${path.sep}`));
	if (!chromiumManifest)
		throw new Error(`writeRelayNativeHost wrote no Chromium manifest (${manifests.length} total)`);
	// Finding 1: the profile-scoped location is the one Chromium reads for a custom user-data-dir.
	const scoped = path.join(profileDir, "NativeMessagingHosts", `${NATIVE_HOST}.json`);
	await fs.mkdir(path.dirname(scoped), { recursive: true });
	await Bun.write(scoped, await Bun.file(chromiumManifest).text());

	const browser = await launchBrowser({ executablePath: chromium, profileDir, extensions: [extensionDir], env });
	for (const url of options.pages ?? []) await browser.page(url);

	const deadline = Date.now() + PAIR_DEADLINE_MS;
	let relayPort: number | null = null;
	while (Date.now() < deadline) {
		relayPort = await publishedRelayPort(configRoot);
		if (relayPort !== null) break;
		await Bun.sleep(250);
	}
	if (relayPort === null) {
		await browser.close();
		throw new Error(
			`the extension never published a relay endpoint under ${configRoot}/browser-relay/endpoints (extension ${extensionId})`,
		);
	}

	const page = await browser.page(`chrome-extension://${extensionId}/panel.html`);
	return {
		extensionId,
		relayPort,
		relayUrl: `http://127.0.0.1:${relayPort}`,
		browser,
		page,
		home,
		daemonUrl,
		async close() {
			await page.close().catch(() => {});
			await browser.close();
		},
	};
}
