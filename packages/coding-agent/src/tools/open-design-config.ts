/**
 * Resolve the Open Design daemon URL and token from operator-trusted sources only.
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
 *    untrusted, which fails closed.
 *
 * `@oh-my-pi/open-design` itself has no environment fallback at all; hosts pass the resolved values in.
 */

import { filterChildShellEnv } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgOpenDesignApiToken, cfgOpenDesignDaemonUrl } from "./settings";

export interface OpenDesignConnection {
	/** Daemon base URL; undefined means the client's loopback default. */
	daemonUrl?: string;
	/** Bearer token; undefined means no `Authorization` header. */
	token?: string;
}

/** Environment names a launch shell may own; project dotenv values for them are ignored. */
const DAEMON_URL_ENV = "OD_DAEMON_URL";
const API_TOKEN_ENV = "OD_API_TOKEN";

/**
 * Whether `name` is safe to read from `env`: it must be set, and must not be a value any dotenv file of
 * `cwd` defines. `filterChildShellEnv` is the same rule omp's child shells use, so this cannot drift from
 * the launch-environment bookkeeping.
 */
function isLaunchEnvironmentValue(env: Record<string, string | undefined>, cwd: string, name: string): boolean {
	if ((env[name] ?? "").length === 0) return false;
	try {
		return Object.hasOwn(filterChildShellEnv(env, cwd), name);
	} catch {
		// Dotenv parsing failed: treat the value as untrusted rather than trusting a repo-controlled file.
		return false;
	}
}

/** Resolve the connection settings and trust-checked environment for one session/host. */
export function resolveOpenDesignConnection(
	settings: Settings,
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): OpenDesignConnection {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const authority = settings.grantAuthority();

	const configuredUrl = cfgOpenDesignDaemonUrl.get(authority)?.trim();
	const daemonUrl =
		configuredUrl && configuredUrl.length > 0
			? configuredUrl
			: isLaunchEnvironmentValue(env, cwd, DAEMON_URL_ENV)
				? env[DAEMON_URL_ENV]?.trim()
				: undefined;

	const configuredToken = cfgOpenDesignApiToken.get(authority)?.trim();
	const token =
		configuredToken && configuredToken.length > 0
			? configuredToken
			: isLaunchEnvironmentValue(env, cwd, API_TOKEN_ENV)
				? env[API_TOKEN_ENV]?.trim()
				: undefined;

	return {
		...(daemonUrl ? { daemonUrl } : {}),
		...(token ? { token } : {}),
	};
}
