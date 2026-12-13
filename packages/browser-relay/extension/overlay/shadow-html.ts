/**
 * Serialize a live element as HTML the way a naive `outerHTML` cannot: with the content of open shadow roots kept as
 * declarative shadow DOM (`<template shadowrootmode="open">`), which is what the user sees but which `outerHTML`
 * leaves out. Closed roots are invisible to page script and stay omitted.
 *
 * The worker's page serializer (`worker/capture.ts`) cannot import this module — its function is serialized into the
 * page and may only use what the page itself has — so the tree walk exists there too. Change both together.
 */

/**
 * Create `source` in `doc`: its attributes, its open shadow root (first, as the parser requires) and its children.
 * The default document is an empty inert one: nothing built in it is connected, upgraded or executed.
 */
export function copyElement(
	source: Element,
	doc: Document = new DOMParser().parseFromString(
		"<!doctype html><html><head></head><body></body></html>",
		"text/html",
	),
): Element {
	const copy = doc.createElementNS(source.namespaceURI, source.localName);
	for (const attribute of Array.from(source.attributes)) copy.setAttribute(attribute.name, attribute.value);
	const shadow = source.shadowRoot;
	if (shadow !== null && shadow !== undefined) {
		// Declarative shadow DOM spells a shadow tree in markup; the template must be the host's first child.
		const template = doc.createElement("template");
		template.setAttribute("shadowrootmode", "open");
		copy.appendChild(template);
		copyChildren(shadow, template.content ?? template, doc);
	}
	copyChildren(contentOf(source), contentOf(copy), doc);
	return copy;
}

/** A `<template>`'s children live in `content`; every other element keeps them in `childNodes`. */
function contentOf(element: Element): ParentNode {
	if (element.localName !== "template") return element;
	// The local name is the only runtime evidence the DOM gives; a template element always has a content fragment.
	const template = element as HTMLTemplateElement;
	return template.content ?? template;
}

/** Append `source`'s children to `target`, recreating each element. */
function copyChildren(source: ParentNode, target: ParentNode, doc: Document): void {
	for (const child of Array.from(source.childNodes)) {
		// 1 = element, 3 = text, 8 = comment; a document holds no other node in a serialized page.
		if (child.nodeType === 3) target.appendChild(doc.createTextNode((child as CharacterData).data));
		else if (child.nodeType === 8) target.appendChild(doc.createComment((child as CharacterData).data));
		else if (child.nodeType === 1) target.appendChild(copyElement(child as Element, doc));
	}
}

/** The element's markup with its open shadow roots inlined as declarative shadow DOM. */
export function elementHtmlWithShadow(element: Element): string {
	return copyElement(element).outerHTML;
}
