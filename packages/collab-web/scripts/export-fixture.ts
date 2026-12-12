#!/usr/bin/env bun
/**
 * Export the canned collab session, including every Open Design tool card.
 *
 *   bun scripts/export-fixture.ts /path/to/collab-fixture.html
 *   bun scripts/export-fixture.ts --offline /path/to/collab-fixture.html
 *
 * `--offline` verifies the two pinned shared-library SRI hashes and inlines them,
 * so opening the resulting file makes no network requests. Generation itself
 * downloads those libraries once. Both hosted and source-checkout viewers are supported.
 */
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildExportViewer } from "./build-export-viewer";
import { fixtureEntries, fixtureHeader } from "./fixture";

const USAGE = "Usage: bun scripts/export-fixture.ts [--offline] <output.html>";

export function parseExportFixtureArgs(args: readonly string[]): { offline: boolean; outputArg: string } {
	const positionals = args.filter(arg => !arg.startsWith("--"));
	if (positionals.length !== 1 || args.some(arg => arg.startsWith("--") && arg !== "--offline")) {
		throw new Error(USAGE);
	}
	return { offline: args.includes("--offline"), outputArg: positionals[0] };
}

/** Inline the two SRI-pinned shared libraries, rejecting any byte mismatch. */
export async function inlineOfflineDependencies(
	html: string,
	fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
	const dependencyTag =
		/<script defer src="(https:\/\/stencil\.so\/assets\/omp\/(?:marked|highlight)\.[a-f0-9]+\.js)" integrity="(sha256-[^"]+)"[^>]*><\/script>/g;
	const tags = [...html.matchAll(dependencyTag)];
	if (tags.length !== 2) throw new Error(`Expected two pinned export dependencies, found ${tags.length}`);
	for (const [tag, url, integrity] of tags) {
		const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
		if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const digest = await crypto.subtle.digest("SHA-256", bytes);
		const actualIntegrity = `sha256-${Buffer.from(digest).toString("base64")}`;
		if (actualIntegrity !== integrity) throw new Error(`Integrity mismatch for ${url}`);
		const source = new TextDecoder().decode(bytes).replace(/<\/script/gi, match => `<\\/${match.slice(2)}`);
		html = html.replace(tag, () => `<script>\n${source}\n</script>`);
	}
	return html;
}

/** Replace either the published remote viewer or the one inlined by a source checkout. */
export function replaceExportViewer(html: string, viewerSource: string, offline: boolean): string {
	const remote = /<script defer src="https:\/\/build\.stencil\.so\/[^"]+"[^>]*><\/script>/i.exec(html);
	const inline = [
		...html.matchAll(
			/<script>window\.addEventListener\("DOMContentLoaded",function\(\)\{\n[\s\S]*?\n\}\);<\/script>/g,
		),
	];
	const tag = remote?.[0] ?? inline[0]?.[0];
	if (!tag || (!remote && inline.length !== 1)) {
		throw new Error("The exporter emitted neither a pinned remote viewer nor exactly one inlined development viewer");
	}
	const replacement = offline
		? `<script>\n${viewerSource}\n</script>`
		: `<script>window.addEventListener("DOMContentLoaded",function(){\n${viewerSource}\n});</script>`;
	return html.replace(tag, () => replacement);
}

async function main(args: readonly string[]): Promise<void> {
	const { offline, outputArg } = parseExportFixtureArgs(args);
	const outputPath = path.resolve(outputArg);
	await fs.mkdir(path.dirname(outputPath), { recursive: true });
	const workDir = await fs.mkdtemp(path.join(path.dirname(outputPath), ".omp-collab-export-"));
	const sessionFile = path.join(workDir, "collab-fixture.jsonl");

	try {
		// v3 preserves the fixture's entry ids and parent links; v1 migration re-ids them.
		await Bun.write(
			sessionFile,
			`${[{ ...fixtureHeader, version: 3 }, ...fixtureEntries].map(entry => JSON.stringify(entry)).join("\n")}\n`,
		);
		// Use the installed CLI's real exporter, then swap in this checkout's viewer so
		// the verification cannot accidentally exercise an older installed renderer.
		await $`omp --export ${sessionFile} ${outputPath}`.quiet();
		const viewerMetadata = await buildExportViewer({ outDir: workDir });
		const viewerSource = (await Bun.file(path.join(workDir, viewerMetadata.file)).text()).replace(
			/<\/script/gi,
			match => `<\\/${match.slice(2)}`,
		);
		let html = await Bun.file(outputPath).text();
		if (offline) html = await inlineOfflineDependencies(html);
		html = replaceExportViewer(html, viewerSource, offline);
		if (/<script[^>]*\bsrc=/i.test(html)) {
			if (offline) throw new Error("An external script remains in the offline export");
			if (/https:\/\/build\.stencil\.so/.test(html)) throw new Error("The remote viewer remains in the export");
		}
		await Bun.write(outputPath, html);
		console.log(`Exported ${outputPath}${offline ? " (offline)" : ""}`);
	} finally {
		await fs.rm(workDir, { recursive: true, force: true });
	}
}

if (import.meta.main) await main(Bun.argv.slice(2));
