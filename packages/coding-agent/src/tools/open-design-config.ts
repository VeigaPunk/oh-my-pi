/**
 * Resolve the Open Design daemon URL, token, and preview budget from operator-trusted sources only.
 *
 * The daemon URL and token are capabilities: a wrong URL receives the bearer, and a wrong token drives
 * someone else's daemon. A repository's `.env` is writable by that repository, and `pi-utils/env` merges
 * project dotenv files into `process.env`, so reading `OD_DAEMON_URL`/`OD_API_TOKEN` straight from the
 * environment lets a cloned repo redirect the daemon (observed: a project `.env` re-pointed the URL and
 * the tool sent `Authorization: Bearer <OD_API_TOKEN>` to the attacker).
 *
 * This module therefore resolves, in order:
 * 1. the operator's settings layers (`grantAuthority()` drops every project layer), then
 * 2. the environment, but only a value the launch shell owns: `filterChildShellEnv` removes every name
 *    that any of the project's dotenv files define, so what survives came from the shell, `~/.env`, or
 *    the agent directory — not from the checkout. A name absent from the filtered env is treated as
 *    untrusted, which fails closed. When a name was injected and then suppressed as project-owned, its
 *    operator value is recovered from the agent directory, the config root, or `~/.env` directly.
 *
 * The preview timeout is an operator budget as well: only the settings layers above supply it, never the
 * environment, so a checkout cannot stretch the stats dashboard's fetch budget.
 *
 * `@oh-my-pi/open-design` itself has no environment fallback at all; hosts pass the resolved values in.
 */

import * as path from "node:path";
import { filterChildShellEnv, getConfigRootDir, parseEnvFile } from "@oh-my-pi/pi-utils";
import { getDotenvProjectDir, homeDir } from "@oh-my-pi/pi-utils/dotenv-pin";
import type { Settings } from "../config/settings";
import { cfgOpenDesignApiToken, cfgOpenDesignDaemonUrl, cfgOpenDesignPreviewTimeoutMs } from "./settings";

export interface OpenDesignConnection {
	/** Daemon base URL; undefined means the client's loopback default. */
	daemonUrl?: string;
	/** Bearer token; undefined means no `Authorization` header. */
	token?: string;
	/** Upper bound for proxied preview fetches, in milliseconds; undefined keeps the dashboard's default. */
	previewTimeoutMs?: number;
}

/** Environment names a launch shell may own; project dotenv values for them are ignored. */
const DAEMON_URL_ENV = "OD_DAEMON_URL";
const API_TOKEN_ENV = "OD_API_TOKEN";

/**
 * Recover a name from OMP's own dotenv layers — the agent directory, the config root, then home.
 *
 * A missing or unreadable layer parses as empty, so a bad layer fails closed and the next one still
 * gets its chance; this never throws and never looks at a checkout's dotenv files.
 */
function operatorDotenvValue(name: string, agentDir: string): string | undefined {
	for (const layer of [
		path.join(agentDir, ".env"),
		path.join(getConfigRootDir(), ".env"),
		path.join(homeDir, ".env"),
	]) {
		const value = parseEnvFile(layer)[name]?.trim();
		if (value) return value;
	}
	return undefined;
}

/**
 * Trust-check one launch-environment name. A name the filtered launch env keeps came from the shell or
 * an operator dotenv layer; a name it dropped after the value reached the environment was injected and
 * then treated as project-owned, so only the operator's own dotenv layers may supply it.
 */
function launchEnvironmentValue(
	name: string,
	env: Record<string, string | undefined>,
	launchEnv: Record<string, string>,
	agentDir: string,
): string | undefined {
	if (Object.hasOwn(launchEnv, name)) return env[name]?.trim() || undefined;
	if (!env[name]) return undefined;
	return operatorDotenvValue(name, agentDir);
}

/** Resolve the connection settings and trust-checked environment for one session/host. */
export function resolveOpenDesignConnection(
	settings: Settings,
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): OpenDesignConnection {
	const env = options.env ?? process.env;
	// `cwd` is the launch directory, never a session's mutable cwd. The pinned default remains the
	// original launch directory even after `/cd` or a resumed session changes projects.
	const launchCwd = options.cwd ?? getDotenvProjectDir();
	const authority = settings.grantAuthority();
	const configuredUrl = cfgOpenDesignDaemonUrl.get(authority)?.trim();
	const configuredToken = cfgOpenDesignApiToken.get(authority)?.trim();
	const configuredPreviewTimeoutMs = cfgOpenDesignPreviewTimeoutMs.get(authority);
	const needsUrl = !configuredUrl;
	const needsToken = !configuredToken;
	let launchEnv: Record<string, string> = {};
	if ((needsUrl && env[DAEMON_URL_ENV]) || (needsToken && env[API_TOKEN_ENV])) {
		try {
			// Parse the launch dotenv layers once for both names. Any filtering failure fails closed.
			launchEnv = filterChildShellEnv(env, launchCwd);
		} catch {
			launchEnv = {};
		}
	}
	const agentDir = settings.getAgentDir();
	const environmentUrl = needsUrl ? launchEnvironmentValue(DAEMON_URL_ENV, env, launchEnv, agentDir) : undefined;
	const environmentToken = needsToken ? launchEnvironmentValue(API_TOKEN_ENV, env, launchEnv, agentDir) : undefined;
	const daemonUrl = configuredUrl || environmentUrl;
	const token = configuredToken || environmentToken;

	return {
		...(daemonUrl ? { daemonUrl } : {}),
		...(token ? { token } : {}),
		...(configuredPreviewTimeoutMs !== undefined ? { previewTimeoutMs: configuredPreviewTimeoutMs } : {}),
	};
}
