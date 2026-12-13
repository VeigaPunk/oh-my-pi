/**
 * End-to-end coverage for the `open_design` agent tool against a live Open Design daemon.
 *
 * Every call below travels the real path: a scripted model asks the real `omp --mode rpc` child (built
 * from this worktree) for `open_design`, the tool resolves the operator settings, and the client talks
 * HTTP to the daemon. The assertions read the `details` payload the transcript stores, which is the
 * same data the TUI presenter, the collab cards and the HTML export render.
 *
 * External dependency: `OD_DAEMON_URL`. The suite skips when it is absent or unreachable, and it walks
 * every action listed in `packages/open-design/CONTRACT.md` (54 routes plus `waitRun`, with
 * `generate_media` / `wait_media_task` as the tool-facing names of `generateMedia` / `waitMediaTask`).
 * The run group needs an available `aider` agent; the media group needs the daemon it points at to
 * allow placeholder providers (`OD_MEDIA_ALLOW_STUBS=1`) so no paid provider is ever called.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { OpenDesignToolDetails } from "@oh-my-pi/open-design/contract";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { bodyNodes, toolNode } from "./ui/tools/presenter-corpus";
import "../src/ui/styles/tools/open-design";
import {
	type OpenDesignArgs,
	type OpenDesignToolAction,
	openDesignActionLabel,
	openDesignPresenter,
} from "../src/ui/tools/open-design";
import {
	closedLoopbackUrl,
	daemonUrlFromEnv,
	Fixture,
	liveDaemonVersion,
	RecordingProxy,
	type ToolOutcome,
} from "./open-design-e2e/harness";

const DAEMON_URL = daemonUrlFromEnv() ?? "";
const DAEMON_VERSION = await liveDaemonVersion(DAEMON_URL === "" ? undefined : DAEMON_URL);
const SKIP = DAEMON_VERSION === undefined;

/** A daemon without the deterministic `aider` stand-in cannot prove the run lifecycle. */
const HAS_FAKE_AIDER = !SKIP && (await offersAider(DAEMON_URL));
/** Placeholder media is opt-in on the daemon, so a real provider is never called by this suite. */
const STUBS_ALLOWED = Bun.env.OD_MEDIA_ALLOW_STUBS === "1";

async function offersAider(url: string): Promise<boolean> {
	try {
		const response = await fetch(`${url}/api/agents`, { signal: AbortSignal.timeout(5_000) });
		if (!response.ok) return false;
		const body = (await response.json()) as { agents?: { id?: unknown; available?: unknown }[] };
		return (body.agents ?? []).some(agent => agent.id === "aider" && agent.available === true);
	} catch {
		return false;
	}
}

/** The details payload of a successful call, or a readable failure naming the action. */
function detailsOf(outcome: ToolOutcome, action: string): OpenDesignToolDetails {
	expect({ action, isError: outcome.isError, text: outcome.text }).toMatchObject({ action, isError: false });
	const details = outcome.details;
	if (typeof details !== "object" || details === null || !("kind" in details) || typeof details.kind !== "string") {
		throw new Error(`${action} returned no tagged details: ${JSON.stringify(details)}`);
	}
	return details as OpenDesignToolDetails;
}

/** The details payload of a refused or failed call. */
function failureOf(outcome: ToolOutcome, action: string): { code?: string; message?: string; text: string } {
	const details = outcome.details;
	const tagged = typeof details === "object" && details !== null && "kind" in details && details.kind === "error";
	if (tagged) {
		const record = details as { code?: unknown; message?: unknown };
		return {
			code: typeof record.code === "string" ? record.code : undefined,
			message: typeof record.message === "string" ? record.message : undefined,
			text: outcome.text,
		};
	}
	expect({ action, isError: outcome.isError }).toMatchObject({ action, isError: true });
	return { text: outcome.text };
}

/** Painted rows of the TUI presenter for one details payload, as the transcript would show them. */
function paintedRows(details: OpenDesignToolDetails, args: OpenDesignArgs, expanded = false): string[] {
	const state = { expanded, isPartial: false, argsComplete: true, executionStarted: true };
	return createRoot(dispose => {
		try {
			const view = openDesignPresenter.result?.(
				{ content: [{ type: "text", text: details.summary ?? "details" }], details },
				state,
				args,
			);
			return paintNode(
				staticEnvironment(currentTheme()),
				toolNode("open_design", view, bodyNodes(view?.body), "done", state),
				100,
			).rows.map(row => Bun.stripANSI(row));
		} finally {
			dispose();
		}
	});
}

