/**
 * The `open-design` look: a status head (`Open Design status  abc123  3 files`,
 * a summary note under it), then one compact row per project, file or run
 * event. A collapsed block shows the first eight rows; an expandable block
 * shows up to twelve. A failure is one standalone error line.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { OpenDesignTerm, OpenDesignTermRow } from "../../tools/open-design";
import { expandHint, isActive, spinnerGlyph } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** Rows a collapsed block shows. */
const COLLAPSED_ROWS = 8;
/** Rows an expanded block shows. */
const EXPANDED_ROWS = 12;
/** Subject characters the head shows. */
const SUBJECT_CHARS = 100;

function rowLine(theme: Theme, row: OpenDesignTermRow, width: number): string {
	const lead = `  ${theme.fg("dim", theme.symbols.symbol("format.bullet") || "•")} `;
	const label = theme.fg(row.tone ?? "muted", row.label);
	const value = row.value ? `  ${theme.fg("dim", row.value)}` : "";
	return truncate(`${lead}${label}${value}`, width, "");
}

function paintOpenDesign(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as OpenDesignTerm | undefined;
	if (!term) return { rows: [] };
	const theme = cx.theme;
	const failed = term.error !== undefined;
	const expanded = props.collapsed === false;
	const glyph = isActive(props)
		? spinnerGlyph(cx)
		: failed
			? theme.fg("error", theme.symbols.symbol("status.error"))
			: theme.fg("accent", theme.symbols.symbol("tool.openDesign") || theme.symbols.symbol("tool.browser") || "◇");
	let head = `${glyph} ${theme.fg("accent", term.title)}`;
	if (term.action) head += ` ${theme.fg("muted", term.action)}`;
	if (term.subject) head += `  ${theme.fg("dim", truncate(replaceTabs(term.subject), SUBJECT_CHARS))}`;
	const facts = (term.facts ?? []).filter(fact => fact.length > 0);
	if (facts.length > 0) head += `  ${theme.fg("dim", facts.join(" · "))}`;
	const rows = wrap(head, cx.width);
	if (failed) {
		rows.push(...wrap(theme.fg("error", `Error: ${term.error ?? ""}`), cx.width));
		return { rows };
	}
	if (term.note) rows.push(...wrap(theme.fg("dim", term.note), cx.width));
	const items = term.rows ?? [];
	if (items.length === 0) {
		if (term.empty) rows.push(...wrap(theme.fg("dim", term.empty), cx.width));
		return { rows };
	}
	const shown = items.slice(0, expanded ? EXPANDED_ROWS : COLLAPSED_ROWS);
	for (const item of shown) rows.push(rowLine(theme, item, cx.width));
	const hidden = items.length - shown.length;
	if (hidden > 0) {
		const more = `  ${theme.fg("dim", `… ${hidden} more`)}`;
		rows.push(truncate(expanded ? more : `${more} ${expandHint(theme)}`, cx.width, ""));
	}
	return { rows };
}

defineToolLook("open-design", { paint: paintOpenDesign, margin: true, animated: true });
