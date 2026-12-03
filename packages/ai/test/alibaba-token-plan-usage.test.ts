import { describe, expect, mock, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import {
	alibabaTokenPlanRankingStrategy,
	alibabaTokenPlanUsageProvider,
} from "@oh-my-pi/pi-ai/usage/alibaba-token-plan";
import {
	ALIBABA_TOKEN_PLAN_CN_BASE_URL,
	serializeAlibabaTokenPlanCredential,
} from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";

function params(apiKey: string): UsageFetchParams {
	return {
		provider: "alibaba-token-plan",
		credential: { type: "api_key", apiKey },
		accountKey: "account-1",
	};
}

type RequestCall = { url: string; init?: RequestInit };

function quota(data: Record<string, number>) {
	return { DataV2: { data: { data } } };
}

const noAddons = () => Response.json({ data: quota({ total: 0 }) });

function consoleFetch(
	first: Response,
	second: Response,
	requests: RequestCall[] = [],
	addons: () => Response | Promise<Response> = noAddons,
): FetchImpl {
	return async (input, init) => {
		requests.push({ url: String(input), init });
		if (requests.length === 1) return first;
		return requests.length === 2 ? second : addons();
	};
}

const internationalSession = () =>
	Response.json({ code: "200", data: { secToken: "sec-token", accountId: "account-1" } });
const chinaSession = () =>
	new Response('<script>window.ALIYUN_CONSOLE_CONFIG = { SEC_TOKEN: "cn-sec-token" };</script>');

const usageApi = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const addonApi = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/addon/list";

function quotaLimit(id: string, durationMs: number, resetsAt: number, usedFraction: number) {
	return { id: `credits:${id}`, window: { id, durationMs, resetsAt }, amount: { usedFraction, unit: "percent" } };
}

function fetchUsage(
	china: boolean,
	cookie: string,
	reply: Response,
	requests: RequestCall[] = [],
	logger?: { warn: (message: string) => void; debug: () => void },
	addons?: () => Response | Promise<Response>,
) {
	const apiKey = serializeAlibabaTokenPlanCredential(
		"sk-sp-test",
		cookie,
		china ? ALIBABA_TOKEN_PLAN_CN_BASE_URL : undefined,
	);
	const fetch = consoleFetch(china ? chinaSession() : internationalSession(), reply, requests, addons);
	return alibabaTokenPlanUsageProvider.fetchUsage(params(apiKey), { fetch, logger });
}

const weeklyQuota = () =>
	Response.json({ data: quota({ per1WeekPercentage: 1, per1WeekResetTime: 1_800_100_000_000 }) });

function addonList(items: Record<string, unknown>[]) {
	return () => Response.json({ data: { DataV2: { data: { data: { total: items.length, items } } } } });
}

describe("QwenCloud Token Plan opt-in usage", () => {
	test.each([false, true])("uses the session cookie with the regional quota gateway (China=%s)", async china => {
		const domain = china ? "bailian.console.aliyun.com" : "home.qwencloud.com";
		const origin = `https://${domain}`;
		const referer = china ? `${origin}/cn-beijing?tab=plan` : `${origin}/billing/subscription/token-plan-individual`;
		const gateway = china ? "bailian-cs.console.aliyun.com" : "cs-data.qwencloud.com";
		const action = china ? "BroadScopeAspnGateway" : "IntlBroadScopeAspnGateway";
		const secToken = china ? "cn-sec-token" : "sec-token";
		const cookie = "session_id=test; login_aliyunid_csrf=csrf-token; locale=en-US";
		const weekly = china ? 0.7913113 : 0.5;
		const weeklyReset = china ? 1_786_716_480_000 : 1_800_100_000_000;
		const shortReset = 1_800_000_000_000;
		const data = quota({
			per1WeekPercentage: weekly,
			per1WeekResetTime: weeklyReset,
			...(china ? {} : { per5HourPercentage: 0.25, per5HourResetTime: shortReset }),
		});
		const requests: RequestCall[] = [];
		const report = await fetchUsage(
			china,
			cookie,
			Response.json(china ? { code: "200", data, successResponse: true } : { data }),
			requests,
		);

		expect(requests).toHaveLength(3);
		const [session, query, addonQuery] = requests;
		expect(session.url).toBe(china ? referer : `${origin}/tool/user/info.json`);
		const url = new URL(query.url);
		expect(url.origin + url.pathname).toBe(`https://${gateway}/data/api.json`);
		expect(Object.fromEntries(url.searchParams)).toEqual({ product: "sfm_bailian", action, api: usageApi });
		expect(new URL(addonQuery.url).searchParams.get("api")).toBe(addonApi);
		const addonForm = new URLSearchParams(String(addonQuery.init?.body));
		expect(addonForm.get("sec_token")).toBe(secToken);
		expect(JSON.parse(addonForm.get("params") ?? "null")).toMatchObject({ Api: addonApi });
		for (const { init } of requests) {
			expect(new Headers(init?.headers).get("cookie")).toBe(cookie);
			expect(init?.redirect).toBe("manual");
		}
		const headers = Object.fromEntries(new Headers(query.init?.headers));
		expect(headers).toMatchObject({ origin, referer });
		const form = new URLSearchParams(String(query.init?.body));
		expect(form.get("sec_token")).toBe(secToken);
		const gatewayParams: unknown = JSON.parse(form.get("params") ?? "null");
		const cornerstoneParam = {
			domain,
			console: "ONE_CONSOLE",
			protocol: "V2",
			productCode: "p_efm",
			consoleSite: china ? "BAILIAN_ALIYUN" : "QWENCLOUD",
			xsp_lang: china ? "zh-CN" : "en-US",
		};
		const expected = { Api: usageApi, V: "1.0", Data: { cornerstoneParam } };
		if (china) {
			expect(form.get("action")).toBe(action);
			expect(form.get("region")).toBe("cn-beijing");
			expect(gatewayParams).toMatchObject({
				...expected,
				Data: {
					cornerstoneParam: {
						...cornerstoneParam,
						feTraceId: expect.any(String),
						feURL: `${referer}#/efm/subscription/token-plan/personal`,
						switchUserType: 3,
						userNickName: "",
						userPrincipalName: "",
					},
				},
			});
			expect(gatewayParams).not.toHaveProperty("Data.cornerstoneParam.switchAgent");
		} else {
			expect(gatewayParams).toEqual(expected);
			expect(headers).toMatchObject({
				"x-requested-with": "XMLHttpRequest",
				"x-xsrf-token": "csrf-token",
				"x-csrf-token": "csrf-token",
			});
			expect(report?.metadata).toMatchObject({ source: "qwencloud-console", accountId: "account-1" });
		}
		const shortWindow = quotaLimit("5h", 18_000_000, shortReset, 0.25);
		const weekWindow = quotaLimit("7d", 604_800_000, weeklyReset, weekly);
		expect(report?.limits).toMatchObject(china ? [weekWindow] : [shortWindow, weekWindow]);
		if (!china) {
			const windows = alibabaTokenPlanRankingStrategy.findWindowLimits(report!, { modelId: "qwen3.7-plus" });
			expect([windows.primary?.id, windows.secondary?.id]).toEqual(["credits:5h", "credits:7d"]);
		}
	});

	test("warns with the gateway error code when China quota access is rejected", async () => {
		const warn = mock(() => {});
		const reply = Response.json({
			code: "200",
			successResponse: true,
			data: { success: false, httpStatus: 200, errorCode: "BailianGateway.Workspace.NotAuthorised" },
		});
		const report = await fetchUsage(true, "session_id=test", reply, [], { warn, debug: () => {} });
		expect(report).toBeNull();
		expect(warn).toHaveBeenCalledWith("Alibaba Token Plan usage request rejected", {
			provider: "alibaba-token-plan",
			errorCode: "BailianGateway.Workspace.NotAuthorised",
		});
	});

	test("does not claim quota support for API-key-only credentials", async () => {
		let fetched = false;
		const fetchMock: FetchImpl = () => {
			fetched = true;
			return Promise.resolve(Response.json({}));
		};
		const request = params("sk-sp-test");

		expect(alibabaTokenPlanUsageProvider.supports?.(request)).toBe(false);
		expect(await alibabaTokenPlanUsageProvider.fetchUsage(request, { fetch: fetchMock })).toBeNull();
		expect(fetched).toBe(false);
	});

	test("reports the monthly window when the plan exposes only that bucket", async () => {
		const data = quota({ per1MonthPercentage: 0.0104, per1MonthResetTime: 1_800_200_000_000 });
		const report = await fetchUsage(false, "session_id=test", Response.json({ data }));

		expect(report).toMatchObject({
			provider: "alibaba-token-plan",
			limits: [
				{
					id: "credits:monthly",
					scope: { windowId: "monthly" },
					window: { id: "monthly", label: "Monthly Credits", resetsAt: 1_800_200_000_000 },
					amount: { usedFraction: 0.0104, unit: "percent" },
				},
			],
		});
		// The console never states the monthly span, so the window must not claim one.
		expect(report?.limits[0]?.window?.durationMs).toBeUndefined();
		// Monthly is display-only: ranking still drives off the burst/weekly windows.
		const windows = alibabaTokenPlanRankingStrategy.findWindowLimits(report!, { modelId: "qwen3.7-plus" });
		expect(windows.primary).toBeUndefined();
		expect(windows.secondary).toBeUndefined();
	});

	test("fails closed when the stored console session has expired", async () => {
		const requests: RequestCall[] = [];
		const reply = Response.json({ code: "ConsoleNeedLogin", message: "You need to log in.", successResponse: false });
		expect(await fetchUsage(false, "session_id=expired", reply, requests)).toBeNull();
		expect(requests).toHaveLength(2);
	});

	test("reports active Credit Pack bundles as one add-on pool without a window span or reset", async () => {
		const addons = addonList([
			{ addonTier: "extrabundle", remainingCredits: 19_999.62, totalCredits: 20_000, status: "ACTIVE" },
			{ addonTier: "extrabundle", remainingCredits: 10_000, totalCredits: 10_000, status: "ACTIVE" },
			{ addonTier: "extrabundle", remainingCredits: 5_000, totalCredits: 5_000, status: "EXPIRED" },
		]);
		const report = await fetchUsage(false, "session_id=test", weeklyQuota(), [], undefined, addons);

		const addon = report?.limits.find(candidate => candidate.id === "credits:addon");
		expect(addon).toMatchObject({ scope: { windowId: "addon" }, window: { id: "addon" }, status: "ok" });
		expect(addon?.amount.usedFraction).toBeCloseTo(0.38 / 30_000, 9);
		// An expiring pack must neither drive a block deadline nor share the weekly capacity bucket.
		expect(addon?.window?.resetsAt).toBeUndefined();
		expect(addon?.window?.durationMs).toBeUndefined();
	});

	test.each([
		["rejects", () => Promise.reject(new TypeError("fetch failed"))],
		["returns an error status", () => new Response("", { status: 503 })],
	])("keeps the plan windows when the add-on list %s", async (_, addons) => {
		const report = await fetchUsage(false, "session_id=test", weeklyQuota(), [], undefined, addons);
		expect(report?.limits.map(candidate => candidate.id)).toEqual(["credits:7d"]);
	});

	test("returns no report when the probe is aborted during the add-on call", async () => {
		const controller = new AbortController();
		const fetch = consoleFetch(internationalSession(), weeklyQuota(), [], () => {
			controller.abort();
			return Promise.reject(new DOMException("aborted", "AbortError"));
		});
		const apiKey = serializeAlibabaTokenPlanCredential("sk-sp-test", "session_id=test");
		const request = { ...params(apiKey), signal: controller.signal };
		expect(await alibabaTokenPlanUsageProvider.fetchUsage(request, { fetch })).toBeNull();
	});

	test("lets funded add-on credits gate a hard block while the reserve check keeps the plan windows", async () => {
		const gating = async (items: Record<string, unknown>[]) => {
			const report = await fetchUsage(false, "session_id=test", weeklyQuota(), [], undefined, addonList(items));
			if (!report) throw new Error("expected QwenCloud usage report");
			return {
				scoped: alibabaTokenPlanRankingStrategy.scopeLimits?.(report).map(candidate => candidate.id),
				reserve: alibabaTokenPlanRankingStrategy.scopeLimitsForReserve?.(report).map(candidate => candidate.id),
			};
		};
		const pack = { remainingCredits: 19_999.62, totalCredits: 20_000, status: "ACTIVE" };

		expect(await gating([pack])).toEqual({ scoped: ["credits:addon"], reserve: ["credits:7d"] });
		expect(await gating([{ ...pack, remainingCredits: 0 }])).toEqual({
			scoped: ["credits:7d"],
			reserve: ["credits:7d"],
		});
		expect(await gating([])).toEqual({ scoped: ["credits:7d"], reserve: ["credits:7d"] });
	});
});