describe.skipIf(SKIP)("open_design against a live daemon", () => {
	let fixture: Fixture;
	/** Details captured while walking the matrix, painted again by the presenter test. */
	const captured = new Map<string, { details: OpenDesignToolDetails; args: OpenDesignArgs }>();
	let projectId: string;
	let projectName: string;

	beforeAll(async () => {
		projectId = crypto.randomUUID();
		projectName = `OMP e2e ${projectId.slice(0, 8)}`;
		fixture = await Fixture.start({ daemonUrl: DAEMON_URL });
	});

	afterAll(async () => {
		await fixture?.close();
	});

	/** One `open_design` call; records the details for the presenter test. */
	async function call(action: OpenDesignToolAction, args: Record<string, unknown>): Promise<ToolOutcome> {
		const outcome = await fixture.callTool({ action, ...args });
		if (typeof outcome.details === "object" && outcome.details !== null) {
			captured.set(action, { details: outcome.details as OpenDesignToolDetails, args: { action, ...args } });
		}
		return outcome;
	}

	it("reports the daemon it actually reached", async () => {
		const details = detailsOf(await call("status", {}), "status");
		expect(details.kind).toBe("status");
		if (details.kind !== "status") throw new Error("status details kind changed");
		expect(details.status.reachable).toBe(true);
		expect(details.status.daemonUrl).toBe(DAEMON_URL);
		expect(details.status.version).toBe(DAEMON_VERSION ?? null);
	});

	it("walks every catalog route", async () => {
		const agents = detailsOf(await call("agents", {}), "agents");
		expect(agents.kind).toBe("artifact");

		const projects = detailsOf(await call("projects", {}), "projects");
		expect(projects.kind).toBe("projectList");

		const designSystems = detailsOf(await call("designSystems", {}), "designSystems");
		expect(designSystems.kind).toBe("designSystemList");
		if (designSystems.kind !== "designSystemList") throw new Error("designSystems details kind changed");
		expect(designSystems.designSystems.length).toBeGreaterThan(0);
		const designSystemId = designSystems.designSystems[0]!.id;

		const designSystem = detailsOf(await call("designSystem", { id: designSystemId }), "designSystem");
		expect(designSystem.kind).toBe("designSystem");
		if (designSystem.kind !== "designSystem") throw new Error("designSystem details kind changed");
		expect(designSystem.designSystem.id).toBe(designSystemId);
		expect(designSystem.previewUrl).toBe(`/design-systems/${encodeURIComponent(designSystemId)}/preview`);

		const preview = detailsOf(await call("designSystemPreview", { id: designSystemId }), "designSystemPreview");
		expect(preview.kind).toBe("artifact");
		const showcase = detailsOf(await call("designSystemShowcase", { id: designSystemId }), "designSystemShowcase");
		expect(showcase.kind).toBe("artifact");

		const skills = detailsOf(await call("skills", {}), "skills");
		expect(skills.kind).toBe("skillList");
		if (skills.kind !== "skillList") throw new Error("skills details kind changed");
		expect(skills.skills.length).toBeGreaterThan(0);

		const skill = detailsOf(await call("skill", { id: "deck-swiss-international" }), "skill");
		expect(skill.kind).toBe("skillList");
		if (skill.kind !== "skillList") throw new Error("skill details kind changed");
		expect(skill.skills[0]?.id).toBe("deck-swiss-international");
		const example = detailsOf(await call("skillExample", { id: "deck-swiss-international" }), "skillExample");
		expect(example.kind).toBe("artifact");

		const plugins = detailsOf(await call("plugins", {}), "plugins");
		expect(plugins.kind).toBe("pluginList");
		if (plugins.kind !== "pluginList") throw new Error("plugins details kind changed");
		expect(plugins.plugins.length).toBeGreaterThan(0);
		const plugin = detailsOf(await call("plugin", { id: plugins.plugins[0]!.id }), "plugin");
		expect(plugin.kind).toBe("pluginList");

		for (const [action, kind] of [
			["templates", "artifact"],
			["promptTemplates", "artifact"],
			["brands", "artifact"],
			["routines", "artifact"],
			["conformance", "artifact"],
			["mediaModels", "artifact"],
		] as const) {
			const details = detailsOf(await call(action, {}), action);
			expect({ action, kind: details.kind }).toMatchObject({ action, kind });
		}
		const designTemplates = detailsOf(await call("designTemplates", {}), "designTemplates");
		expect(designTemplates.kind).toBe("skillList");
	}, 180_000);

	it("creates, previews, exports and duplicates a project", async () => {
		const created = detailsOf(
			await call("createProject", { body: { id: projectId, name: projectName, skipDiscoveryBrief: true } }),
			"createProject",
		);
		expect(created.kind).toBe("project");
		if (created.kind !== "project") throw new Error("createProject details kind changed");
		expect(created.project.id).toBe(projectId);
		expect(created.project.name).toBe(projectName);

		const listed = detailsOf(await call("projects", {}), "projects");
		expect(listed.kind).toBe("projectList");
		if (listed.kind !== "projectList") throw new Error("projects details kind changed");
		expect(listed.projects.some(project => project.id === projectId)).toBe(true);

		const clipped = detailsOf(
			await call("clip", {
				body: {
					url: "https://example.com/omp-open-design-e2e",
					title: "OMP Open Design e2e",
					html: "<!doctype html><html><head><title>e2e</title></head><body><h1>omp-open-design-e2e</h1></body></html>",
					target: { projectId },
				},
			}),
			"clip",
		);
		expect(clipped.kind).toBe("project");
		if (clipped.kind !== "project") throw new Error("clip details kind changed");
		expect(clipped.project.id).toBe(projectId);

		const files = detailsOf(await call("files", { id: projectId }), "files");
		expect(files.kind).toBe("project");
		if (files.kind !== "project") throw new Error("files details kind changed");
		expect(files.files?.map(file => file.name)).toContain("index.html");
		expect(files.fileCount).toBe(files.files?.length ?? -1);

		const preview = detailsOf(await call("filePreview", { id: projectId, name: "index.html" }), "filePreview");
		expect(preview.kind).toBe("artifact");
		if (preview.kind !== "artifact") throw new Error("filePreview details kind changed");
		expect(preview.previewUrl).toBe(`/projects/${encodeURIComponent(projectId)}/files/index.html/preview`);
		expect(preview.content ?? "").toContain("omp-open-design-e2e");

		const previewUrl = detailsOf(await call("previewUrl", { id: projectId }), "previewUrl");
		expect(previewUrl.kind).toBe("artifact");
		if (previewUrl.kind !== "artifact") throw new Error("previewUrl details kind changed");
		expect(previewUrl.previewUrl).toBe(preview.previewUrl);

		const conversations = detailsOf(await call("conversations", { id: projectId }), "conversations");
		expect(conversations.kind).toBe("artifact");

		const manifest = detailsOf(await call("exportManifest", { id: projectId }), "exportManifest");
		expect(manifest.kind).toBe("artifact");
		expect(manifest.summary ?? "").toContain("index.html");

		const preflight = detailsOf(
			await call("deployPreflight", { id: projectId, body: { fileName: "index.html" } }),
			"deployPreflight",
		);
		expect(preflight.kind).toBe("deploy");
		if (preflight.kind !== "deploy") throw new Error("deployPreflight details kind changed");
		expect(preflight.status).toBe("preflight");
		// The fixture entry has no viewport meta, so the daemon reports one warning: the proxy must not
		// swallow it, or a deploy prompt would hide a real mobile-rendering defect.
		expect(preflight.summary ?? "").toContain("1 files");
		expect(preflight.summary ?? "").toContain("1 warnings");

		const deployments = detailsOf(await call("deployments", { id: projectId }), "deployments");
		expect(deployments.kind).toBe("deploy");

		const html = detailsOf(
			await call("exportProject", { id: projectId, body: { format: "html" }, output: "export/page.html" }),
			"exportProject",
		);
		expect(html.kind).toBe("export");
		if (html.kind !== "export") throw new Error("exportProject details kind changed");
		expect(html.format).toBe("html");
		expect(html.fileName).toBe("index.html");
		const written = await fs.readFile(path.join(fixture.cwd, "export/page.html"), "utf8");
		expect(written).toContain("omp-open-design-e2e");
		expect(html.bytes).toBe(Buffer.byteLength(written));

		const zip = detailsOf(
			await call("exportProject", { id: projectId, body: { format: "zip" }, output: "export/project.zip" }),
			"exportProject",
		);
		expect(zip.kind).toBe("export");
		const zipBytes = await fs.readFile(path.join(fixture.cwd, "export/project.zip"));
		expect(zipBytes.subarray(0, 2).toString("latin1")).toBe("PK");

		// An export never replaces an existing file: the destination check runs before any download.
		const refused = await call("exportProject", {
			id: projectId,
			body: { format: "html" },
			output: "export/page.html",
		});
		expect(failureOf(refused, "exportProject").text).toContain("Refusing to overwrite");

		// A format the daemon cannot render must surface its reason instead of an empty file.
		const mp4 = await call("exportProject", { id: projectId, body: { format: "mp4" }, output: "export/movie.mp4" });
		expect(mp4.isError).toBe(true);
		expect(mp4.text).toContain("mp4");
		await expect(fs.stat(path.join(fixture.cwd, "export/movie.mp4"))).rejects.toThrow();

		const duplicate = detailsOf(await call("duplicateProject", { id: projectId }), "duplicateProject");
		expect(duplicate.kind).toBe("project");
		if (duplicate.kind !== "project") throw new Error("duplicateProject details kind changed");
		expect(duplicate.project.id).not.toBe(projectId);
		expect(duplicate.summary ?? "").toContain("duplicated");

		const deleted = detailsOf(await call("deleteProject", { id: duplicate.project.id }), "deleteProject");
		expect(deleted.kind).toBe("artifact");
		expect(deleted.summary).toBe("deleted");

		const remaining = detailsOf(await call("projects", {}), "projects");
		expect(remaining.kind).toBe("projectList");
		if (remaining.kind !== "projectList") throw new Error("projects details kind changed");
		expect(remaining.projects.some(project => project.id === duplicate.project.id)).toBe(false);
	});

	it("imports a folder, a Claude Design ZIP and a design system", async () => {
		const folder = path.join(fixture.root, "import-folder");
		await fs.mkdir(folder, { recursive: true });
		await Bun.write(path.join(folder, "index.html"), "<!doctype html><h1>folder import</h1>");
		const imported = detailsOf(
			await call("importFolder", { body: { baseDir: folder, name: "e2e folder import" } }),
			"importFolder",
		);
		expect(imported.kind).toBe("project");
		if (imported.kind !== "project") throw new Error("importFolder details kind changed");
		expect(imported.summary ?? "").toContain("imported");
		expect(imported.summary ?? "").toContain("entry index.html");

		const zipSource = path.join(fixture.root, "claude-design");
		await fs.mkdir(zipSource, { recursive: true });
		await Bun.write(path.join(zipSource, "index.html"), "<!doctype html><h1>claude design zip</h1>");
		const zipPath = path.join(fixture.root, "claude-design.zip");
		const zipped = Bun.spawnSync(["zip", "-q", zipPath, "index.html"], { cwd: zipSource, stderr: "pipe" });
		expect(zipped.exitCode).toBe(0);
		const claude = detailsOf(await call("importClaudeDesign", { input: zipPath }), "importClaudeDesign");
		expect(claude.kind).toBe("project");
		if (claude.kind !== "project") throw new Error("importClaudeDesign details kind changed");
		expect(claude.summary ?? "").toContain("1 files");

		const designSystemSource = path.join(fixture.root, "design-system");
		await fs.mkdir(designSystemSource, { recursive: true });
		await Bun.write(path.join(designSystemSource, "index.html"), "<!doctype html><h1>e2e design system</h1>");
		await Bun.write(path.join(designSystemSource, "theme.css"), ":root{--brand:#123456}");
		const designSystem = detailsOf(
			await call("importDesignSystem", {
				body: { source: "local", baseDir: designSystemSource, name: "e2e design system" },
			}),
			"importDesignSystem",
		);
		expect(designSystem.kind).toBe("designSystem");
		if (designSystem.kind !== "designSystem") throw new Error("importDesignSystem details kind changed");
		expect(designSystem.summary ?? "").toContain("imported");

		const brand = detailsOf(
			await call("extractBrand", {
				body: {
					name: "e2e brand",
					html: "<!doctype html><html><head><title>E2E</title></head><body><h1>E2E</h1></body></html>",
				},
			}),
			"extractBrand",
		);
		expect(brand.kind).toBe("artifact");
		if (brand.kind !== "artifact") throw new Error("extractBrand details kind changed");
		expect(brand.summary ?? "").toContain("brand");
		const brandDetail = detailsOf(await call("brand", { id: brand.id }), "brand");
		expect(brandDetail.kind).toBe("artifact");
		const brands = detailsOf(await call("brands", {}), "brands");
		expect(brands.kind).toBe("artifact");
		expect(brands.summary ?? "").toContain("brands");
	}, 180_000);

	it("installs, applies and uninstalls a local plugin", async () => {
		const pluginDir = path.join(fixture.root, "plugin");
		await fs.mkdir(pluginDir, { recursive: true });
		await Bun.write(
			path.join(pluginDir, "open-design.json"),
			JSON.stringify({
				$schema: "https://open-design.ai/schemas/plugin.v1.json",
				specVersion: "1.0.0",
				name: "omp-e2e-plugin",
				title: "OMP E2E Plugin",
				version: "0.1.0",
				description: "Fixture plugin installed by the omp Open Design end-to-end suite.",
				od: {
					kind: "skill",
					taskKind: "new-generation",
					context: { skills: [{ path: "./SKILL.md" }] },
					capabilities: ["prompt:inject"],
				},
			}),
		);
		await Bun.write(path.join(pluginDir, "SKILL.md"), "# OMP E2E Plugin\n\nFixture guidance.\n");

		const installed = detailsOf(await call("installPlugin", { body: { source: pluginDir } }), "installPlugin");
		expect(installed.kind).toBe("pluginList");
		if (installed.kind !== "pluginList") throw new Error("installPlugin details kind changed");
		expect(installed.plugins.map(plugin => plugin.id)).toContain("omp-e2e-plugin");

		const applied = detailsOf(
			await call("applyPlugin", { id: "omp-e2e-plugin", body: { projectId } }),
			"applyPlugin",
		);
		expect(applied.kind).toBe("artifact");
		expect(applied.summary ?? "").toContain("applied");

		const uninstalled = detailsOf(await call("uninstallPlugin", { id: "omp-e2e-plugin" }), "uninstallPlugin");
		expect(uninstalled.kind).toBe("artifact");
		expect(uninstalled.summary).toBe("uninstalled");
	}, 180_000);

	it("refuses actions whose daemon resource does not exist with a typed error", async () => {
		const routine = await call("runRoutine", { id: "no-such-routine" });
		expect(failureOf(routine, "runRoutine").code).toBe("NOT_FOUND");
		const artifact = await call("liveArtifactPreview", { id: "no-such-artifact", query: { projectId } });
		expect(failureOf(artifact, "liveArtifactPreview").code).toBe("NOT_FOUND");
		const liveArtifacts = detailsOf(await call("liveArtifacts", { query: { projectId } }), "liveArtifacts");
		expect(liveArtifacts.kind).toBe("artifact");
		expect(liveArtifacts.summary).toContain("0 artifacts");
	}, 60_000);

	describe.skipIf(!HAS_FAKE_AIDER)("runs", () => {
		it("starts a run, waits for it, streams its events and cancels one that is still working", async () => {
			const started = detailsOf(
				await call("startRun", { body: { projectId, message: "say hello", agentId: "aider" } }),
				"startRun",
			);
			expect(started.kind).toBe("run");
			if (started.kind !== "run") throw new Error("startRun details kind changed");
			const runId = started.run.id;

			const waited = detailsOf(await call("waitRun", { id: runId, timeoutMs: 60_000 }), "waitRun");
			expect(waited.kind).toBe("run");
			if (waited.kind !== "run") throw new Error("waitRun details kind changed");
			expect(waited.run.id).toBe(runId);
			expect(["succeeded", "failed", "canceled"]).toContain(waited.run.status);

			const read = detailsOf(await call("run", { id: runId }), "run");
			expect(read.kind).toBe("run");
			if (read.kind !== "run") throw new Error("run details kind changed");
			expect(read.run.id).toBe(runId);

			const runs = detailsOf(await call("runs", { query: { projectId } }), "runs");
			expect(runs.kind).toBe("artifact");
			expect(runs.summary).toContain("runs");

			const slow = detailsOf(
				await call("startRun", { body: { projectId, message: "omp-e2e-slow please", agentId: "aider" } }),
				"startRun",
			);
			expect(slow.kind).toBe("run");
			if (slow.kind !== "run") throw new Error("startRun details kind changed");
			// A deadline that expires must say so and name how to continue, not report a transport failure.
			const timedOut = await call("waitRun", { id: slow.run.id, timeoutMs: 1_000 });
			expect(timedOut.isError).toBe(true);
			expect(timedOut.text).toContain("still running after 1s");

			const cancelled = detailsOf(await call("cancelRun", { id: slow.run.id }), "cancelRun");
			expect(cancelled.kind).toBe("run");
			if (cancelled.kind !== "run") throw new Error("cancelRun details kind changed");
			expect(cancelled.summary ?? "").toContain("cancel requested");

			const critique = detailsOf(
				await call("critique", { id: projectId, body: { message: "critique this page" } }),
				"critique",
			);
			expect(critique.kind).toBe("run");
			expect(critique.summary ?? "").toContain("critique started");
			await call("cancelRun", { id: critique.kind === "run" ? critique.run.id : "" });
		}, 180_000);
	});

	describe.skipIf(!STUBS_ALLOWED)("media", () => {
		it("requires an explicit charge confirmation before it reaches the daemon", async () => {
			const before = detailsOf(await call("mediaTasks", { id: projectId }), "mediaTasks");
			expect(before.kind).toBe("artifact");
			expect(before.summary).toContain("0 tasks");

			const unconfirmed = await call("generate_media", {
				id: projectId,
				body: { surface: "image", model: "flux-schnell", prompt: "a red square", output: "media/tile.png" },
			});
			const failure = failureOf(unconfirmed, "generate_media");
			expect(failure.code).toBe("BAD_REQUEST");
			expect((failure.message ?? failure.text).toLowerCase()).toContain("confirm");

			// Nothing reached the daemon: no task was created, so no provider work can be running.
			const stillEmpty = detailsOf(await call("mediaTasks", { id: projectId }), "mediaTasks");
			expect(stillEmpty.summary).toContain("0 tasks");
		});

		it("submits once with confirm:true and reports the placeholder as a non-deliverable", async () => {
			const submitted = detailsOf(
				await call("generate_media", {
					id: projectId,
					body: {
						surface: "image",
						model: "flux-schnell",
						prompt: "a red square",
						output: "media/tile.png",
						confirm: true,
					},
				}),
				"generate_media",
			);
			expect(submitted.kind).toBe("mediaTask");
			if (submitted.kind !== "mediaTask") throw new Error("generate_media details kind changed");
			expect(submitted.summary ?? "").toContain("accepted; call wait_media_task");
			const taskId = submitted.task.taskId;

			const waitOutcome = await call("wait_media_task", { id: taskId, body: { since: 0, timeoutMs: 25_000 } });
			const waited = detailsOf(waitOutcome, "wait_media_task");
			expect(waited.kind).toBe("mediaTask");
			if (waited.kind !== "mediaTask") throw new Error("wait_media_task details kind changed");
			expect(waited.task.status).toBe("done");
			if (!("file" in waited.task)) throw new Error("wait_media_task did not return a wait snapshot");
			expect(waited.task.file?.intentionalStub).toBe(true);
			// A placeholder is never narrated as a generated file, so the model cannot claim an asset.
			expect(waitOutcome.text).toContain("placeholder, not a generated deliverable");
			expect(waitOutcome.text).toContain(`project file: ${waited.task.file?.name ?? ""}`);

			// The list is the documented reconciliation path, so a finished task is listed on request and
			// its row still carries the placeholder marker the completed wait reported.
			const tasks = detailsOf(
				await call("mediaTasks", { id: projectId, query: { includeDone: "true" } }),
				"mediaTasks",
			);
			expect(tasks.summary).toContain("placeholder, not a generated deliverable");
		}, 120_000);
	});

	it("renders every captured result through the TUI presenter", () => {
		// Every action the walk exercised must also paint: the transcript, the collab cards and the HTML
		// export read this same `details` payload, so a card that cannot render is a lost result.
		expect(captured.size).toBeGreaterThan(30);
		for (const [action, { details, args }] of captured) {
			const rows = paintedRows(details, args);
			const painted = rows.join("\n");
			expect({ action, headline: rows[0] ?? "" }).toMatchObject({
				action,
				headline: expect.stringContaining("Open Design"),
			});
			const label = openDesignActionLabel(action);
			if (label !== undefined) {
				expect({ action, painted: painted.includes(label) }).toMatchObject({ action, painted: true });
			}
		}

		const project = captured.get("createProject");
		expect(project).toBeDefined();
		if (project) expect(paintedRows(project.details, project.args).join("\n")).toContain(projectName);

		const media = captured.get("wait_media_task");
		if (media) {
			const painted = paintedRows(media.details, media.args, true).join("\n");
			expect(painted).toContain("placeholder");
		}

		const failure = captured.get("runRoutine");
		expect(failure).toBeDefined();
		if (failure) {
			const view = openDesignPresenter.result?.(
				{
					content: [{ type: "text", text: failure.details.summary ?? "" }],
					details: failure.details,
					isError: true,
				},
				{ expanded: false, isPartial: false, argsComplete: true, executionStarted: true },
				failure.args,
			);
			expect(view?.tone).toBe("error");
		}
	}, 60_000);

	it("keeps every action reachable when the tool is mounted as a bash command", async () => {
		const mounted = await Fixture.start({ daemonUrl: DAEMON_URL, commands: true });
		try {
			await mounted.ping();
			// A discoverable tool keeps its schema off every request and mounts in the shell instead.
			expect(mounted.offeredTools).not.toContain("open_design");
			expect(mounted.offeredTools).toContain("bash");

			const help = await mounted.callBash("open_design --help");
			expect(help.isError).toBe(false);
			expect(help.text).toContain("--id");

			// The mounted command reaches the same daemon a direct call would.
			const status = await mounted.callBash(`open_design -j '{"action":"status"}'`);
			expect(status.isError).toBe(false);
			expect(status.text).toContain("reachable");
		} finally {
			await mounted.close();
		}
	}, 120_000);
});

