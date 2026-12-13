/**
 * Content-Security-Policy headers as the directives a test can require individually.
 *
 * The preview and scope responses carry a `sandbox allow-scripts` policy, and the proxy is free to add hardening
 * directives around it. Pinning the whole header in a live suite turns every such addition into a red run, so the
 * cases require the directive that carries the security property instead.
 */
export function cspDirectives(header: string | null): string[] {
	return (header ?? "")
		.split(";")
		.map(directive => directive.trim())
		.filter(directive => directive !== "");
}
