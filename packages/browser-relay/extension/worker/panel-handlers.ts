/**
 * The worker's own panel request handlers: relay status and calls, tabs, captures, activity, groups and rpc sessions.
 * Feature modules (schedules, Teach, GIF export) register theirs through the same {@link WorkerContext}.
 */
import type {
	PanelCollabHost,
	PanelInstall,
	PanelPastSession,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import type { TabContext, WorkerContext } from "../messages";
import { trustedOpenDesignBaseUrl } from "../open-design-connection";
import { captureTab, clipTab } from "./capture";
import { enqueueGroupOp, groupPanelTabs } from "./groups";
import { cancelPick } from "./picks";
import { callRelay, relayStatus } from "./relay";
import type { RpcSessions } from "./rpc-sessions";
import { contextOf, focusTab, tabContext } from "./tabs";

function hasString<K extends string>(value: unknown, key: K): value is Record<K, string> {
	return typeof value === "object" && value !== null && key in value && typeof Reflect.get(value, key) === "string";
}

function isCollabHosts(value: unknown): value is PanelCollabHost[] {
	return Array.isArray(value) && value.every(host => hasString(host, "instanceId") && hasString(host, "cwd"));
}

function isInstalls(value: unknown): value is PanelInstall[] {
	return Array.isArray(value) && value.every(install => hasString(install, "dir"));
}

function isPastSessions(value: unknown): value is PanelPastSession[] {
	return (
		Array.isArray(value) &&
		value.every(
			session =>
				hasString(session, "path") &&
				hasString(session, "id") &&
				hasString(session, "cwd") &&
				hasString(session, "prompt") &&
				(Reflect.get(session, "title") === null || hasString(session, "title")) &&
				typeof Reflect.get(session, "modified") === "number",
		)
	);
}

/** The panel context of `windowId`'s active tab; null when the window has none (or is gone). */
export async function activeTabContext(windowId: number): Promise<TabContext | null> {
	const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
	return tab?.id === undefined ? null : await contextOf({ ...tab, id: tab.id });
}

/** Register the worker's panel request handlers on `ctx`. */
export function installPanelHandlers(ctx: WorkerContext, rpcSessions: RpcSessions): void {
	ctx.handle("relayStatus", async () => relayStatus());
	ctx.handle("openDesign", async () => {
		const connection = await callRelay({ op: "openDesign" });
		if (!hasString(connection, "baseUrl") || !hasString(connection, "token"))
			throw new Error("omp relay answered openDesign with an unexpected shape");
		return { baseUrl: trustedOpenDesignBaseUrl(connection.baseUrl), token: connection.token };
	});
	ctx.handle("collabHosts", async () => {
		const hosts = await callRelay({ op: "collabHosts" });
		if (!isCollabHosts(hosts)) throw new Error("omp relay answered collabHosts with an unexpected shape");
		return hosts;
	});
	ctx.handle("collabLink", async ({ instanceId }) => {
		const link = await callRelay({ op: "collabLink", instanceId });
		if (!hasString(link, "url")) throw new Error("omp relay answered collabLink without a url");
		return { url: link.url };
	});
	ctx.handle("installs", async () => {
		const installs = await callRelay({ op: "installs" });
		if (!isInstalls(installs)) throw new Error("omp relay answered installs with an unexpected shape");
		return installs;
	});
	ctx.handle("pastSessions", async ({ cwds }) => {
		const sessions = await callRelay({ op: "pastSessions", cwds });
		if (!isPastSessions(sessions)) throw new Error("omp relay answered pastSessions with an unexpected shape");
		return sessions;
	});
	// The window comes from the port's `hello`, never from the request: `activeTab` answers for the window this panel
	// lives in, and a request field is not a scope.
	ctx.handle("activeTab", (_request, panel) => activeTabContext(panel.windowId));
	ctx.handle("tabContext", ({ tabId }) => tabContext(tabId));
	// `capture` and `clipPage` read a page and hand it to the Open Design daemon, so the tab must belong to this
	// panel's window. `cancelCapture`, `setActivity`, `focusTab`, `groupTabs` and `rpcOpen` stay unrestricted on
	// purpose: a session's tabs are stored by id and the user may drag one to another window, so narrowing them would
	// break the session following its tab — and none of them reads page content (`cancelCapture` only ends a pick).
	ctx.handle("capture", ({ tabId, mode, pickId }, panel) =>
		captureTab(panel.windowId, tabId, mode, pickId),
	);
	ctx.handle("clipPage", ({ tabId, selection, screenshot, pickId }, panel) =>
		clipTab(panel.windowId, tabId, { selection, screenshot }, pickId),
	);
	ctx.handle("cancelCapture", async ({ tabId, pickId }) => {
		// End the pick locally first: a renderer frozen mid-pick answers the tab message never, and the panel's cancel
		// must not queue behind it. The message still goes out, unawaited, so a live overlay clears its picker; the id
		// prevents cross-feature cancellation.
		cancelPick(pickId);
		void chrome.tabs.sendMessage(tabId, { omp: "overlay", op: "cancelPick", pickId }, { frameId: 0 }).catch(() => {});
	});
	ctx.handle("setActivity", ({ tabId, activity }) => ctx.setActivity(tabId, activity));
	ctx.handle("focusTab", ({ tabId }) => focusTab(tabId));
	ctx.handle("groupTabs", ({ tabIds, title, groupId }) => enqueueGroupOp(() => groupPanelTabs(tabIds, title, groupId)));
	ctx.handle("rpcOpen", ({ cwd, title, tabIds, resume }) => rpcSessions.open({ cwd, title, tabIds, resume }));
	ctx.handle("rpcSend", async ({ sessionKey, line }) => rpcSessions.send(sessionKey, line));
	ctx.handle("rpcClose", ({ sessionKey }) => rpcSessions.close(sessionKey));
	ctx.handle("rpcSessions", () => rpcSessions.list());
}
