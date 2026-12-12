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
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";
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
	const environmentUrl = Object.hasOwn(launchEnv, DAEMON_URL_ENV) ? env[DAEMON_URL_ENV]?.trim() : undefined;
	const environmentToken = Object.hasOwn(launchEnv, API_TOKEN_ENV) ? env[API_TOKEN_ENV]?.trim() : undefined;
	const daemonUrl = configuredUrl || (needsUrl ? environmentUrl : undefined);
	const token = configuredToken || (needsToken ? environmentToken : undefined);

	return {
		...(daemonUrl ? { daemonUrl } : {}),
		...(token ? { token } : {}),
	};
}
