import { describe, expect, it } from "bun:test";
import { MEDIA_FAILURE_NEXT_STEPS } from "@oh-my-pi/open-design/contract";
import { parse as parseHtml } from "parse5";
import {
	MAX_IMAGE_DATA_URL_BYTES,
	MAX_PREVIEW_HTML_CHARS,
	PREVIEW_CSP,
	formatByteSize,
	isMediaTaskSnapshot,
	mediaNextStep,
	mediaProgressLines,
	mediaStubLabels,
	mediaTaskState,
	safeExternalUrl,
	safeImageDataUrl,
	sandboxedPreviewDocument,
	stringList,
} from "./open-design-utils";

const CSP_META_RE = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/;

function externalUrl(value: unknown): string {
	const result = safeExternalUrl(value);
	if (result === null) throw new Error(`expected an external URL for ${String(value)}`);
	return result;
}

function preview(value: unknown): string {
	const result = sandboxedPreviewDocument(value);
	if (result === null) throw new Error(`expected a preview document for ${String(value)}`);
	return result;
}

function cspOf(document: string): string {
	const match = CSP_META_RE.exec(document);
	if (match === null) throw new Error(`preview has no CSP meta: ${document}`);
	return match[1];
}

describe("safeExternalUrl", () => {
	it("keeps absolute http(s) URLs but rejects embedded credentials", () => {
		const parsed = new URL(externalUrl("https://example.com:8443/path?q=1#frag"));
		expect(parsed.protocol).toBe("https:");
		expect(parsed.hostname).toBe("example.com");
		expect(parsed.port).toBe("8443");
		expect(safeExternalUrl("https://user:pass@example.com/private")).toBeNull();
	});

	it("accepts either protocol in any case and normalizes the scheme", () => {
		expect(externalUrl("HTTPS://Example.COM/Path")).toBe("https://example.com/Path");
		expect(new URL(externalUrl("HTTP://example.com")).protocol).toBe("http:");
		expect(externalUrl("  https://example.com/a  ")).toBe("https://example.com/a");
	});

	it("rejects non-http schemes, relative URLs and non-strings", () => {
		for (const value of [
			"javascript:alert(1)",
			"JavaScript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"ftp://example.com/file",
			"//example.com/path",
			"/relative/path",
			"example.com",
			"http://",
			"https://",
			"   ",
			null,
			42,
		]) {
			expect(safeExternalUrl(value)).toBeNull();
		}
	});
});

describe("safeImageDataUrl", () => {
	it("accepts signature-checked png/jpeg/webp/gif base64 payloads and preserves the input", () => {
		const png = "data:image/png;base64,iVBORw0KGgo=";
		expect(safeImageDataUrl(png)).toBe(png);
		for (const url of [
			"data:image/jpeg;base64,/9j/",
			"data:image/webp;base64,UklGRgAAAABXRUJQ",
			"data:image/gif;base64,R0lGODlh",
		]) {
			expect(safeImageDataUrl(url)).toBe(url);
		}
		expect(safeImageDataUrl("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=")).toBe("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=");
		expect(safeImageDataUrl("data:image/png;base64,AAAA")).toBeNull();
	});

	it("rejects SVG, AVIF, other schemes and malformed base64", () => {
		for (const value of [
			"data:image/svg+xml;base64,PHN2Zy8+",
			// The host producer transcodes AVIF/HEIF input; a card never receives one.
			"data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAA",
			"data:image/heic;base64,AAAA",
			"data:image/heif;base64,AAAA",
			"data:text/html;base64,PGI+",
			"https://example.com/a.png",
			"data:image/png,AAAA",
			"data:image/png;base64,",
			"data:image/png;base64,@@@@",
			"data:image/png;base64,AAAA=AAA",
			"data:image/png;base64,AAAAA",
			"data:image/png;base64,iVBO Rw0K",
			"data:image/jpg;base64,AAAA",
			"data:image/png;charset=utf-8;base64,AAAA",
			null,
			42,
		]) {
			expect(safeImageDataUrl(value)).toBeNull();
		}
	});

	it("enforces the contract's 64 KiB total-data-URL boundary", () => {
		const prefix = "data:image/png;base64,";
		const payloadChars = Math.floor((MAX_IMAGE_DATA_URL_BYTES - prefix.length) / 4) * 4;
		const decodedChars = (payloadChars / 4) * 3;
		const atLimit = `${prefix}${btoa(`\x89PNG\r\n\x1a\n${"A".repeat(decodedChars - 8)}`)}`;
		expect(atLimit.length).toBeLessThanOrEqual(MAX_IMAGE_DATA_URL_BYTES);
		expect(safeImageDataUrl(atLimit)).toBe(atLimit);
		const overLimit = `${prefix}${btoa(`\x89PNG\r\n\x1a\n${"A".repeat(decodedChars - 4)}`)}`;
		expect(overLimit.length).toBeGreaterThan(MAX_IMAGE_DATA_URL_BYTES);
		expect(safeImageDataUrl(overLimit)).toBeNull();
	});
});