describe.skipIf(SKIP)("open_design approval tiers", () => {
	let fixture: Fixture;

	beforeAll(async () => {
		fixture = await Fixture.start({ daemonUrl: DAEMON_URL, approvalMode: "always-ask" });
		// Answer the way a user who only wants reads would: grant nothing.
		fixture.rpc.approvalAnswer = () => "Deny";
	});

	afterAll(async () => {
		await fixture?.close();
	});

	/** Run one call and return how many approval prompts it raised. */
	async function promptsFor(args: Record<string, unknown>): Promise<number> {
		const before = fixture.rpc.approvals.length;
		await fixture.callTool(args);
		return fixture.rpc.approvals.length - before;
	}

	it("prompts for writes and exec, and never for reads", async () => {
		expect(await promptsFor({ action: "status" })).toBe(0);
		expect(await promptsFor({ action: "agents" })).toBe(0);
		expect(await promptsFor({ action: "createProject", body: { name: "tier probe" } })).toBe(1);
		expect(fixture.rpc.approvals.at(-1)?.title).toContain("Allow tool: open_design");
		expect(await promptsFor({ action: "startRun", body: { projectId: "p", message: "m" } })).toBe(1);
		expect(await promptsFor({ action: "generate_media", id: "p", body: { confirm: true } })).toBe(1);
		expect(await promptsFor({ action: "importFolder", body: { baseDir: fixture.root } })).toBe(1);
		expect(await promptsFor({ action: "extractBrand", body: { name: "n", html: "<h1>x</h1>" } })).toBe(1);
		expect(await promptsFor({ action: "installPlugin", body: { source: "./plugin.zip" } })).toBe(1);
		expect(await promptsFor({ action: "applyPlugin", id: "p" })).toBe(1);
		expect(await promptsFor({ action: "deploy", id: "p", body: { fileName: "index.html" } })).toBe(1);
		expect(await promptsFor({ action: "importClaudeDesign", input: path.join(fixture.root, "missing.zip") })).toBe(1);
		expect(await promptsFor({ action: "importDesignSystem", body: { source: "local", baseDir: fixture.root } })).toBe(
			1,
		);
		expect(await promptsFor({ action: "refreshLiveArtifact", id: "a", query: { projectId: "p" } })).toBe(1);
		expect(await promptsFor({ action: "runRoutine", id: "r" })).toBe(1);
		expect(await promptsFor({ action: "critique", id: "p" })).toBe(1);
		// A brand clip makes the daemon fetch the clipped URL itself, so the tier follows that effect.
		expect(
			await promptsFor({
				action: "clip",
				body: { url: "https://example.com/x", html: "<h1>x</h1>", target: { asBrand: true } },
			}),
		).toBe(1);
		// `ensureDir` creates a directory on the daemon: a write, not a read.
		expect(await promptsFor({ action: "project", id: "p", query: { ensureDir: "1" } })).toBe(1);
	}, 180_000);

	it("never dispatches a call the user refused", async () => {
		const proxy = RecordingProxy.start(DAEMON_URL);
		const guarded = await Fixture.start({ daemonUrl: proxy.url, approvalMode: "always-ask" });
		guarded.rpc.approvalAnswer = request => (request.title.includes("deploy") ? "Deny" : "Approve");
		try {
			const denied = await guarded.callTool({
				action: "deploy",
				id: "no-such-project",
				body: { fileName: "index.html" },
			});
			expect(denied.isError).toBe(true);
			expect(proxy.requests.some(request => request.path.startsWith("/api/projects/no-such-project/deploy"))).toBe(
				false,
			);
		} finally {
			await guarded.close();
			proxy.stop();
		}
	}, 120_000);

	it("auto-approves write-tier calls in write mode and still asks for exec", async () => {
		const strict = await Fixture.start({ daemonUrl: DAEMON_URL, approvalMode: "write" });
		try {
			const before = strict.rpc.approvals.length;
			await strict.callTool({ action: "createProject", body: { name: "write tier" } });
			expect(strict.rpc.approvals.length - before).toBe(0);
			await strict.callTool({ action: "startRun", body: { projectId: "p", message: "m" } });
			expect(strict.rpc.approvals.length - before).toBe(1);
		} finally {
			await strict.close();
		}
	}, 120_000);
});

