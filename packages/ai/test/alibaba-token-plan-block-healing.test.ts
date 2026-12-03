import { afterEach, describe, expect, it } from "bun:test";
import { type AuthCredentialStore, AuthStorage, type StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { alibabaTokenPlanRankingStrategy } from "@oh-my-pi/pi-ai/usage/alibaba-token-plan";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";

// A block set while the plan window was spent (before a Credit Pack was bought,
// or while the add-on list failed) must lift once a live report shows the
// funded pool; API-key blocks are never re-probed by selection.
const PROVIDER = "alibaba-token-plan";
const KEY = serializeAlibabaTokenPlanCredential("sk-sp-test", "session_id=test");
const KEY_REFERENCE = "TOKEN_PLAN_KEY";

function limit(id: "7d" | "addon", usedFraction: number): UsageLimit {
	return {
		id: `credits:${id}`,
		label: id,
		scope: { provider: PROVIDER, windowId: id },
		window: { id, label: id, ...(id === "7d" ? { resetsAt: Date.now() + 86_400_000 } : {}) },
		amount: { used: usedFraction * 100, usedFraction, unit: "percent" },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

const storages: AuthStorage[] = [];
afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
});

/** Runs one usage refresh over an API-key row blocked under `alibaba-token-plan:api_key`; returns cleared scopes. */
async function refreshBlocked(limits: UsageLimit[], storedKey = KEY): Promise<string[]> {
	const rows: StoredAuthCredential[] = [
		{ id: 1, provider: PROVIDER, credential: { type: "api_key", key: storedKey }, disabledCause: null },
	];
	// Keyed by provider key: a lookup under the wrong credential type misses, as it does in SQLite.
	const blocks = new Map([[`1:${PROVIDER}:api_key:`, Date.now() + 3 * 86_400_000]]);
	const cleared: string[] = [];
	const cache = new Map<string, { value: string; expiresAtSec: number }>();
	const store: AuthCredentialStore = {
		close() {},
		listAuthCredentials: provider => rows.filter(row => provider === undefined || row.provider === provider),
		updateAuthCredential() {},
		deleteAuthCredential: async () => false,
		tryDisableAuthCredentialIfMatches: () => false,
		replaceAuthCredentials: async () => rows,
		upsertAuthCredential: async () => rows,
		async deleteAuthCredentials() {},
		getCredentialBlock: (credentialId, providerKey, scope) => blocks.get(`${credentialId}:${providerKey}:${scope}`),
		upsertCredentialBlock: block => {
			blocks.set(`${block.credentialId}:${block.providerKey}:${block.blockScope}`, block.blockedUntilMs);
		},
		deleteCredentialBlock: (credentialId, providerKey, scope) => {
			cleared.push(scope);
			blocks.delete(`${credentialId}:${providerKey}:${scope}`);
		},
		getCache(key) {
			const entry = cache.get(key);
			return entry && entry.expiresAtSec * 1000 > Date.now() ? entry.value : null;
		},
		setCache(key, value, expiresAtSec) {
			cache.set(key, { value, expiresAtSec });
		},
		cleanExpiredCache() {},
	};
	const report: UsageReport = { provider: PROVIDER, fetchedAt: Date.now(), limits };
	const usageProvider: UsageProvider = {
		id: PROVIDER,
		fetchUsage: async params => (params.credential.apiKey === KEY ? report : null),
	};
	const storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
		rankingStrategyResolver: provider => (provider === PROVIDER ? alibabaTokenPlanRankingStrategy : undefined),
		configValueResolver: async value => (value === KEY_REFERENCE ? KEY : value),
	});
	storages.push(storage);
	await storage.credentials.reload();
	await storage.usage.reports();
	return cleared;
}

describe("QwenCloud Token Plan usage-block healing", () => {
	it.each([
		["a literal key", KEY],
		["a key reference", KEY_REFERENCE],
	])("lifts a stale plan block once the add-on shows headroom (%s)", async (_, storedKey) => {
		expect(await refreshBlocked([limit("7d", 1), limit("addon", 0.0001)], storedKey)).toEqual([""]);
	});

	it.each([
		["the add-on is spent", [limit("7d", 1), limit("addon", 1)]],
		["no add-on was bought", [limit("7d", 1)]],
	])("keeps the block while %s", async (_, limits) => {
		expect(await refreshBlocked(limits)).toEqual([]);
	});
});
