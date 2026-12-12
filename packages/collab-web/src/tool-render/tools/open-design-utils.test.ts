import { describe, expect, it } from "bun:test";
import { MEDIA_FAILURE_NEXT_STEPS } from "@oh-my-pi/open-design/contract";
import {
	MAX_IMAGE_DATA_URL_BYTES,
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
	it("accepts png/jpeg/webp/gif base64 payloads and preserves the input", () => {
		const png = "data:image/png;base64,iVBORw0KGgo=";
		expect(safeImageDataUrl(png)).toBe(png);
		for (const mime of ["jpeg", "webp", "gif"]) {
			const url = `data:image/${mime};base64,AAAA`;
			expect(safeImageDataUrl(url)).toBe(url);
		}
		expect(safeImageDataUrl("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=")).toBe("DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=");
		expect(safeImageDataUrl("data:image/png;base64,AA==")).toBe("data:image/png;base64,AA==");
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

	it("enforces the 64 KiB decoded-size boundary", () => {
		const atLimit = `data:image/png;base64,${btoa("A".repeat(MAX_IMAGE_DATA_URL_BYTES))}`;
		expect(safeImageDataUrl(atLimit)).toBe(atLimit);
		const overLimit = `data:image/png;base64,${btoa("A".repeat(MAX_IMAGE_DATA_URL_BYTES + 1))}`;
		expect(safeImageDataUrl(overLimit)).toBeNull();
	});
});

describe("formatByteSize", () => {
	it("formats byte counts in 1024-based units", () => {
		expect(formatByteSize(0)).toBe("0 B");
		expect(formatByteSize(512)).toBe("512 B");
		expect(formatByteSize(1023)).toBe("1023 B");
		expect(formatByteSize(1024)).toBe("1 KB");
		expect(formatByteSize(1536)).toBe("1.5 KB");
		expect(formatByteSize(10 * 1024)).toBe("10 KB");
		expect(formatByteSize(1024 * 1024)).toBe("1 MB");
		expect(formatByteSize(Math.round(2.3 * 1024 * 1024))).toBe("2.3 MB");
		expect(formatByteSize(5 * 1024 ** 3)).toBe("5 GB");
		expect(formatByteSize(2 * 1024 ** 4)).toBe("2 TB");
	});

	it("rejects negative, non-finite and non-number input", () => {
		for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1024", null, undefined]) {
			expect(formatByteSize(value)).toBeNull();
		}
	});
});

