import { OpenDesignBrowserError } from "@oh-my-pi/open-design/browser";
import { OUTCOME_UNKNOWN_HINT, PAYMENT_REQUIRED_HINT } from "@oh-my-pi/open-design/contract";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { invalidateOdQueries } from "./invalidate";
import type { OdLocation } from "./model";

/** Props every Open Design sub-view receives. */
export interface OdViewProps {
	/** The page and this tab are visible; only active views fetch. */
	active: boolean;
	/** Selected item within the tab, from the URL. */
	id: string | null;
	/** Move within the Open Design page (pushes a history entry). */
	navigate: (location: OdLocation, replace?: boolean) => void;
}

export interface SandboxFrameProps {
	/** Proxy URL (`/api/open-design/...`); never a daemon URL. */
	src: string;
	title: string;
	height?: number | string;
	className?: string;
}

/**
 * Daemon-rendered HTML only ever shows here: scripts may run, but without
 * `allow-same-origin` the frame gets an opaque origin and cannot read the
 * dashboard, its cookies, or call `/api` as the page. There is deliberately
 * no "open in new tab": top-level, the proxied HTML would run as the
 * dashboard's origin.
 */
export function SandboxFrame({ src, title, height = 480, className }: SandboxFrameProps) {
	return (
		<div className={className ? `od-frame ${className}` : "od-frame"} style={{ height }}>
			<iframe
				src={src}
				title={title}
				sandbox="allow-scripts"
				referrerPolicy="no-referrer"
				loading="lazy"
				className="od-frame-iframe"
			/>
		</div>
	);
}

export interface ActionRunContext {
	/** False after the view that started the action unmounts. */
	isMounted: () => boolean;
}

export interface ActionState {
	pending: boolean;
	error: Error | null;
	/** Last success message, cleared on the next run. */
	notice: string | null;
	run: (
		fn: (context: ActionRunContext) => Promise<string | void>,
		options?: { invalidate?: boolean },
	) => Promise<boolean>;
	reset: () => void;
}

/**
 * Pending/error/notice bookkeeping for one write action. A successful run
 * invalidates cached Open Design reads so lists refetch.
 */
export function useAction(): ActionState {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const mounted = useRef(true);
	const running = useRef(false);
	useEffect(
		() => () => {
			mounted.current = false;
			running.current = false;
		},
		[],
	);
	const run = useCallback(
		async (fn: (context: ActionRunContext) => Promise<string | void>, options?: { invalidate?: boolean }) => {
			if (running.current || !mounted.current) return false;
			running.current = true;
			setPending(true);
			setError(null);
			setNotice(null);
			try {
				const message = await fn({ isMounted: () => mounted.current });
				if (mounted.current && message) setNotice(message);
				if (options?.invalidate !== false) invalidateOdQueries();
				return true;
			} catch (err) {
				if (mounted.current) setError(toError(err));
				return false;
			} finally {
				running.current = false;
				if (mounted.current) setPending(false);
			}
		},
		[],
	);
	const reset = useCallback(() => {
		if (!mounted.current) return;
		setError(null);
		setNotice(null);
	}, []);
	return { pending, error, notice, run, reset };
}

/**
 * A write whose answer was lost may have committed; the hint keeps a human from
 * retrying it as if the daemon had refused. A `PAYMENT_REQUIRED` refusal reads as
 * a billing problem, not a broken request. Exported so a view that rewraps a write
 * failure keeps the hint instead of dropping it.
 */
export function writeErrorText(error: Error): string {
	if (!(error instanceof OpenDesignBrowserError)) return error.message;
	let text = error.message;
	if (error.code === "PAYMENT_REQUIRED" && !text.includes(PAYMENT_REQUIRED_HINT))
		text = `${text} ${PAYMENT_REQUIRED_HINT}`;
	if (error.outcomeUnknown === true && !text.endsWith(OUTCOME_UNKNOWN_HINT)) text = `${text} ${OUTCOME_UNKNOWN_HINT}`;
	return text;
}

/** Inline result line under an action: spinner, error, or success notice. */
export function ActionStatus({ action }: { action: Pick<ActionState, "pending" | "error" | "notice"> }) {
	if (action.pending)
		return (
			<span className="od-action-status micro">
				<LoaderCircle size={12} className="spin" /> Working…
			</span>
		);
	if (action.error)
		return (
			<span className="od-action-status tone-bad" role="alert">
				{writeErrorText(action.error)}
			</span>
		);
	if (action.notice)
		return (
			<span className="od-action-status tone-ok" role="status">
				{action.notice}
			</span>
		);
	return null;
}

/** Labelled form field. */
export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
	return (
		<label className="od-field">
			<span className="od-field-label micro">{label}</span>
			{children}
			{hint !== undefined && <span className="od-field-hint">{hint}</span>}
		</label>
	);
}

/** Dim key/value chips (category, surface, source …); skips empty values. */
export function MetaChips({ items }: { items: readonly (string | null | undefined | false)[] }) {
	const shown = [...new Set(items.filter((item): item is string => typeof item === "string" && item.length > 0))];
	if (shown.length === 0) return null;
	return (
		<span className="od-chips">
			{shown.map(item => (
				<span key={item} className="od-chip">
					{item}
				</span>
			))}
		</span>
	);
}
