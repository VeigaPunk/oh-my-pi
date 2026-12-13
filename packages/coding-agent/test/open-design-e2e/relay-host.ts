/**
 * Boot the real browser-relay server for the Open Design end-to-end suite.
 *
 * The relay resolves its daemon URL from the operator settings layer, so the suite starts it as its own
 * process with an isolated agent directory instead of borrowing the test process's environment. Prints
 * `RELAY <port>` once the mount answers, then serves until stdin closes.
 */
import { extensionIdForPath } from "../../src/tools/browser/relay/extension-files";
import { startRelayServer } from "../../src/tools/browser/relay/server";

/** This process's own install registry: the one extension id the suite is allowed to pair. */
const registryFile = process.env.OMP_RELAY_E2E_REGISTRY ?? "";
const extensionDir = process.env.OMP_RELAY_E2E_EXTENSION ?? "";
/** The Chrome id the suite must present, derived from the registered folder exactly as Chrome does. */
const extensionId = extensionIdForPath(extensionDir);

const relay = startRelayServer({ port: 0, installRegistryFile: registryFile, log: () => {} });
console.log(`RELAY ${relay.port} ${extensionId}`);

for await (const _ of Bun.stdin.stream()) {
	// Serve until the parent closes stdin.
}
relay.stop();