describe("sandboxedPreviewDocument", () => {
	it("injects the CSP meta immediately after an existing head", () => {
		const input = '<html><head><title>T</title></head><body><img src="https://example.com/x.png"></body></html>';
		const result = preview(input);
		expect(result.startsWith('<html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
		expect(result.endsWith('<title>T</title></head><body><img src="https://example.com/x.png"></body></html>')).toBe(
			true,
		);
	});

	it("writes a CSP that forbids every network source", () => {
		const csp = cspOf(preview("<html><head></head><body></body></html>"));
		for (const directive of [
			"default-src 'none'",
			"img-src data: blob:",
			"media-src data: blob:",
			"font-src data:",
			"style-src 'unsafe-inline'",
			"script-src 'unsafe-inline'",
		]) {
			expect(csp).toContain(directive);
		}
		expect(csp).not.toContain("http:");
		expect(csp).not.toContain("https:");
		expect(csp).not.toContain("*");
	});

	it("matches an uppercase head tag and keeps its attributes", () => {
		const result = preview('<!doctype html><HEAD data-theme="dark"><title>x</title></HEAD><body>y</body>');
		expect(result.startsWith('<!doctype html><HEAD data-theme="dark"><meta ')).toBe(true);
		expect(result.endsWith("<title>x</title></HEAD><body>y</body>")).toBe(true);
	});

	it("inserts a new head after html instead of treating header as head", () => {
		const result = preview("<html><body><header>Nav</header></body></html>");
		expect(result.startsWith("<html><head><meta ")).toBe(true);
		expect(result).toContain("<body><header>Nav</header></body>");
	});

	it("does not confuse > inside an html attribute for the tag end", () => {
		const result = preview('<html data-note="a>b"><body>x</body></html>');
		expect(result.startsWith('<html data-note="a>b"><head><meta ')).toBe(true);
		expect(result.endsWith("<body>x</body></html>")).toBe(true);
	});

	it("ignores head tags inside comments", () => {
		const result = preview("<!-- <head><title>fake</title></head> --><html><body>x</body></html>");
		expect(result.startsWith("<!-- <head><title>fake</title></head> --><html><head><meta ")).toBe(true);
		expect(result).toContain("<body>x</body>");
	});

	it("prefixes fragments without head or html and leaves them intact", () => {
		const input = '<p class="intro">Hello <strong>design</strong></p>';
		const result = preview(input);
		expect(result.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
		expect(result.endsWith(input)).toBe(true);
		expect(cspOf(result)).toContain("default-src 'none'");
	});

	it("rejects empty and non-string documents", () => {
		expect(sandboxedPreviewDocument("")).toBeNull();
		expect(sandboxedPreviewDocument("   \n\t")).toBeNull();
		expect(sandboxedPreviewDocument(null)).toBeNull();
		expect(sandboxedPreviewDocument(42)).toBeNull();
	});

	it("never injects the meta into a script string, where it would be text and not a policy", () => {
		const input = '<script>var h="<head>";</script><img src="https://example.com/b.png">';
		const result = preview(input);
		expect(result).toBe(`<meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">${input}`);
		expect(cspOf(result)).toContain("default-src 'none'");
	});

	it("never injects the meta into a quoted attribute value", () => {
		const input = '<div title="<head>"></div><img src="https://example.com/a.png">';
		const result = preview(input);
		expect(result).toBe(`<meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">${input}`);
	});

	it("skips head-like text in comments, style and textarea", () => {
		const input =
			'<!-- <head> --><style>.a::before{content:"<head>"}</style><textarea><head></textarea>' +
			'<img src="https://example.com/e.png">';
		const result = preview(input);
		expect(result).toBe(`<meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">${input}`);
	});

	it("keeps the real head when a comment containing one precedes it", () => {
		const input =
			"<!-- <head><title>fake</title></head> --><!doctype html><html><head><title>T</title></head><body>x</body></html>";
		const result = preview(input);
		expect(result).toBe(
			"<!-- <head><title>fake</title></head> -->" +
				`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">` +
				"<title>T</title></head><body>x</body></html>",
		);
	});

	it("finds the head after an attribute value that contains a closing bracket", () => {
		const input = '<html data-note="a>b"><head data-x="c>d"><title>T</title></head><body>y</body></html>';
		const result = preview(input);
		expect(result).toBe(
			`<html data-note="a>b"><head data-x="c>d"><meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">` +
				"<title>T</title></head><body>y</body></html>",
		);
	});

	it("puts the meta after the doctype when no head or html element exists", () => {
		const input = '<!doctype html><body><img src="https://example.com/c.png"></body>';
		const result = preview(input);
		expect(result).toBe(
			`<!doctype html><meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">` +
				'<body><img src="https://example.com/c.png"></body>',
		);
	});

	it("wraps the meta in a head after html, never inside a head-like attribute or comment", () => {
		const input = '<!-- <html> --><html data-note="<head>"><body>x</body></html>';
		const result = preview(input);
		expect(result).toBe(
			`<!-- <html> --><html data-note="<head>"><head><meta http-equiv="Content-Security-Policy" content="${cspOf(result)}">` +
				"</head><body>x</body></html>",
		);
	});

	it("drops real refresh pragmas, including entity-spelled and unquoted ones", () => {
		const input =
			'<!doctype html><html><head><meta charset="utf-8">' +
			'<meta http-equiv="refresh" content="0;url=https://example.com/">' +
			"<META HTTP-EQUIV=refresh CONTENT='0;url=https://example.com/2'>" +
			'<meta http-equiv="&#114;efresh" content="0;url=https://example.com/3">' +
			"</head><body>x</body></html>";
		const result = preview(input);
		expect(result).not.toContain("example.com");
		expect(result).not.toMatch(/http-equiv="?(?:&#114;)?refresh/i);
		expect(result).toContain('<meta charset="utf-8">');
		expect(result).toContain("<body>x</body>");
		expect(result.startsWith('<!doctype html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
	});

	it("keeps refresh pragmas that are only text inside comments, scripts and attributes", () => {
		const input =
			'<!-- <meta http-equiv="refresh" content="0;url=https://example.com/1"> -->' +
			'<script>var m=\'<meta http-equiv="refresh" content="0;url=https://example.com/2">\';</script>' +
			'<div title="<meta http-equiv=refresh content=0;url=https://example.com/3>"></div><p>x</p>';
		expect(preview(input)).toBe(
			`<meta http-equiv="Content-Security-Policy" content="${cspOf(preview(input))}">${input}`,
		);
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
		expect(view?.guidance).toContain("charges");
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
