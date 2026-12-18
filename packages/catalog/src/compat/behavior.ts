/**
 * Typed accessors over the compiled runtime-behavior vocabulary
 * (`rules/runtime/behavior.kdl`): provider/model heuristics that run before
 * or outside exact bundled-model lookup — responses routing, API routing,
 * quota tiers, plan requirements, model limits, roster and discovery-mode
 * exclusions, hosted defaults, pricing peers, and per-role default models.
 */
import { globMatch } from "./cascade";
import rules from "./rules.json";
import type { CompiledMatchList } from "./types";

const behavior = rules.behavior;

function matchesList(match: CompiledMatchList, model: string, modelLower: string): boolean {
	if (match.exact?.some(candidate => candidate === model)) return true;
	if (match.prefix?.some(prefix => model.startsWith(prefix))) return true;
	if (match.substring?.some(sub => model.includes(sub))) return true;
	if (match.token !== undefined) {
		const parts = modelLower.split(/[^a-z0-9]+/);
		if (match.token.some(token => parts.includes(token))) return true;
	}
	if (match.glob?.some(pattern => globMatch(pattern, modelLower))) return true;
	return false;
}

/**
 * Conservative heuristic for a normalized, lowercase discovered model id with
 * no exact bundled record: whether it likely rides the OpenAI Responses API.
 */
export function isLikelyOpenAIResponsesId(model: string): boolean {
	const rule = behavior.openaiResponsesHeuristic;
	if (!rule) return false;
	if (rule.excludePrefixes.some(prefix => model.startsWith(prefix))) return false;
	if (rule.excludeSubstrings.some(sub => model.includes(sub))) return false;
	return rule.includePrefixes.some(prefix => model.startsWith(prefix));
}

/** Fixed Cursor `requestedModel` parameters declared for an exact wire model. */
export function cursorModelParameters(model: string): readonly { id: string; value: string }[] {
	return behavior.cursorParameters.filter(parameter => parameter.model === model);
}

/**
 * The catalog-declared quota scope or display tier for a provider model id.
 * Exact authored memberships win; provider-authored substring fallbacks
 * preserve quota semantics for newly discovered ids.
 */
export function quotaTierFor(provider: string, model: string): string | undefined {
	const rule = behavior.quotaTiers.find(candidate => candidate.provider === provider);
	if (!rule) return undefined;
	for (const tier of rule.tiers) {
		if (tier.models.includes(model)) return tier.label;
	}
	for (const fallback of rule.fallbacks) {
		if (model.includes(fallback.substring)) return fallback.label;
	}
	return rule.defaultTier;
}

/** Every quota scope a provider's `quota-tiers` rule declares (tiers, fallbacks, default), in authored order. */
export function quotaTierLabels(provider: string): readonly string[] {
	const rule = behavior.quotaTiers.find(candidate => candidate.provider === provider);
	if (!rule) return [];
	const labels = new Set<string>();
	for (const tier of rule.tiers) labels.add(tier.label);
	for (const fallback of rule.fallbacks) labels.add(fallback.label);
	if (rule.defaultTier !== undefined) labels.add(rule.defaultTier);
	return [...labels];
}

/** UTC offset for a provider's timezone-naive reset stamps, including its declared upstream endpoint. */
export function retryResetTimezoneOffsetFor(provider: string, baseUrl?: string): string | undefined {
	const direct = behavior.retryResetTimezones.find(rule => rule.provider === provider);
	if (direct) return direct.offset;
	if (baseUrl === undefined) return undefined;
	// Custom providers keep the configured spelling; the completions transport
	// strips trailing slashes before issuing the request, so match the same way.
	const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
	return behavior.retryResetTimezones.find(
		rule => rule.baseUrl !== undefined && rule.baseUrl.replace(/\/+$/, "") === normalizedBaseUrl,
	)?.offset;
}

