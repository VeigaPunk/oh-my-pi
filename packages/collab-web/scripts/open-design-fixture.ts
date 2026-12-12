/** Open Design tool-result gallery captured from the local v0.27.4 reference daemon. */
import type { Plugin } from "@oh-my-pi/open-design/catalog";
import type { OpenDesignToolDetails } from "@oh-my-pi/open-design/contract";
import type { SessionEntry, ToolCallContent } from "@oh-my-pi/pi-wire";

const THUMBNAIL = `data:image/png;base64,${(await Bun.file(new URL("./open-design-thumbnail.png", import.meta.url)).bytes()).toBase64()}`;

const INLINE_ARTIFACT = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
	:root { color-scheme: light; font-family: Inter, system-ui, sans-serif; }
	body { margin: 0; background: #f6f6f1; color: #222; }
	main { max-width: 520px; margin: 36px auto; padding: 28px; background: white; border-radius: 16px; }
	.eyebrow { color: #c62a4a; font-size: 12px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; }
	h1 { margin: 8px 0; font-size: 30px; }
	p { color: #606060; line-height: 1.6; }
	button { padding: 10px 16px; border: 0; border-radius: 8px; background: #c62a4a; color: white; cursor: pointer; }
</style>
</head>
<body>
<main>
	<span class="eyebrow">Open Design</span>
	<h1>Local-first, shared safely.</h1>
	<p>This inline artifact is rendered from the captured tool result. Its sandbox isolates the origin and blocks subresource requests.</p>
	<button id="preview-action" type="button">Test isolated script</button>
	<p id="preview-status" aria-live="polite"></p>
</main>
<script>
document.getElementById("preview-action").addEventListener("click", () => {
	document.getElementById("preview-status").textContent = "Inline script ran without origin access.";
});
</script>
</body>
</html>`;

interface FixtureCall {
	id: string;
	action: string;
	intent: string;
	details: OpenDesignToolDetails;
}

const CALLS: FixtureCall[] = [
	{
		id: "status",
		action: "status",
		intent: "Checking the local Open Design daemon",
		details: {
			kind: "status",
			status: {
				reachable: true,
				daemonUrl: "http://127.0.0.1:7456",
				version: "0.27.4",
				auth: false,
			},
			summary: "Open Design 0.27.4 is reachable on the host.",
		},
	},
	{
		id: "project",
		action: "project",
		intent: "Opening the captured project",
		details: {
			kind: "project",
			project: {
				id: "omp-collab-fixture",
				name: "OMP Collab Fixture",
				skillId: null,
				designSystemId: "airbnb",
				status: { value: "running" },
				createdAt: 1_797_027_766_477,
				updatedAt: 1_797_027_766_477,
				lastUserQueryAt: null,
			},
			files: [
				{ name: "index.html", kind: "html", bytes: 12_842 },
				{ name: "styles.css", kind: "css", bytes: 4_096 },
				{ name: "assets/hero.png", kind: "image", bytes: 184_320 },
				{ name: "DESIGN.md", kind: "markdown", bytes: 7_168 },
			],
			fileCount: 4,
			previewUrl: "/projects/omp-collab-fixture/files/index.html/preview",
			thumbnailDataUrl: THUMBNAIL,
			summary: "Project detail captured from GET /api/projects/:id on the reference daemon.",
		},
	},
	{
		id: "projects",
		action: "projects",
		intent: "Listing host design projects",
		details: {
			kind: "projectList",
			projects: [
				{
					id: "omp-collab-fixture",
					name: "OMP Collab Fixture",
					skillId: null,
					designSystemId: "airbnb",
					createdAt: 1_797_027_766_477,
					updatedAt: 1_797_027_766_477,
					status: { value: "running" },
				},
				{
					id: "airbnb-launch-deck",
					name: "Airbnb launch deck",
					skillId: "deck-swiss-international",
					designSystemId: "airbnb",
					createdAt: 1_797_020_000_000,
					updatedAt: 1_797_021_000_000,
					status: { value: "succeeded" },
				},
				{
					id: "agentic-dashboard",
					name: "Agentic operations dashboard",
					skillId: null,
					designSystemId: "agentic",
					createdAt: 1_797_010_000_000,
					updatedAt: 1_797_011_000_000,
					status: { value: "awaiting_input" },
				},
			],
			summary: "Three projects, including the live reference-daemon capture.",
		},
	},
	{
		id: "run",
		action: "run",
		intent: "Inspecting generation progress",
		details: {
			kind: "run",
			run: {
				id: "run_01KCEXAMPLECOLLAB",
				projectId: "omp-collab-fixture",
				conversationId: "34bc8c6c-fc5b-496c-84c2-14526669e332",
				assistantMessageId: null,
				agentId: null,
				status: "running",
				createdAt: 1_797_027_800_000,
				updatedAt: 1_797_027_830_000,
				artifactCount: 2,
			},
			progress: 0.68,
			events: [
				"run_started · Airbnb design system loaded",
				"artifact_write · index.html",
				"artifact_write · styles.css",
				"preview_refresh · waiting for final layout",
			],
			summary: "Generation is running with two artifacts written.",
		},
	},
	{
		id: "media-receipt",
		action: "generateMedia",
		intent: "Submitting an isolated media generation",
		details: {
			kind: "mediaTask",
			projectId: "omp-collab-fixture",
			task: { taskId: "task_gallery_receipt", status: "queued", startedAt: 1_797_027_840_000 },
			summary: "Media submission accepted; no output file exists yet.",
		},
	},
	{
		id: "media-running",
		action: "waitMediaTask",
		intent: "Waiting for media generation progress",
		details: {
			kind: "mediaTask",
			// The current producer puts the wait task id here; the card must not label it as a project.
			projectId: "task_gallery_running",
			task: {
				taskId: "task_gallery_running",
				status: "running",
				startedAt: 1_797_027_840_000,
				endedAt: null,
				progress: ["Provider accepted the job", "Rendering the first frame"],
				nextSince: 2,
			},
			summary: "Media task is still running.",
		},
	},
	{
		id: "media-failed",
		action: "waitMediaTask",
		intent: "Inspecting a failed media generation",
		details: {
			kind: "mediaTask",
			task: {
				taskId: "task_gallery_failed",
				status: "failed",
				startedAt: 1_797_027_840_000,
				endedAt: 1_797_027_850_000,
				progress: ["Provider rejected the prompt"],
				nextSince: 1,
				file: null,
				error: {
					message: "The provider rejected the prompt for content policy.",
					code: "content_policy",
					status: 400,
					retryable: false,
					nextStep: "revise-request",
				},
			},
			summary: "Media task failed with a classified next step.",
		},
	},
	{
		id: "artifact",
		action: "filePreview",
		intent: "Capturing an offline artifact preview",
		details: {
			kind: "artifact",
			id: "omp-collab-fixture/index.html",
			name: "index.html",
			content: INLINE_ARTIFACT,
			previewUrl: "/projects/omp-collab-fixture/files/index.html/preview",
			thumbnailDataUrl: THUMBNAIL,
			summary: "Inline HTML is available for an isolated, network-free preview.",
		},
	},
	{
		id: "export",
		action: "exportProject",
		intent: "Exporting a standalone project",
		details: {
			kind: "export",
			format: "html",
			fileName: "omp-collab-fixture.html",
			bytes: 184_320,
			summary: "Standalone HTML export completed.",
		},
	},
	{
		id: "design-system",
		action: "designSystem",
		intent: "Reading the Airbnb design tokens",
		details: {
			kind: "designSystem",
			designSystem: {
				id: "airbnb",
				title: "Airbnb",
				category: "E-Commerce & Retail",
				summary:
					"Bundled OpenDesign package for Airbnb, derived from curated DESIGN.md, tokens.css, and components.html fixtures.",
				swatches: ["#ffffff", "#f2f2f2", "#222222", "#ff385c"],
				surface: "web",
				source: "built-in",
				status: "published",
			},
			fonts: ["Airbnb Cereal", "Inter", "system-ui"],
			previewUrl: "/design-systems/airbnb/preview",
			thumbnailDataUrl: THUMBNAIL,
			summary: "Palette and catalog fields captured from GET /api/design-systems/airbnb.",
		},
	},
	{
		id: "design-systems",
		action: "designSystems",
		intent: "Listing installed design systems",
		details: {
			kind: "designSystemList",
			designSystems: [
				{
					id: "agentic",
					title: "Agentic",
					category: "Themed & Unique",
					summary:
						"Bundled OpenDesign package for Agentic, derived from curated DESIGN.md, tokens.css, and components.html fixtures.",
					swatches: ["#ffffff", "#f6f6f1", "#111827", "#ff5701"],
					surface: "web",
					source: "built-in",
					status: "published",
				},
				{
					id: "airbnb",
					title: "Airbnb",
					category: "E-Commerce & Retail",
					summary:
						"Bundled OpenDesign package for Airbnb, derived from curated DESIGN.md, tokens.css, and components.html fixtures.",
					swatches: ["#ffffff", "#f2f2f2", "#ff385c", "#ff385c"],
					surface: "web",
					source: "built-in",
					status: "published",
				},
				{
					id: "airtable",
					title: "Airtable",
					category: "Design & Creative",
					summary:
						"Bundled OpenDesign package for Airtable, derived from curated DESIGN.md, tokens.css, and components.html fixtures.",
					swatches: ["#181d26", "#e0e2e6", "#181d26", "#1b61c9"],
					surface: "web",
					source: "built-in",
					status: "published",
				},
			],
			summary: "Three of the 152 design systems reported by the reference daemon.",
		},
	},
	{
		id: "skills",
		action: "skills",
		intent: "Listing installed Open Design skills",
		details: {
			kind: "skillList",
			skills: [
				{
					id: "motion-design",
					name: "motion-design",
					description:
						"Apply motion craft to an active task: refine a brief, beat map, visual continuity, typography, pacing, and timeline implementation.",
					mode: "utility",
					category: "animation-motion",
					scenario: "finance",
					surface: "web",
					source: "built-in",
					triggers: ["motion design", "motion graphics", "kinetic typography"],
					previewType: "html",
					designSystemRequired: true,
					defaultFor: [],
					upstream: null,
					examplePrompt: "Create a 15-second motion film for a focus timer with expressive typography.",
					aggregatesExamples: false,
				},
				{
					id: "deck-swiss-international",
					name: "deck-swiss-international",
					description:
						"16-column grid, one saturated accent, and 22 locked layouts (Klein Blue, Lemon, Mint, Safety Orange).",
					mode: "deck",
					scenario: "marketing",
					surface: "web",
					source: "built-in",
					triggers: [],
					previewType: "html",
					designSystemRequired: false,
					defaultFor: [],
					upstream: "https://github.com/nexu-io/html-anything",
					examplePrompt: "Turn my content into a Swiss International 16-column-grid deck.",
					aggregatesExamples: false,
				},
				{
					id: "deck-guizang-editorial",
					name: "deck-guizang-editorial",
					description:
						"Editorial magazine meets e-ink: 10 layouts and 5 palettes (Ink, Indigo Porcelain, Forest Ink, Kraft Paper, Dune).",
					mode: "deck",
					scenario: "marketing",
					surface: "web",
					source: "built-in",
					triggers: [],
					previewType: "html",
					designSystemRequired: false,
					defaultFor: [],
					upstream: "https://github.com/nexu-io/html-anything",
					examplePrompt: "Turn my content into an editorial magazine meets e-ink deck.",
					aggregatesExamples: false,
				},
			],
			summary: "Three of the 169 skills reported by the reference daemon.",
		},
	},
	{
		id: "plugins",
		action: "plugins",
		intent: "Listing installed Open Design plugins",
		details: {
			kind: "pluginList",
			plugins: [
				{
					id: "video-template-3d-animated-boy-building-lego",
					title: "3D Animated Boy Building Lego",
					version: "0.1.0",
					trust: "bundled",
					sourceKind: "bundled",
					source: "3d-animated-boy-building-lego",
					capabilitiesGranted: ["prompt:inject"],
					installedAt: 1_797_027_391_933,
					updatedAt: 1_797_027_391_933,
					manifest: {
						name: "video-template-3d-animated-boy-building-lego",
						version: "0.1.0",
						description:
							"A multi-shot video prompt in 3D animation style describing a boy carefully assembling Lego pieces in a room, featuring time-lapse effects.",
					},
				},
				{
					id: "design-system-airbnb",
					title: "Airbnb",
					version: "0.1.0",
					trust: "bundled",
					sourceKind: "bundled",
					source: "airbnb",
					capabilitiesGranted: ["prompt:inject"],
					installedAt: 1_797_027_391_933,
					updatedAt: 1_797_027_391_933,
					manifest: {
						name: "design-system-airbnb",
						version: "0.1.0",
						description: "Travel marketplace. Warm coral accent, photography-driven, rounded UI.",
					},
				},
				{
					id: "design-system-agentic",
					title: "Agentic",
					version: "0.1.0",
					trust: "bundled",
					sourceKind: "bundled",
					source: "agentic",
					capabilitiesGranted: ["prompt:inject"],
					installedAt: 1_797_027_391_933,
					updatedAt: 1_797_027_391_933,
					manifest: {
						name: "design-system-agentic",
						version: "0.1.0",
						description:
							"Conversational AI-first interface with minimal controls, clear outcomes, and delegated task flows.",
					},
				},
			] satisfies Omit<Plugin, "fsPath" | "marketplaceTrust">[] as unknown as Plugin[],
			summary: "Three of the 478 plugins reported by the reference daemon.",
		},
	},
	{
		id: "deploy",
		action: "deploy",
		intent: "Checking the deployment result",
		details: {
			kind: "deploy",
			projectId: "omp-collab-fixture",
			url: "https://omp-collab-fixture.pages.dev",
			status: "ready",
			summary: "Cloudflare Pages deployment is ready.",
		},
	},
	{
		id: "error",
		action: "project",
		intent: "Handling a missing project safely",
		details: {
			kind: "error",
			code: "NOT_FOUND",
			message: "Project ‘missing-project’ was not found on the host daemon.",
			summary: "The daemon returned a structured, read-only error.",
		},
	},
];

/** Append one user turn with every Open Design details kind and representative media task states. */
export function makeOpenDesignFixtureEntries(parentId: string, timestampMs: number, modelId: string): SessionEntry[] {
	const userId = "e15-open-design-request";
	const callEntryId = "e16-open-design-gallery";
	const toolCalls: ToolCallContent[] = CALLS.map(call => ({
		type: "toolCall",
		id: `open-design-${call.id}`,
		name: "open_design",
		arguments: { action: call.action, i: call.intent },
		intent: call.intent,
	}));
	const entries: SessionEntry[] = [
		{
			id: userId,
			parentId,
			timestamp: new Date(timestampMs).toISOString(),
			type: "message",
			message: {
				role: "user",
				content: "Show the Open Design integration gallery, including offline artifact rendering and errors.",
				timestamp: timestampMs,
			},
		},
		{
			id: callEntryId,
			parentId: userId,
			timestamp: new Date(timestampMs + 1_000).toISOString(),
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "text",
						text: "Here is every Open Design result variant. These cards are read-only; inline previews also work in a static HTML export.",
					},
					...toolCalls,
				],
				model: modelId,
				usage: {
					input: 2_048,
					output: 512,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2_560,
					cost: { total: 0 },
				},
				stopReason: "toolUse",
				timestamp: timestampMs + 1_000,
			},
		},
	];
	let previousId = callEntryId;
	for (const [index, call] of CALLS.entries()) {
		const id = `open-design-${call.id}-result`;
		entries.push({
			id,
			parentId: previousId,
			timestamp: new Date(timestampMs + 2_000 + index * 100).toISOString(),
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `open-design-${call.id}`,
				toolName: "open_design",
				content: [{ type: "text", text: call.details.summary ?? "Open Design result" }],
				details: call.details,
				isError:
					call.details.kind === "error" ||
					(call.details.kind === "mediaTask" &&
						(call.details.task.status === "failed" || call.details.task.status === "interrupted")),
				timestamp: timestampMs + 2_000 + index * 100,
			},
		});
		previousId = id;
	}
	return entries;
}