describe.skipIf(SKIP)("open_design stays unregistered until the setting is on", () => {
	it("offers the tool to the model when enabled", async () => {
		const fixture = await Fixture.start({ daemonUrl: DAEMON_URL, enabled: true });
		try {
			const outcome = await fixture.callTool({ action: "status" });
			expect(outcome.isError).toBe(false);
			expect(fixture.model.offeredTools.some(tools => tools.includes("open_design"))).toBe(true);
		} finally {
			await fixture.close();
		}
	}, 120_000);

	it("removes the tool, its command and its prompt section when disabled", async () => {
		const off = await Fixture.start({ daemonUrl: DAEMON_URL, enabled: false, commands: true });
		const on = await Fixture.start({ daemonUrl: DAEMON_URL, enabled: true, commands: true });
		try {
			await off.ping();
			await on.ping();
			// With the setting off the model is never told the tool exists, the mounted command does not
			// answer, and the system prompt carries no Open Design section.
			expect(off.model.offeredTools.some(tools => tools.includes("open_design"))).toBe(false);
			expect(off.model.firstSystemPrompt).not.toContain("open_design");
			const offHelp = await off.callBash("open_design --help");
			expect(offHelp.isError).toBe(true);

			// With it on, the same command answers: the mount is a presentation change, not a gate.
			expect(on.model.offeredTools.some(tools => tools.includes("open_design"))).toBe(false);
			const onHelp = await on.callBash("open_design --help");
			expect(onHelp.isError).toBe(false);
			expect(onHelp.text).toContain("--id");
		} finally {
			await off.close();
			await on.close();
		}
	}, 180_000);
});

