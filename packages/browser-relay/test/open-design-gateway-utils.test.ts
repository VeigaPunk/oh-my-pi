import { describe, expect, it } from "bun:test";
import type { DocumentPreview } from "@oh-my-pi/open-design/contract";
import { documentPreviewHtml, parseExportFilename } from "../extension/panel/open-design-gateway-utils";

describe("parseExportFilename", () => {
	it("decodes RFC 5987 UTF-8 filename* ahead of the plain filename", () => {
		expect(
			parseExportFilename(
				`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20final.pdf; filename="fallback.pdf"`,
				"pdf",
			),
		).toBe("résumé final.pdf");
	});

	it("accepts a language tag in filename* and unescapes a quoted filename", () => {
		expect(parseExportFilename("attachment; filename*=UTF-8'en'deck%20final.pptx", "pptx")).toBe("deck final.pptx");
		expect(parseExportFilename(`attachment; filename="ekstre \\"mart\\".pdf"`, "pdf")).toBe('ekstre "mart".pdf');
	});

	it("keeps only the last path segment and strips control characters", () => {
		expect(parseExportFilename(`attachment; filename="../../etc/passwd"`, "html")).toBe("passwd");
		expect(parseExportFilename(`attachment; filename="C:\\Users\\me\\deck\u0000.html"`, "html")).toBe("deck.html");
		expect(parseExportFilename(`attachment; filename="..\\..\\evil.html"`, "html")).toBe("evil.html");
		expect(parseExportFilename(`attachment; filename*=UTF-8''..%2F..%2Fsecret.html`, "html")).toBe("secret.html");
	});

	it("strips bidi overrides and format controls from export names", () => {
		expect(parseExportFilename(`attachment; filename="report\u202Efdp.exe"`, "pdf")).toBe("reportfdp.exe");
		expect(parseExportFilename("attachment; filename*=UTF-8''report%E2%80%AEfdp.exe", "pdf")).toBe("reportfdp.exe");
		expect(parseExportFilename(`attachment; filename="\u202E\u200F"`, "zip")).toBe("open-design.zip");
	});

	it("falls back to the extension of every allowed format when no usable name remains", () => {
		const fallbacks = [
			["html", "open-design.html"],
			["pdf", "open-design.pdf"],
			["pptx", "open-design.pptx"],
			["mp4", "open-design.mp4"],
			["zip", "open-design.zip"],
			["image", "open-design.png"],
		] as const;
		for (const [format, expected] of fallbacks) {
			expect(parseExportFilename("attachment", format)).toBe(expected);
		}
		expect(parseExportFilename(null, "html")).toBe("open-design.html");
		expect(parseExportFilename('attachment; filename=".."', "pdf")).toBe("open-design.pdf");
		expect(parseExportFilename("attachment; filename*=UTF-8''%E0%A4%A", "pptx")).toBe("open-design.pptx");
	});

	it("uses the quoted filename when filename* decodes to nothing", () => {
		expect(parseExportFilename(`attachment; filename*=UTF-8''; filename="fallback.mp4"`, "mp4")).toBe("fallback.mp4");
	});
});

describe("documentPreviewHtml", () => {
	it("escapes every daemon string and renders sections in order", () => {
		const preview: DocumentPreview = {
			kind: "document",
			title: `Q4 <Plan> & "review"`,
			sections: [
				{ title: "Summary", lines: ["Revenue < 10%", "A & B", `quote "x" and 'y'`] },
				{ title: "Next <steps>", lines: [] },
			],
		};

		const html = documentPreviewHtml(preview);

		expect(html).toStartWith("<!doctype html>");
		expect(html).toContain("<title>Q4 &lt;Plan&gt; &amp; &quot;review&quot;</title>");
		expect(html).toContain("<h1>Q4 &lt;Plan&gt; &amp; &quot;review&quot;</h1>");
		expect(html).toContain("<h2>Summary</h2>");
		expect(html).toContain("<li>Revenue &lt; 10%</li>");
		expect(html).toContain("<li>A &amp; B</li>");
		expect(html).toContain("<li>quote &quot;x&quot; and &#39;y&#39;</li>");
		expect(html).toContain("<h2>Next &lt;steps&gt;</h2>");
		expect(html).not.toContain("Revenue < 10%");
		expect(html.indexOf("<h2>Summary</h2>")).toBeLessThan(html.indexOf("<h2>Next &lt;steps&gt;</h2>"));
		expect(html.indexOf("<li>Revenue &lt; 10%</li>")).toBeLessThan(html.indexOf("<li>A &amp; B</li>"));
		expect(html.slice(html.indexOf("<h2>Next &lt;steps&gt;</h2>"))).not.toContain("<ul>");
	});

	it("cannot be broken out of by markup inside a title or line", () => {
		const preview: DocumentPreview = {
			kind: "presentation",
			title: `</title><script>alert("title")</script>`,
			sections: [
				{
					title: `</h2><img src=x onerror=alert("section")>`,
					lines: [`<script>alert("line")</script>`],
				},
			],
		};

		const html = documentPreviewHtml(preview);

		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<img ");
		expect(html).toContain("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;");
		expect(html).toContain("&lt;script&gt;alert(&quot;line&quot;)&lt;/script&gt;");
	});

	it("reports an empty preview instead of rendering an empty list", () => {
		const html = documentPreviewHtml({ kind: "spreadsheet", title: "Empty", sections: [] });

		expect(html).toContain("<p>No preview sections.</p>");
		expect(html).not.toContain("<ul>");
	});

	it("puts its CSP meta inside the head, ahead of any style", () => {
		const html = documentPreviewHtml({ kind: "document", title: "t", sections: [] });
		const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
		expect(head).toContain(
			`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
		);
		expect(head.indexOf("Content-Security-Policy")).toBeLessThan(head.indexOf("<style>"));
		// The preview must stay closed under `default-src 'none'`: no external resource references.
		expect(html).not.toMatch(/\b(?:src|href)=/);
	});
});