describe("formatByteSize", () => {
	it("formats byte counts in 1024-based units", () => {
		expect(formatByteSize(0)).toBe("0 B");
		expect(formatByteSize(512)).toBe("512 B");
		expect(formatByteSize(1023)).toBe("1023 B");
		expect(formatByteSize(1024)).toBe("1 KiB");
		expect(formatByteSize(1536)).toBe("1.5 KiB");
		expect(formatByteSize(10 * 1024)).toBe("10 KiB");
		expect(formatByteSize(1024 * 1024)).toBe("1 MiB");
		expect(formatByteSize(Math.round(2.3 * 1024 * 1024))).toBe("2.3 MiB");
		expect(formatByteSize(5 * 1024 ** 3)).toBe("5 GiB");
		expect(formatByteSize(2 * 1024 ** 4)).toBe("2 TiB");
		expect(formatByteSize(1023.6)).toBe("1 KiB");
		expect(formatByteSize(1024 ** 2 - 1)).toBe("1 MiB");
		expect(formatByteSize(1024 ** 3 - 1)).toBe("1 GiB");
	});

	it("rejects negative, non-finite and non-number input", () => {
		for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1024", null, undefined]) {
			expect(formatByteSize(value)).toBeNull();
		}
	});
});

interface ParsedNode {
	nodeName: string;
	attrs?: { name: string; value: string }[];
	childNodes?: ParsedNode[];
	content?: ParsedNode;
}

function parsedElements(root: ParsedNode): ParsedNode[] {
	const elements: ParsedNode[] = [];
	const visit = (node: ParsedNode) => {
		elements.push(node);
		for (const child of node.childNodes ?? []) visit(child);
		if (node.content) visit(node.content);
	};
	visit(root);
	return elements;
}

function attr(node: ParsedNode, name: string): string | null {
	return node.attrs?.find(attribute => attribute.name === name)?.value ?? null;
}

