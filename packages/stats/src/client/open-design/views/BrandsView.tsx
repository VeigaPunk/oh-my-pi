import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ArrowLeft, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { extractOdBrand, getOdBrand, getOdBrands } from "../api";
import { formatRelativeTime, formatTimestamp } from "../../data/formatters";
import { useQuery } from "../../data/query";
import { useMemo } from "react";
import { useOdGeneration } from "../invalidate";
import { safeCssColor, toMillis } from "../model";
import { ActionStatus, Field, type OdViewProps, useAction } from "../shared";
import { Badge, Card, EmptyState, JsonBlock, KeyValues, QueryView, TableSkeleton, type Tone } from "../../ui";
import "./brands.css";

/** Extraction runs on the daemon after the request returns; ask again this often while one is running. */
const BRAND_POLL_MS = 5_000;

export function BrandsView(props: OdViewProps) {
	const id = props.id;
	return id ? (
		<BrandDetail active={props.active} id={id} navigate={props.navigate} />
	) : (
		<BrandsList active={props.active} navigate={props.navigate} />
	);
}

function brandStatusTone(status: string | null | undefined): Tone {
	switch (status) {
		case "ready":
			return "ok";
		case "extracting":
			return "accent";
		case "needs_input":
			return "warn";
		case "failed":
			return "bad";
		default:
			return "neutral";
	}
}

/**
 * Swatches from a brand's `colors` payload. Walks at most twelve string values,
 * preferring authored color fields (`hex`, `oklch`, …) over role/name labels
 * that would otherwise pass `safeCssColor` as named colors.
 */
function brandSwatches(colors: unknown): string[] {
	const swatches: string[] = [];
	let inspected = 0;
	const add = (value: unknown): boolean => {
		if (typeof value !== "string" || inspected >= 12) return false;
		inspected++;
		const color = safeCssColor(value);
		if (color === null || swatches.includes(color)) return false;
		swatches.push(color);
		return swatches.length >= 12;
	};
	const walk = (value: unknown, depth: number): boolean => {
		if (swatches.length >= 12 || inspected >= 12 || depth > 5) return true;
		if (typeof value === "string") return add(value);
		if (Array.isArray(value)) return value.some(item => walk(item, depth + 1));
		if (isRecord(value)) {
			for (const key of ["hex", "oklch", "color", "value"]) {
				const candidate = value[key];
				if (typeof candidate === "string" && candidate.trim() && add(candidate)) return true;
			}
			return Object.values(value).some(item => walk(item, depth + 1));
		}
		return false;
	};
	walk(colors, 0);
	return swatches;
}

interface BrandField {
	key: string;
	label: string;
	value: string;
}

interface BrandView {
	id: string;
	name: string;
	url: string | null;
	status: string | null;
	updatedAt: number | null;
	colors: unknown;
}

interface BrandIdentity {
	name: string | null;
	url: string | null;
	status: string | null;
	colors: unknown;
}

function stringField(value: unknown, key: string): string | null {
	if (!isRecord(value)) return null;
	const field = value[key];
	return typeof field === "string" && field.length > 0 ? field : null;
}

function numberField(value: unknown, key: string): number | null {
	if (!isRecord(value)) return null;
	const field = value[key];
	return typeof field === "number" ? field : null;
}

/**
 * The dashboard's flat brand DTO, or the daemon's nested `{ meta, brand }`
 * summary. List tiles only need the identity fields.
 */
function brandView(value: unknown): BrandView | null {
	if (!isRecord(value)) return null;
	const meta = isRecord(value.meta) ? value.meta : null;
	const brand = isRecord(value.brand) ? value.brand : null;
	const id = stringField(value, "id") ?? stringField(meta, "id");
	if (id === null) return null;
	return {
		id,
		name: stringField(value, "name") ?? stringField(brand, "name") ?? id,
		url: stringField(value, "url") ?? stringField(meta, "sourceUrl") ?? stringField(brand, "sourceUrl"),
		status: stringField(value, "status") ?? stringField(meta, "status"),
		updatedAt: numberField(value, "updatedAt") ?? numberField(meta, "updatedAt"),
		colors: value.colors ?? brand?.colors,
	};
}

