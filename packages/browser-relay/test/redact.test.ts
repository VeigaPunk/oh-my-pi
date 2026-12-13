import { afterAll, beforeAll, expect, it } from "bun:test";
import { type Document as PiDocument, type Element as PiElement, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { isSecretInput, redactedOuterHtml, redactSecretInputs } from "../extension/redact";

/**
 * Bun has no DOM globals, and the production default document comes from `new DOMParser()`. Parsing through
 * pi-utils keeps every copied tree in the same behavior-compatible DOM the tests inspect.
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
 * `redact.ts` is typed against lib.dom while `parseHTML` returns a behavior-compatible reimplementation: its nodes
 * carry the same methods but not the lib.dom types. The casts are safe at this boundary because the functions under
 * test only call element APIs both trees share.
 */
const asElement = (element: PiElement): Element => element as unknown as Element;
const asParentNode = (root: PiDocument | PiElement): ParentNode => root as unknown as ParentNode;

it.each<[string, boolean, string]>([
	["type=password", true, '<input type="password" value="v">'],
	["type casing and whitespace", true, '<input type=" PASSWORD " value="v">'],
	["type=hidden", true, '<input type="hidden" value="v">'],
	["type=hidden casing and whitespace", true, '<input type=" Hidden " value="v">'],
	["autocomplete=current-password", true, '<input autocomplete="current-password" value="v">'],
	["multi-token autocomplete", true, '<input autocomplete="section-a new-password" value="v">'],
	["autocomplete=one-time-code", true, '<input autocomplete="one-time-code" value="v">'],
	["autocomplete=cc-number", true, '<input autocomplete="cc-number" value="v">'],
	["autocomplete=cc-csc", true, '<input autocomplete="cc-csc" value="v">'],
	["autocomplete=cc-exp", true, '<input autocomplete="cc-exp" value="v">'],
	["type=text", false, '<input type="text" value="v">'],
	["autocomplete=off", false, '<input autocomplete="off" value="v">'],
	["type=email", false, '<input type="email" value="v">'],
	["textarea", false, "<textarea>v</textarea>"],
	["div", false, "<div>v</div>"],
])("treats %s as secret: %s", (_label, expected, html) => {
	expect(isSecretInput(parseHTML(html).document.documentElement!)).toBe(expected);
});

it("clears only the value attribute of a secret field and leaves another input alone", () => {
	const { document } = parseHTML(
		'<input type="password" name="pw" value="hunter2"><input type="text" name="query" value="normal">',
	);
	const [password, text] = document.querySelectorAll("input");
	redactSecretInputs(asParentNode(document));
	expect(password.getAttribute("value")).toBeNull();
	expect(password.getAttribute("name")).toBe("pw");
	expect(password.getAttribute("type")).toBe("password");
	expect(text.getAttribute("value")).toBe("normal");
	expect(text.getAttribute("name")).toBe("query");
});

it("reaches a declarative shadow root through the template's content", () => {
	const { document } = parseHTML(
		'<div><template shadowrootmode="open"><input type="password" value="shadow-secret"></template></div>',
	);
	const template = document.querySelector("template");
	redactSecretInputs(asParentNode(document));
	// The field lives in `template.content`, which `querySelectorAll` does not enter.
	expect(template?.innerHTML).toBe('<input type="password">');
});

it("clears the value of the picked element itself", () => {
	const { document } = parseHTML('<input type="password" name="card" value="4111111111111111">');
	const picked = document.documentElement!;
	const html = redactedOuterHtml(asElement(picked));
	expect(html).not.toContain("4111111111111111");
	const copy = parseHTML(html).document.documentElement!;
	expect(copy.getAttribute("value")).toBeNull();
	expect(copy.getAttribute("type")).toBe("password");
	expect(copy.getAttribute("name")).toBe("card");
});

it("redacts secret descendants and keeps a text field's value", () => {
	const { document } = parseHTML(
		'<form><input type="password" name="pw" value="hunter2">' +
			'<input type="hidden" name="csrf" value="csrf-secret">' +
			'<input type="text" name="query" value="normal"></form>',
	);
	const html = redactedOuterHtml(asElement(document.querySelector("form")!));
	expect(html).not.toContain("hunter2");
	expect(html).not.toContain("csrf-secret");
	const copy = parseHTML(html).document.querySelector("form")!;
	const [password, hidden, text] = copy.querySelectorAll("input");
	expect(password.getAttribute("value")).toBeNull();
	expect(hidden.getAttribute("value")).toBeNull();
	expect(text.getAttribute("value")).toBe("normal");
	expect(text.getAttribute("type")).toBe("text");
});

it("keeps a picked text field's value", () => {
	const { document } = parseHTML('<input type="text" name="query" value="normal">');
	const html = redactedOuterHtml(asElement(document.documentElement!));
	expect(parseHTML(html).document.documentElement!.getAttribute("value")).toBe("normal");
});

it("serializes an open shadow root with its secret value cleared", () => {
	const { document } = parseHTML('<div id="host"><p>light</p></div>');
	const host = document.querySelector("#host")!;
	const shadow = parseHTML('<body><input type="password" value="shadow-secret"></body>').document.body;
	Object.defineProperty(host, "shadowRoot", { value: shadow, configurable: true });

	const html = redactedOuterHtml(asElement(host));
	expect(html).toContain('<template shadowrootmode="open"><input type="password">');
	expect(html).not.toContain("shadow-secret");
	// The live shadow root still holds the page's value.
	expect(shadow.querySelector("input")?.getAttribute("value")).toBe("shadow-secret");
});

it("leaves the picked element's value attribute in the page", () => {
	const { document } = parseHTML('<input type="password" name="pw" value="hunter2">');
	const picked = document.documentElement!;
	expect(redactedOuterHtml(asElement(picked))).not.toContain("hunter2");
	expect(picked.getAttribute("value")).toBe("hunter2");
});