describe("sandboxedPreviewDocument", () => {
	it("puts exactly one full CSP meta in the parser's actual document head", () => {
		const result = preview(
			'<html><head><title>T</title></head><body><img src="https://example.com/x.png"></body></html>',
		);
		const tree = parseHtml(result) as unknown as ParsedNode;
		const html = parsedElements(tree).find(node => node.nodeName === "html");
		const head = html?.childNodes?.find(node => node.nodeName === "head");
		const csp = parsedElements(tree).filter(
			node => node.nodeName === "meta" && attr(node, "http-equiv")?.toLowerCase() === "content-security-policy",
		);
		expect(csp).toHaveLength(1);
		expect(head?.childNodes).toContain(csp[0]);
		expect(attr(csp[0], "content")).toBe(PREVIEW_CSP);
		expect(cspOf(result)).toContain("object-src 'none'");
		expect(cspOf(result)).toContain("base-uri 'none'");
		expect(cspOf(result)).toContain("form-action 'none'");
	});

	it("removes every authored http-equiv meta while preserving charset and body content", () => {
		const result = preview(
			'<meta charset="utf-8"><meta http-equiv="refresh" content="0;url=https://example.com/">' +
				'<meta HTTP-EQUIV=Content-Security-Policy content="default-src *"><meta http-equiv><p>x</p>',
		);
		const tree = parseHtml(result) as unknown as ParsedNode;
		const pragmas = parsedElements(tree).filter(
			node => node.nodeName === "meta" && attr(node, "http-equiv") !== null,
		);
		expect(pragmas).toHaveLength(1);
		expect(attr(pragmas[0], "http-equiv")).toBe("Content-Security-Policy");
		expect(result).toContain('<meta charset="utf-8">');
		expect(result).toContain("<p>x</p>");
		expect(result).not.toContain("example.com");
	});

	it("leaves no refresh navigation or network permission in hostile parse5 trees", () => {
		const cases = [
			'<!--><meta http-equiv="refresh" content="0;url=https://attacker.example/empty-comment">',
			'<!--a--!><meta http-equiv="refresh" content="0;url=https://attacker.example/bang-comment">',
			'<!x "> <meta http-equiv="refresh" content="0;url=https://attacker.example/bogus-comment">',
			'<meta http-equiv="&#114efresh" content="0;url=https://attacker.example/decimal">',
			'<meta http-equiv="re&#x66resh" content="0;url=https://attacker.example/hex">',
			'<svg><title><meta http-equiv="refresh" content="0;url=https://attacker.example/foreign"></title></svg>',
			'<!x "a><template>b" c><head><meta http-equiv="refresh" content="0;url=https://attacker.example/template">',
			'<!x "a><body>b" c><head><meta http-equiv="refresh" content="0;url=https://attacker.example/body">',
			'<img src="https://attacker.example/pixel.png"><form action="https://attacker.example/submit"><base href="https://attacker.example/">',
		];
		for (const input of cases) {
			const tree = parseHtml(preview(input)) as unknown as ParsedNode;
			const elements = parsedElements(tree);
			const html = elements.find(node => node.nodeName === "html");
			const head = html?.childNodes?.find(node => node.nodeName === "head");
			const metas = elements.filter(node => node.nodeName === "meta" && attr(node, "http-equiv") !== null);
			expect(metas).toHaveLength(1);
			expect(attr(metas[0], "http-equiv")).toBe("Content-Security-Policy");
			expect(attr(metas[0], "content")).toBe(PREVIEW_CSP);
			expect(head?.childNodes).toContain(metas[0]);
			expect(elements.some(node => node.nodeName === "meta" && attr(node, "http-equiv") === "refresh")).toBe(false);
		}
	});

	it("keeps inert commented pragmas as comments, not live elements", () => {
		const input = '<!-- <meta http-equiv="refresh" content="0;url=https://example.com/"> --><p>x</p>';
		const tree = parseHtml(preview(input)) as unknown as ParsedNode;
		expect(
			parsedElements(tree).some(node => node.nodeName === "meta" && attr(node, "http-equiv") === "refresh"),
		).toBe(false);
	});

	it("rejects empty, non-string and oversized documents", () => {
		expect(sandboxedPreviewDocument("")).toBeNull();
		expect(sandboxedPreviewDocument("   \n\t")).toBeNull();
		expect(sandboxedPreviewDocument(null)).toBeNull();
		expect(sandboxedPreviewDocument(42)).toBeNull();
		expect(sandboxedPreviewDocument("x".repeat(MAX_PREVIEW_HTML_CHARS + 1))).toBeNull();
		expect(sandboxedPreviewDocument("x".repeat(MAX_PREVIEW_HTML_CHARS))).not.toBeNull();
	});
});