/** One resolved API route for a provider model id. */
export interface ApiRouteMatch {
	/** Transport API the id rides. */
	api: string;
	/** Wire id after prefix stripping, when the route declares `strip-prefix`. */
	requestModelId?: string;
	/** True when no explicit `route` matched and the table's `default` API was returned. */
	isDefault?: true;
}

/**
 * Resolves the declared API route for a provider model id. Routes match in
 * declaration order; a `strip-prefix` route with a prefix matcher strips the
 * matched prefix off the wire id. Falls back to the node's `default` API.
 */
export function apiRouteFor(provider: string, model: string): ApiRouteMatch | undefined {
	const table = behavior.apiRoutes.find(candidate => candidate.provider === provider);
	if (!table) return undefined;
	const lower = model.toLowerCase();
	for (const route of table.routes) {
		if (!matchesList(route.match, model, lower)) continue;
		const out: ApiRouteMatch = { api: route.api };
		if (route.stripPrefix) {
			const prefix = route.match.prefix?.find(candidate => model.startsWith(candidate));
			if (prefix) out.requestModelId = model.slice(prefix.length);
		}
		return out;
	}
	return table.default !== undefined ? { api: table.default, isDefault: true } : undefined;
}

/** Exact model ids named by a provider's api-routes rules (cache-migration drop lists). */
export function apiRouteExactModelIds(provider: string): string[] {
	const table = behavior.apiRoutes.find(candidate => candidate.provider === provider);
	if (!table) return [];
	const ids: string[] = [];
	for (const route of table.routes) {
		for (const id of route.match.exact ?? []) {
			if (!ids.includes(id)) ids.push(id);
		}
	}
	return ids;
}

/** Declared context-window / max-token pins for a provider model id. */
export function modelLimitsFor(provider: string, model: string): { context?: number; maxTokens?: number } | undefined {
	for (const table of behavior.modelLimits) {
		if (table.provider !== provider) continue;
		const limit = table.limits.find(entry => entry.model === model);
		if (limit) {
			const out: { context?: number; maxTokens?: number } = {};
			if (limit.context !== undefined) out.context = limit.context;
			if (limit.maxTokens !== undefined) out.maxTokens = limit.maxTokens;
			return out;
		}
	}
	return undefined;
}

/**
 * Every `exclude-models` rule for one provider key, merged at module load
 * (rules OR together). Matching is against the lowercased model id, exactly as
 * `matchesList(match, lower, lower)` would compare it.
 */
interface ExcludeMatcher {
	/** A glob made only of `*` matches every id: the whole roster is excluded. */
	all: boolean;
	exact: Set<string>;
	prefix: string[];
	substring: string[];
	token: Set<string>;
	glob: string[];
}

const WILDCARD_PROVIDER = "*";

function isMatchAllGlob(pattern: string): boolean {
	for (let i = 0; i < pattern.length; i++) {
		if (pattern.charCodeAt(i) !== 42 /* * */) return false;
	}
	return true;
}

function buildExcludeIndex(): Map<string, ExcludeMatcher> {
	const index = new Map<string, ExcludeMatcher>();
	for (const rule of behavior.excludeModels) {
		let matcher = index.get(rule.provider);
		if (!matcher) {
			matcher = { all: false, exact: new Set(), prefix: [], substring: [], token: new Set(), glob: [] };
			index.set(rule.provider, matcher);
		}
		const { exact, prefix, substring, token, glob }: CompiledMatchList = rule.match;
		if (exact) for (const value of exact) matcher.exact.add(value);
		if (prefix) matcher.prefix.push(...prefix);
		if (substring) matcher.substring.push(...substring);
		if (token) for (const value of token) matcher.token.add(value);
		if (glob) {
			for (const pattern of glob) {
				if (isMatchAllGlob(pattern)) matcher.all = true;
				else matcher.glob.push(pattern);
			}
		}
	}
	return index;
}

