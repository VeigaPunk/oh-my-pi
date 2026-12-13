import { expect, it } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { TempDir } from "@oh-my-pi/pi-utils";

const apiKey: AuthCredential = { type: "api_key", key: "test-laptop-key" };
const login: OAuthCredential = {
	type: "oauth",
	access: "test-access",
	refresh: "test-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	accountId: "acct-1",
};
const other = { ...login, email: "other@example.com", accountId: "acct-2" };

it.each([[false], [true]])(
	"round-trips refreshable credentials and replaces matching accounts (seeded: %s)",
	async seeded => {
		using dir = TempDir.createSync("omp-auth-transfer-");
		const laptop = await SqliteAuthCredentialStore.open(dir.join("laptop.db"));
		const cloud = await SqliteAuthCredentialStore.open(dir.join("cloud.db"));
		try {
			await laptop.upsertAuthCredential("openai", apiKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(2);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("openai")).toEqual([apiKey]);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("keeps every API key of a provider and counts what it wrote", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-");
	const source = await SqliteAuthCredentialStore.open(dir.join("source.db"));
	const target = await SqliteAuthCredentialStore.open(dir.join("target.db"));
	try {
		await source.upsertAuthCredential("openai", { type: "api_key", key: "test-key-a" });
		await source.upsertAuthCredential("openai", { type: "api_key", key: "test-key-b" });
		await target.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
		const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(source)));
		expect((await importAuthCredentials(target, doc)).imported).toBe(2);
		expect(target.listAuthCredentials("openai").map(row => row.credential)).toEqual([
			{ type: "api_key", key: "test-key-a" },
			{ type: "api_key", key: "test-key-b" },
		]);

		const duplicate = parseAuthExport(
			JSON.stringify({
				version: 1,
				credentials: [
					{ provider: "openai", credential: { type: "api_key", key: "test-key-a" } },
					{ provider: "openai", credential: { type: "api_key", key: "test-key-a" } },
				],
			}),
		);
		expect((await importAuthCredentials(target, duplicate)).imported).toBe(1);
		expect(target.listAuthCredentials("openai").map(row => row.credential)).toEqual([
			{ type: "api_key", key: "test-key-a" },
		]);
	} finally {
		source.close();
		target.close();
	}
});

it("replaces every stored API key when the import file carries one", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-");
	const source = await SqliteAuthCredentialStore.open(dir.join("source.db"));
	const target = await SqliteAuthCredentialStore.open(dir.join("target.db"));
	try {
		await source.upsertAuthCredential("openai", { type: "api_key", key: "only-key" });
		await target.upsertAuthCredential("openai", { type: "api_key", key: "old-key-a" });
		await target.upsertAuthCredential("openai", { type: "api_key", key: "old-key-b" });
		const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(source)));
		expect((await importAuthCredentials(target, doc)).imported).toBe(1);
		expect(target.listAuthCredentials("openai").map(row => row.credential)).toEqual([
			{ type: "api_key", key: "only-key" },
		]);
	} finally {
		source.close();
		target.close();
	}
});

it("keeps an organization login beside a login of the same email without one", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-");
	const source = await SqliteAuthCredentialStore.open(dir.join("source.db"));
	const target = await SqliteAuthCredentialStore.open(dir.join("target.db"));
	try {
		const orgLogin: OAuthCredential = { ...login, orgId: "org-1" };
		await source.upsertAuthCredential("anthropic", orgLogin);
		await source.upsertAuthCredential("anthropic", login);
		const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(source)));
		expect(doc.credentials).toHaveLength(2);
		expect((await importAuthCredentials(target, doc)).imported).toBe(2);
		expect(target.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([orgLogin, login]);
	} finally {
		source.close();
		target.close();
	}
});

it("still replaces the stored login an earlier, collapsed entry of the file matches", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-");
	const target = await SqliteAuthCredentialStore.open(dir.join("target.db"));
	try {
		await target.upsertAuthCredential("github-copilot", { ...login, email: "stale@example.com" });
		const relogin: OAuthCredential = { ...login, accountId: "acct-2", access: "new-access" };
		const doc = parseAuthExport(
			JSON.stringify({
				version: 1,
				credentials: [
					{ provider: "github-copilot", credential: login },
					{ provider: "github-copilot", credential: relogin },
				],
			}),
		);
		expect((await importAuthCredentials(target, doc)).imported).toBe(1);
		expect(target.listAuthCredentials("github-copilot").map(row => row.credential)).toEqual([relogin]);
	} finally {
		target.close();
	}
});

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});
