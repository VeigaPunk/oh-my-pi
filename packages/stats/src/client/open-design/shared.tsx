import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { invalidateOdQueries } from "./invalidate";
import type { OdLocation } from "./model";

/** Props every Open Design sub-view receives. */
export interface OdViewProps {
	/** The page and this tab are visible; only active views fetch. */
	active: boolean;
	/** Selected item within the tab, from the URL. */
	id: string | null;
	/** Move within the Open Design page (pushes a history entry). */
	navigate: (location: OdLocation) => void;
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

export interface ActionState {
	pending: boolean;
	error: Error | null;
	/** Last success message, cleared on the next run. */
	notice: string | null;
	run: (fn: () => Promise<string | void>) => Promise<boolean>;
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
	const run = useCallback(async (fn: () => Promise<string | void>) => {
		setPending(true);
		setError(null);
		setNotice(null);
		try {
			const message = await fn();
			if (message) setNotice(message);
			invalidateOdQueries();
			return true;
		} catch (err) {
			setError(toError(err));
			return false;
		} finally {
			setPending(false);
		}
	}, []);
	const reset = useCallback(() => {
		setError(null);
		setNotice(null);
	}, []);
	return { pending, error, notice, run, reset };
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
				{action.error.message}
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
	const shown = items.filter((item): item is string => typeof item === "string" && item.length > 0);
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