/** Name, URL, status and palette of one brand detail response. */
function brandIdentity(value: unknown): BrandIdentity {
	if (!isRecord(value)) return { name: null, url: null, status: null, colors: null };
	const meta = isRecord(value.meta) ? value.meta : null;
	const brand = isRecord(value.brand) ? value.brand : null;
	return {
		name: stringField(value, "name") ?? stringField(brand, "name"),
		url:
			stringField(value, "url") ??
			stringField(value, "sourceUrl") ??
			stringField(meta, "sourceUrl") ??
			stringField(brand, "sourceUrl"),
		status: stringField(value, "status") ?? stringField(meta, "status"),
		colors: value.colors ?? brand?.colors,
	};
}

function primitiveField(label: string, value: unknown, timestamp: boolean): BrandField | null {
	if (value === null) return { key: label, label, value: "—" };
	if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
	const millis = timestamp && typeof value === "number" ? toMillis(value) : null;
	return { key: label, label, value: millis === null ? String(value) : formatTimestamp(millis) };
}

function collectFields(source: Record<string, unknown>, prefix: string): BrandField[] {
	const fields: BrandField[] = [];
	for (const [key, value] of Object.entries(source)) {
		const label = prefix.length > 0 ? `${prefix}.${key}` : key;
		const field = primitiveField(label, value, key === "createdAt" || key === "updatedAt");
		if (field !== null) fields.push(field);
	}
	return fields;
}

/** Top-level primitive fields; a nested `{ meta, brand }` response expands one level. */
function brandFields(value: unknown): BrandField[] {
	if (!isRecord(value)) return [];
	const fields = collectFields(value, "");
	if (isRecord(value.meta)) fields.push(...collectFields(value.meta, "meta"));
	if (isRecord(value.brand)) fields.push(...collectFields(value.brand, "brand"));
	return fields;
}

function Swatches({ colors }: { colors: readonly string[] }) {
	return (
		<span className="od-swatches" aria-hidden="true">
			{colors.map(color => (
				<span key={color} className="od-swatch" style={{ background: color }} title={color} />
			))}
		</span>
	);
}

