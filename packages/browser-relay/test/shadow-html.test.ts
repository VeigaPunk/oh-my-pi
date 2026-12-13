import { afterAll, beforeAll, expect, it } from "bun:test";
import {
	type DocumentFragment as PiDocumentFragment,
	type Element as PiElement,
	HTMLTemplateElement as PiTemplateElement,
	parseHTML,
} from "@oh-my-pi/pi-utils/dom";
import { elementHtmlWithShadow } from "../extension/overlay/shadow-html";

/**
 * Bun has no DOM globals, and `copyElement` builds its inert document with `new DOMParser()`. Parsing through
 * pi-utils keeps that document in the same behavior-compatible DOM the tests inspect.
 */
class TestDOMParser {
	parseFromString(html: string) {
		return parseHTML(html).document;
	}
}

beforeAll(() => {
	Reflect.set(globalThis, "DOMParser", TestDOMParser);
});

afterAll(() => {
	Reflect.deleteProperty(globalThis, "DOMParser");
});

/**
 * `shadow-html.ts` is typed against lib.dom while `parseHTML` returns a behavior-compatible reimplementation: its
 * nodes carry the same methods but not the lib.dom types. The cast is safe at this boundary because the function
 * under test only calls element APIs both trees share.
 */
const asElement = (element: PiElement): Element => element as unknown as Element;

/**
 * Attach a fake open shadow root to `host`. pi-utils never creates shadow roots itself, so a detached body parsed
 * from markup stands in for the root a browser would attach; `Object.defineProperty` mirrors the read-only accessor.
 */
function attachShadowRoot(host: PiElement, markup: string): PiElement {
	const root = parseHTML(`<body>${markup}</body>`).document.body;
	Object.defineProperty(host, "shadowRoot", { value: root, configurable: true });
	return root;
}

/** A parsed `<template>` keeps its children in `content`, exactly like a browser. */
function templateContent(element: PiElement | null): PiDocumentFragment {
	if (!(element instanceof PiTemplateElement)) throw new Error("expected a <template> element");
	return element.content;
}

it("inlines an open shadow root as the host's first child", () => {
	const { document } = parseHTML('<div id="host"><p>light</p></div>');
	const host = document.querySelector("#host")!;
	const shadow = attachShadowRoot(host, '<input type="password" value="shadow-secret"><span>shadow</span>');

	const copy = parseHTML(elementHtmlWithShadow(asElement(host))).document.documentElement!;
	expect(copy.children.map(child => child.localName)).toEqual(["template", "p"]);
	const template = copy.children[0]!;
	expect(template.getAttribute("shadowrootmode")).toBe("open");
	const content = templateContent(template);
	expect(content.querySelector("input")?.getAttribute("value")).toBe("shadow-secret");
	expect(content.querySelector("span")?.textContent).toBe("shadow");
	// The fake root held both children before serialization.
	expect(shadow.childNodes).toHaveLength(2);
});

it("recurses into a nested open shadow root", () => {
	const { document } = parseHTML('<div id="host"><p>light</p></div>');
	const host = document.querySelector("#host")!;
	const outer = attachShadowRoot(host, '<section id="inner"><span>outer</span></section>');
	const section = outer.querySelector("#inner")!;
	const inner = attachShadowRoot(section, '<input type="password" value="nested-secret"><em>deep</em>');

	const copy = parseHTML(elementHtmlWithShadow(asElement(host))).document.documentElement!;
	const outerContent = templateContent(copy.children[0]!);
	const copiedSection = outerContent.querySelector("section")!;
	expect(copiedSection.children.map(child => child.localName)).toEqual(["template", "span"]);
	const copiedTemplate = copiedSection.children[0]!;
	expect(copiedTemplate.getAttribute("shadowrootmode")).toBe("open");
	const innerContent = templateContent(copiedTemplate);
	expect(innerContent.querySelector("input")?.getAttribute("value")).toBe("nested-secret");
	expect(innerContent.querySelector("em")?.textContent).toBe("deep");
	// The live trees still hold their children after serialization.
	expect(inner.childNodes).toHaveLength(2);
});

it("serializes an element without a shadow root like outerHTML", () => {
	const { document } = parseHTML(
		'<p id="note" class="lead" data-keep="1">Hello &amp; <span>world</span><!--keep--></p>',
	);
	const paragraph = document.documentElement!;
	const html = elementHtmlWithShadow(asElement(paragraph));
	expect(html).not.toContain("<template");
	// Attribute order is not meaningful; compare the copied tree field by field.
	const copy = parseHTML(html).document.documentElement!;
	expect(copy.localName).toBe("p");
	expect(copy.getAttribute("id")).toBe("note");
	expect(copy.getAttribute("class")).toBe("lead");
	expect(copy.getAttribute("data-keep")).toBe("1");
	expect(html).toContain("Hello &amp; ");
	expect(copy.innerHTML).toContain("<span>world</span>");
	expect(copy.innerHTML).toContain("<!--keep-->");
});

it("keeps a template element's own content", () => {
	const { document } = parseHTML("<template><span>content</span><!--note--></template>");
	const template = document.documentElement!;
	expect(elementHtmlWithShadow(asElement(template))).toBe("<template><span>content</span><!--note--></template>");
});

it("leaves the live element and its shadow root untouched", () => {
	const { document } = parseHTML('<div id="host"><p>light</p></div>');
	const host = document.querySelector("#host")!;
	const shadow = attachShadowRoot(host, '<input type="password" value="shadow-secret">');
	const before = host.outerHTML;

	expect(elementHtmlWithShadow(asElement(host))).toContain('<template shadowrootmode="open">');

	expect(host.outerHTML).toBe(before);
	expect(host.querySelector("template")).toBeNull();
	expect(shadow.childNodes.map(child => child.nodeName)).toEqual(["INPUT"]);
});
