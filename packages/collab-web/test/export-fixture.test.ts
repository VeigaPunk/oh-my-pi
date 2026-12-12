import { describe, expect, it } from "bun:test";
import { inlineOfflineDependencies, parseExportFixtureArgs, replaceExportViewer } from "../scripts/export-fixture";

const remoteTag = '<script defer src="https://build.stencil.so/viewer.js" integrity="sha256-old"></script>';
const inlineTag =
	'<script>window.addEventListener("DOMContentLoaded",function(){\nconst old = "<\\/script";\n});</script>';

describe("export fixture arguments", () => {
	it("accepts exactly one output in either offline position", () => {
		expect(parseExportFixtureArgs(["out.html"])).toEqual({ offline: false, outputArg: "out.html" });
		expect(parseExportFixtureArgs(["--offline", "out.html"])).toEqual({ offline: true, outputArg: "out.html" });
		expect(parseExportFixtureArgs(["out.html", "--offline"])).toEqual({ offline: true, outputArg: "out.html" });
	});

	it("rejects extra positionals and unknown flags before any export side effects", () => {
		for (const args of [[], ["a.html", "b.html"], ["--bogus", "a.html"], ["--offline"]]) {
			expect(() => parseExportFixtureArgs(args)).toThrow("Usage:");
		}
	});
});

describe("export viewer replacement", () => {
	it("replaces hosted and source-checkout viewers without interpreting dollar patterns", () => {
		for (const tag of [remoteTag, inlineTag]) {
			const html = `<!doctype html><script>const theme = true;</script>${tag}`;
			const result = replaceExportViewer(html, "const keep = '$&';", false);
			expect(result).toContain("const keep = '$&';");
			expect(result).toContain("const theme = true;");
			expect(result).not.toContain(tag);
		}
	});

	it("rejects missing or ambiguous viewer shapes", () => {
		expect(() => replaceExportViewer("<p>none</p>", "viewer", false)).toThrow("neither a pinned remote viewer");
		expect(() => replaceExportViewer(`${inlineTag}${inlineTag}`, "viewer", false)).toThrow("exactly one");
	});
});

describe("offline dependency inlining", () => {
	it("verifies SRI and escapes closing script text", async () => {
		const source = 'const ending = "</script>";';
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
		const integrity = `sha256-${Buffer.from(digest).toString("base64")}`;
		const tag = (name: string) =>
			`<script defer src="https://stencil.so/assets/omp/${name}.abcdef.js" integrity="${integrity}" crossorigin="anonymous"></script>`;
		const fetcher = async () => new Response(source);
		const html = await inlineOfflineDependencies(`${tag("marked")}${tag("highlight")}`, fetcher);
		expect(html).toContain('const ending = "<\\/script>";');
		expect(html).not.toContain("<script defer src=");
	});

	it("fails closed on an SRI mismatch", async () => {
		const html =
			'<script defer src="https://stencil.so/assets/omp/marked.abcdef.js" integrity="sha256-wrong"></script>' +
			'<script defer src="https://stencil.so/assets/omp/highlight.abcdef.js" integrity="sha256-wrong"></script>';
		const fetcher = async () => new Response("actual bytes");
		await expect(inlineOfflineDependencies(html, fetcher)).rejects.toThrow("Integrity mismatch");
	});
});
