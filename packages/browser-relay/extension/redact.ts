/**
 * Secrets that must not leave the page in a clip. `outerHTML` serializes attributes only, so what leaks is what the
 * page itself wrote back — a server-rendered CSRF token, a prefilled password, a credential autofill value — never
 * what the user typed (properties do not serialize). Teach's recorder has kept the same fields out of its steps since
 * it was written (`teach/recorder.ts` `privateInput`); a clip must match it.
 */
import { copyElement } from "./overlay/shadow-html";

/** `autocomplete` tokens that name a credential rather than a field. */
export const SECRET_AUTOCOMPLETE_TOKENS: readonly string[] = [
	"current-password",
	"new-password",
	"one-time-code",
	"cc-number",
	"cc-csc",
	"cc-exp",
];

/** The slice of an input `isSecretInput` reads, so the policy runs on a live element and on an inert copy alike. */
export interface SecretInputLike {
	readonly localName: string;
	getAttribute(name: string): string | null;
}

/** Whether `element` is a field whose `value` attribute may hold a secret. */
export function isSecretInput(
	element: SecretInputLike,
	tokens: readonly string[] = SECRET_AUTOCOMPLETE_TOKENS,
): boolean {
	if (element.localName !== "input") return false;
	const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
	if (type === "password" || type === "hidden") return true;
	const autocomplete = (element.getAttribute("autocomplete") ?? "").trim().toLowerCase();
	return autocomplete !== "" && autocomplete.split(/\s+/).some(token => tokens.includes(token));
}

/**
 * Whether `root` is an element: a document, a fragment and an element are all `ParentNode`, and only an element can
 * be the picked field itself.
 */
function isElement(root: ParentNode): root is Element {
	return "getAttribute" in root;
}

/**
 * Clear the `value` attribute of every secret field under `root`, open shadow roots included. Only the attribute is
 * removed: `name` and `type` stay, so the clip still shows the page's structure. Callers pass an inert copy — a live
 * page is never touched. What is deliberately NOT cleared: `textarea` text and the page's visible text (content, not
 * an attribute secret) and screenshots (README already says a screenshot can show private content).
 */
export function redactSecretInputs(root: ParentNode, tokens: readonly string[] = SECRET_AUTOCOMPLETE_TOKENS): void {
	// A picked element can be the secret field itself, and `querySelectorAll` never returns its own root.
	if (isElement(root) && isSecretInput(root, tokens)) root.removeAttribute("value");
	for (const input of Array.from(root.querySelectorAll("input"))) {
		if (isSecretInput(input, tokens)) input.removeAttribute("value");
	}
	// A declarative shadow root holds its fields in the template's `content`, which `querySelectorAll` does not enter.
	for (const template of Array.from(root.querySelectorAll<HTMLTemplateElement>("template"))) {
		if (template.content !== null && template.content !== undefined) redactSecretInputs(template.content, tokens);
	}
}

/** A picked element's markup: its open shadow roots inlined, its secret values cleared, the live page untouched. */
export function redactedOuterHtml(element: Element, tokens: readonly string[] = SECRET_AUTOCOMPLETE_TOKENS): string {
	const copy = copyElement(element);
	redactSecretInputs(copy, tokens);
	return copy.outerHTML;
}