function BrandsList({ active, navigate }: { active: boolean; navigate: OdViewProps["navigate"] }) {
	const generation = useOdGeneration();
	const [extracting, setExtracting] = useState(false);
	const brands = useQuery(["od", "brands", generation], ({ signal }) => getOdBrands(signal), {
		enabled: active,
		// The list never refreshed itself, so a finished extraction stayed
		// "extracting" on screen until a reload.
		pollMs: extracting ? BRAND_POLL_MS : undefined,
	});
	const tiles = useMemo(() => (brands.data ?? []).flatMap(item => brandView(item) ?? []), [brands.data]);
	const anyExtracting = tiles.some(item => item.status === "extracting");
	useEffect(() => setExtracting(anyExtracting), [anyExtracting]);
	const action = useAction();
	const [url, setUrl] = useState("");
	const [name, setName] = useState("");
	const [formError, setFormError] = useState<string | null>(null);
	const [result, setResult] = useState<unknown>(null);

	const prefillName = () => {
		if (name.trim()) return;
		const trimmed = url.trim();
		if (!trimmed) return;
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") setName(parsed.hostname);
		} catch {
			// Still typing; validation runs on submit.
		}
	};

	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmedUrl = url.trim();
		const trimmedName = name.trim();
		setResult(null);
		let parsed: URL;
		try {
			parsed = new URL(trimmedUrl);
		} catch {
			setFormError("Enter a valid URL, like https://example.com.");
			return;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			setFormError("Only http:// and https:// URLs can be extracted.");
			return;
		}
		if (!trimmedName) {
			setFormError("Give the brand a name.");
			return;
		}
		setFormError(null);
		void action.run(async ({ isMounted }) => {
			const response = await extractOdBrand({ url: parsed.href, name: trimmedName });
			if (isMounted()) {
				setResult(response);
				navigate({ tab: "brands", id: response.id });
			}
			return "Extraction started";
		});
	};

	return (
		<div className="stack">
			<Card
				index={0}
				title="Extract a brand"
				description="Harvest palette, typography and voice from a live website."
			>
				<form className="od-form" onSubmit={onSubmit}>
					<div className="od-form-row">
						<Field label="Website URL" hint="The page the daemon reads. http(s) only.">
							<input
								className="input"
								value={url}
								onChange={event => setUrl(event.target.value)}
								onBlur={prefillName}
								placeholder="https://example.com"
								inputMode="url"
								autoComplete="url"
								required
							/>
						</Field>
						<Field label="Brand name" hint="Shown in the brands list.">
							<input
								className="input"
								value={name}
								onChange={event => setName(event.target.value)}
								placeholder="Example"
								required
							/>
						</Field>
					</div>
					{formError !== null && (
						<div className="tone-bad micro" role="alert">
							{formError}
						</div>
					)}
					<div className="od-actions">
						<button type="submit" className="btn" data-variant="primary" data-size="sm" disabled={action.pending}>
							<Sparkles size={13} /> Extract brand
						</button>
						<ActionStatus action={action} />
					</div>
					{result !== null && <JsonBlock data={result} title="Extraction response" />}
				</form>
			</Card>

			<Card
				index={1}
				title="Brands"
				description="Extracted brand kits, ready to apply to a design system."
				actions={brands.data ? <span className="micro dim">{tiles.length}</span> : undefined}
			>
				<QueryView
					query={brands}
					skeleton={<TableSkeleton rows={4} />}
					isEmpty={() => tiles.length === 0}
					empty={<EmptyState title="No brands yet." hint="Extract one from a website above." />}
				>
					{() => (
						<div className="od-tile-grid">
							{tiles.map(brand => {
								const swatches = brandSwatches(brand.colors);
								const updated = brand.updatedAt === null ? null : toMillis(brand.updatedAt);
								return (
									<button
										key={brand.id}
										type="button"
										className="od-tile"
										onClick={() => navigate({ tab: "brands", id: brand.id })}
									>
										<span className="od-tile-title">{brand.name}</span>
										{brand.url !== null && <span className="od-tile-body mono truncate">{brand.url}</span>}
										<span className="od-brand-meta">
											<Badge tone={brandStatusTone(brand.status)}>{brand.status ?? "unknown"}</Badge>
											{updated !== null && <span className="micro dim">{formatRelativeTime(updated)}</span>}
										</span>
										{swatches.length > 0 && <Swatches colors={swatches} />}
									</button>
								);
							})}
						</div>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

function BrandDetail({ active, id, navigate }: { active: boolean; id: string; navigate: OdViewProps["navigate"] }) {
	const generation = useOdGeneration();
	const [extracting, setExtracting] = useState(false);
	const brand = useQuery(["od", "brand", generation, id], ({ signal }) => getOdBrand(id, signal), {
		enabled: active,
		// The detail page shows the status too: refresh it while it extracts.
		pollMs: extracting ? BRAND_POLL_MS : undefined,
	});
	const data = brand.data;
	const identity = data ? brandIdentity(data) : null;
	useEffect(() => setExtracting(identity?.status === "extracting"), [identity?.status]);
	const swatches = identity ? brandSwatches(identity.colors) : [];
	return (
		<div className="stack">
			<button
				type="button"
				className="btn od-back"
				data-variant="ghost"
				data-size="sm"
				onClick={() => navigate({ tab: "brands", id: null })}
			>
				<ArrowLeft size={13} /> Back
			</button>
			<Card
				index={0}
				title={identity?.name ?? id}
				description={identity?.url ?? undefined}
				actions={
					identity?.status ? <Badge tone={brandStatusTone(identity.status)}>{identity.status}</Badge> : undefined
				}
			>
				<QueryView query={brand} skeleton={<TableSkeleton rows={5} />}>
					{value => {
						// The answer is `{ meta, brand, guide }`: identity and status live in
						// `meta`, and the prose guide sits beside the kit rather than in it.
						const guide =
							isRecord(value) && typeof value.guide === "string" && value.guide.trim().length > 0
								? value.guide
								: null;
						return (
							<div className="stack">
								{swatches.length > 0 && <Swatches colors={swatches} />}
								<KeyValues
									items={brandFields(value)
										.filter(field => field.key !== "guide")
										.map(field => ({
											key: field.key,
											label: field.label,
											value: <span className="mono">{field.value}</span>,
										}))}
								/>
								{guide !== null && (
									<div className="stack" style={{ gap: 4 }}>
										<span className="section-label">Brand guide</span>
										<pre className="code-block">{guide}</pre>
									</div>
								)}
								<JsonBlock data={value} title="Brand JSON" />
							</div>
						);
					}}
				</QueryView>
			</Card>
		</div>
	);
}