describe("mediaTaskState", () => {
	it("keeps receipts and wait snapshots pending until the daemon reports an outcome", () => {
		expect(mediaTaskState("queued")).toBe("pending");
		expect(mediaTaskState("running")).toBe("pending");
		expect(mediaTaskState("RUNNING")).toBe("pending");
		expect(mediaTaskState(undefined)).toBe("pending");
		expect(mediaTaskState("done")).toBe("done");
		expect(mediaTaskState("failed")).toBe("failed");
		expect(mediaTaskState("interrupted")).toBe("interrupted");
	});

	it("treats isError results as failures but preserves an explicit interruption", () => {
		expect(mediaTaskState("running", true)).toBe("failed");
		expect(mediaTaskState("done", true)).toBe("failed");
		expect(mediaTaskState("interrupted", true)).toBe("interrupted");
	});
});

describe("isMediaTaskSnapshot", () => {
	it("distinguishes a submission receipt from a wait snapshot", () => {
		expect(isMediaTaskSnapshot({ taskId: "task-1", status: "queued", startedAt: 1 })).toBe(false);
		expect(isMediaTaskSnapshot({ taskId: "task-1", status: "running", progress: [], nextSince: 0 })).toBe(true);
		expect(isMediaTaskSnapshot({ taskId: "task-1", nextSince: 3 })).toBe(true);
		expect(isMediaTaskSnapshot(null)).toBe(false);
		expect(isMediaTaskSnapshot("task-1")).toBe(false);
	});
});

describe("mediaProgressLines", () => {
	it("keeps trimmed, non-empty string lines in order", () => {
		expect(mediaProgressLines([" queued ", "", 3, "rendering\n", null])).toEqual(["queued", "rendering"]);
		expect(mediaProgressLines("queued")).toEqual([]);
		expect(mediaProgressLines(undefined)).toEqual([]);
	});
});

describe("mediaStubLabels", () => {
	it("labels intentional stubs and stub fallbacks as placeholders", () => {
		expect(mediaStubLabels({ intentionalStub: true })).toEqual(["intentional placeholder"]);
		expect(mediaStubLabels({ usedStubFallback: true })).toEqual(["stub fallback"]);
		expect(mediaStubLabels({ intentionalStub: true, usedStubFallback: true })).toEqual([
			"intentional placeholder",
			"stub fallback",
		]);
		expect(mediaStubLabels({ intentionalStub: false, usedStubFallback: false })).toEqual([]);
		expect(mediaStubLabels(null)).toEqual([]);
	});
});

describe("mediaNextStep", () => {
	it("classifies every contract nextStep with a label and guidance", () => {
		for (const step of MEDIA_FAILURE_NEXT_STEPS) {
			const view = mediaNextStep(step);
			expect(view).not.toBeNull();
			if (view === null) continue;
			expect(view.id).toBe(step);
			expect(view.label.length).toBeGreaterThan(0);
			expect(view.guidance.length).toBeGreaterThan(0);
		}
	});

	it("classifies a paid resubmission as a manual confirmation and rejects unknown codes", () => {
		const view = mediaNextStep("confirm-paid-resubmission");
		expect(view?.label).toBe("Confirm paid resubmission");
		expect(view?.guidance).toContain("paid resubmission");
		expect(mediaNextStep("auto-retry")).toBeNull();
		expect(mediaNextStep(null)).toBeNull();
	});
});

describe("stringList", () => {
	it("trims, drops empty values and de-duplicates in first-seen order", () => {
		expect(stringList([" b ", "a", "b", "", "   ", 7, null, "a "])).toEqual(["b", "a"]);
	});

	it("caps the list at 12 items by default", () => {
		const many = Array.from({ length: 20 }, (_, index) => `item-${index}`);
		expect(stringList(many)).toEqual(many.slice(0, 12));
	});

	it("honors an explicit limit and rejects non-arrays", () => {
		expect(stringList(["a", "a", "b", "c"], 2)).toEqual(["a", "b"]);
		expect(stringList(["a", "b"], 0)).toEqual([]);
		expect(stringList(["a", "b"], -3)).toEqual([]);
		expect(stringList("a")).toEqual([]);
	});
});
