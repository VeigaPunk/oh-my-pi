#!/usr/bin/env bun
/**
 * Export the canned collab session, including every Open Design tool card.
 *
 *   bun scripts/export-fixture.ts /path/to/collab-fixture.html
 *   bun scripts/export-fixture.ts --offline /path/to/collab-fixture.html
 *
 * `--offline` verifies the two pinned shared-library SRI hashes and inlines them,
 * so opening the resulting file makes no network requests. Generation itself
 * downloads those libraries once. The source-checkout viewer is already inline.
 */
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildExportViewer } from "./build-export-viewer";
import { fixtureEntries, fixtureHeader } from "./fixture";

const args = Bun.argv.slice(2);
const offline = args.includes("--offline");
const outputArg = args.find(arg => !arg.startsWith("--"));
if (!outputArg || args.some(arg => arg.startsWith("--") && arg !== "--offline")) {
	throw new Error("Usage: bun scripts/export-fixture.ts [--offline] <output.html>");
}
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

	if (offline) {
		const dependencyTag =
			/<script defer src="(https:\/\/stencil\.so\/assets\/omp\/(?:marked|highlight)\.[a-f0-9]+\.js)" integrity="(sha256-[^"]+)"[^>]*><\/script>/g;
		const tags = [...html.matchAll(dependencyTag)];
		if (tags.length !== 2) throw new Error(`Expected two pinned export dependencies, found ${tags.length}`);
		for (const [tag, url, integrity] of tags) {
			const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
			if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
			const bytes = new Uint8Array(await response.arrayBuffer());
			const digest = await crypto.subtle.digest("SHA-256", bytes);
			const actualIntegrity = `sha256-${Buffer.from(digest).toString("base64")}`;
			if (actualIntegrity !== integrity) throw new Error(`Integrity mismatch for ${url}`);
			const source = new TextDecoder().decode(bytes).replace(/<\/script/gi, match => `<\\/${match.slice(2)}`);
			html = html.replace(tag, () => `<script>\n${source}\n</script>`);
		}
	}
	const viewerTag = /<script defer src="https:\/\/build\.stencil\.so\/[^"]+"[^>]*><\/script>/i.exec(html);
	if (!viewerTag) throw new Error("The installed exporter did not emit its pinned remote viewer tag");
	const inlineViewer = offline
		? `<script>\n${viewerSource}\n</script>`
		: `<script>window.addEventListener("DOMContentLoaded",function(){\n${viewerSource}\n});</script>`;
	html = html.replace(viewerTag[0], () => inlineViewer);
	if (/<script[^>]*\bsrc=/i.test(html)) {
		if (offline) throw new Error("An external script remains in the offline export");
		if (/https:\/\/build\.stencil\.so/.test(html)) throw new Error("The remote viewer remains in the export");
	}
	await Bun.write(outputPath, html);
	console.log(`Exported ${outputPath}${offline ? " (offline)" : ""}`);
} finally {
	await fs.rm(workDir, { recursive: true, force: true });
}