const excludeIndex = buildExcludeIndex();
const wildcardExclude = excludeIndex.get(WILDCARD_PROVIDER);

/** Whether any `[a-z0-9]+` run of `lower` is a declared token (tokens are non-empty). */
function hasToken(tokens: Set<string>, lower: string): boolean {
	let start = -1;
	for (let i = 0; i <= lower.length; i++) {
		const code = i < lower.length ? lower.charCodeAt(i) : -1;
		if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
			if (start < 0) start = i;
		} else if (start >= 0) {
			if (tokens.has(lower.slice(start, i))) return true;
			start = -1;
		}
	}
	return false;
}

function excludeMatches(matcher: ExcludeMatcher, lower: string): boolean {
	if (matcher.all || matcher.exact.has(lower)) return true;
	for (const prefix of matcher.prefix) if (lower.startsWith(prefix)) return true;
	for (const sub of matcher.substring) if (lower.includes(sub)) return true;
	if (matcher.token.size > 0 && hasToken(matcher.token, lower)) return true;
	for (const pattern of matcher.glob) if (globMatch(pattern, lower)) return true;
	return false;
}

/**
 * Whether a provider roster entry is a declared non-chat/unsupported SKU. A rule
 * whose provider is `*` applies to every provider. Rules are indexed by provider
 * once at load, so a call checks only its provider's and the wildcard matchers.
 */
export function isExcludedModel(provider: string, model: string): boolean {
	const matcher = excludeIndex.get(provider);
	if (matcher?.all) return true;
	if (matcher === undefined && wildcardExclude === undefined) return false;
	const lower = model.toLowerCase();
	return (
		(matcher !== undefined && excludeMatches(matcher, lower)) ||
		(wildcardExclude !== undefined && matcher !== wildcardExclude && excludeMatches(wildcardExclude, lower))
	);
}

/** Whether an exact upstream discovery mode is excluded from a provider's coding-model roster. */
export function isExcludedDiscoveryMode(provider: string, mode: string): boolean {
	return behavior.excludeDiscoveryModes.some(rule => rule.provider === provider && rule.modes.includes(mode));
}

/**
 * Whether a provider is retired: its entire roster is excluded from the
 * generated bundle and must never be resurrected from the previous snapshot.
 */
export function isRetiredProvider(provider: string): boolean {
	return behavior.retiredProviders.includes(provider);
}

/**
 * Whether a provider's bundled rows may seed cross-provider bare-id enrichment
 * references. Gateway-namespaced providers (ClinePass) are isolated so their
 * limits, pricing, and reasoning controls never contaminate an unrelated proxy
 * model that happens to advertise the same bare id.
 */
export function isBareIdReferenceProvider(provider: string): boolean {
	return !behavior.referenceIsolatedProviders.includes(provider);
}

/** The declared subscription tier required to use a provider model id, if any. */
export function planRequirementFor(provider: string, model: string): string | undefined {
	const rule = behavior.planRequirements.find(candidate => candidate.provider === provider);
	if (!rule) return undefined;
	const lower = model.toLowerCase();
	for (const tier of rule.tiers) {
		if (matchesList(tier.match, model, lower)) return tier.tier;
	}
	return undefined;
}

/** Cross-provider pricing-peer resolution for one provider model id. */
export function pricingPeerFor(
	provider: string,
	model: string,
): { peers: readonly string[]; peerId: string } | undefined {
	const rule = behavior.pricingPeers.find(candidate => candidate.provider === provider);
	if (!rule) return undefined;
	const alias = rule.aliases.find(candidate => candidate.model === model);
	return { peers: rule.peers, peerId: alias?.peerId ?? model };
}

/**
 * Built-in default model selector chains per agent role (`smol`, `slow`,
 * `image`, …), most preferred first, in declaration order.
 */
export function roleDefaultModels(): Readonly<Record<string, readonly string[]>> {
	return behavior.roleDefaults;
}