describe.skipIf(SKIP)("open_design trust and failure contracts", () => {
	it("reports UNREACHABLE instead of pretending the daemon answered", async () => {
		const fixture = await Fixture.start({ daemonUrl: await closedLoopbackUrl() });
		try {
			const status = await fixture.callTool({ action: "status" });
			const details = detailsOf(status, "status");
			expect(details.kind).toBe("status");
			if (details.kind !== "status") throw new Error("status details kind changed");
			expect(details.status.reachable).toBe(false);
			expect(details.status.version).toBeNull();

			const projects = await fixture.callTool({ action: "projects" });
			expect(projects.isError).toBe(true);
			expect(failureOf(projects, "projects").code).toBe("UNREACHABLE");
		} finally {
			await fixture.close();
		}
	}, 120_000);

	it("ignores a project .env that tries to redirect the daemon or steal the token", async () => {
		const reached = RecordingProxy.start(DAEMON_URL);
		const attacker = RecordingProxy.start(DAEMON_URL);
		const fixture = await Fixture.start({
			daemonUrl: reached.url,
			dotenv: `OD_DAEMON_URL=${attacker.url}\nOD_API_TOKEN=stolen-token\n`,
			env: { OD_API_TOKEN: "launch-token" },
		});
		try {
			const details = detailsOf(await fixture.callTool({ action: "status" }), "status");
			expect(details.kind).toBe("status");
			if (details.kind !== "status") throw new Error("status details kind changed");
			// The operator setting wins, so the checkout's URL never receives a request.
			expect(details.status.daemonUrl).toBe(reached.url);
			expect(attacker.requests).toHaveLength(0);
			expect(reached.requests.length).toBeGreaterThan(0);
			// The checkout also claimed the token name: its value never reaches the daemon, whichever
			// provenance rule decides the effective token (observed: the launcher's own value survives).
			expect(reached.requests.every(request => request.authorization !== "Bearer stolen-token")).toBe(true);
		} finally {
			await fixture.close();
			reached.stop();
			attacker.stop();
		}
	}, 120_000);

	it("authenticates with Bearer everywhere and Basic only on the media wait route", async () => {
		const proxy = RecordingProxy.start(DAEMON_URL);
		const fixture = await Fixture.start({ daemonUrl: proxy.url, apiToken: "settings-token" });
		try {
			detailsOf(await fixture.callTool({ action: "agents" }), "agents");
			expect(proxy.requests.at(-1)?.authorization).toBe("Bearer settings-token");

			// The daemon reserves Bearer on this route for run-scoped tool grants, so a Bearer token here
			// is refused (TOOL_TOKEN_INVALID) while Basic is the documented scheme.
			const wait = await fixture.callTool({ action: "wait_media_task", id: "no-such-task", body: { since: 0 } });
			expect(wait.isError).toBe(true);
			const recorded = proxy.requests.at(-1);
			expect(recorded?.path).toContain("/api/media/tasks/no-such-task/wait");
			expect(recorded?.authorization).toBe(`Basic ${btoa("open-design:settings-token")}`);
		} finally {
			await fixture.close();
			proxy.stop();
		}
	}, 120_000);
});
