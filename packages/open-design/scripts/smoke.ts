/**
 * Live smoke probe for the Open Design proxy against a running local daemon.
 *
 * Usage: `bun packages/open-design/scripts/smoke.ts`
 *
 * The script itself reads `OD_DAEMON_URL`/`OD_API_TOKEN` (the client library
 * never does); this script never prints a token. It creates one project
 * with a UUID it owns, clips a sample page into it, exercises files, preview,
 * HTML and ZIP exports, then mounts the router behind a loopback server and
 * repeats a read-only pass through the browser client. Only the project this
 * script created is deleted, in `finally`.
 */

import { createOpenDesignBrowserClient } from "../src/browser";
import { OpenDesignClient } from "../src/client";
import { createOpenDesignRouter } from "../src/router";

const SAMPLE_MARKER = "omp-open-design-smoke-marker";
const SAMPLE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>OMP smoke</title></head>
<body><h1>${SAMPLE_MARKER}</h1><p>Live Open Design proxy smoke fixture.</p></body>
</html>
`;

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
	const client = new OpenDesignClient({
		daemonUrl: process.env.OD_DAEMON_URL,
		token: process.env.OD_API_TOKEN,
	});
	const projectId = crypto.randomUUID();
	let projectCreated = false;
	let proxy: Bun.Server<undefined> | undefined;

	try {
		const status = await client.status();
		check(status.reachable, `Open Design daemon at ${status.daemonUrl} is unreachable`);
		console.log(`status: reachable=${status.reachable} version=${status.version ?? "unknown"} auth=${status.auth}`);

		const agents = await client.request("agents");
		check(agents.agents.length > 0, "agents catalog is empty");
		const designSystems = await client.request("designSystems");
		check(designSystems.designSystems.length > 0, "design systems catalog is empty");
		const skills = await client.request("skills");
		check(skills.skills.length > 0, "skills catalog is empty");
		console.log(
			`catalogs: ${agents.agents.length} agents, ${designSystems.designSystems.length} design systems, ${skills.skills.length} skills`,
		);

		const name = `OMP smoke ${new Date().toISOString()}`;
		const created = await client.request("createProject", {
			body: { id: projectId, name, skipDiscoveryBrief: true },
		});
		projectCreated = true;
		check(created.project.id === projectId, `created project id ${created.project.id} does not match ${projectId}`);
		console.log(`created project: ${projectId}`);

		const clip = await client.request("clip", {
			body: {
				url: "https://example.com/omp-open-design-smoke",
				title: "OMP Open Design smoke",
				html: SAMPLE_HTML,
				target: { projectId },
			},
		});
		check(clip.project?.id === projectId, "clip did not return the target project");
		console.log("clipped sample HTML into the project");

		const files = await client.request("files", { id: projectId });
		const htmlFile = files.files.find(file => /\.html?$/i.test(file.name));
		check(
			htmlFile !== undefined,
			`clip did not produce an HTML file (got: ${files.files.map(file => file.name).join(", ")})`,
		);
		console.log(`files: ${files.files.map(file => file.name).join(", ")}`);

		const preview = await client.execute("filePreview", { id: projectId, name: htmlFile.name });
		check(preview.status === 200, `preview returned ${preview.status}`);
		const previewBody = await preview.text();
		check(previewBody.includes(SAMPLE_MARKER), "preview body is missing the smoke marker");
		check(/text\/html/i.test(preview.headers.get("content-type") ?? ""), "preview content type is not text/html");
		console.log(`preview: ${preview.status} ${preview.headers.get("content-type")} ${previewBody.length} bytes`);

		const htmlExport = await client.execute("exportProject", {
			id: projectId,
			body: { format: "html", fileName: htmlFile.name },
		});
		check(htmlExport.status === 200, `HTML export returned ${htmlExport.status}`);
		const exportedHtml = await htmlExport.text();
		check(exportedHtml.includes(SAMPLE_MARKER), "HTML export is missing the smoke marker");
		const htmlDisposition = htmlExport.headers.get("content-disposition") ?? "";
		check(
			/attachment/i.test(htmlDisposition) && /\.html/i.test(htmlDisposition),
			"HTML export is not an HTML attachment",
		);
		console.log(`export html: ${htmlExport.status} ${htmlDisposition}`);

		const zipExport = await client.execute("exportProject", { id: projectId, body: { format: "zip" } });
		check(zipExport.status === 200, `ZIP export returned ${zipExport.status}`);
		const zipBytes = new Uint8Array(await zipExport.arrayBuffer());
		check(zipBytes.length > 4 && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, "ZIP export is not a ZIP archive");
		check(/zip/i.test(zipExport.headers.get("content-type") ?? ""), "ZIP export content type is not a ZIP type");
		console.log(`export zip: ${zipExport.status} ${zipBytes.length} bytes`);

		const router = createOpenDesignRouter({ client, authorizeWrite: () => false });
		const server = Bun.serve({
			port: 0,
			fetch: async request => (await router(request)) ?? new Response("Not found", { status: 404 }),
		});
		proxy = server;
		const browser = createOpenDesignBrowserClient({
			baseUrl: `http://127.0.0.1:${server.port}/api/open-design`,
		});

		const browserStatus = await browser.status();
		check(browserStatus.reachable, "browser proxy status reports the daemon as unreachable");
		const browserProjects = await browser.projects();
		check(
			browserProjects.projects.some(project => project.id === projectId),
			"browser projects response is missing the smoke project",
		);
		const browserFiles = await browser.files({ id: projectId });
		check(
			browserFiles.files.some(file => file.name === htmlFile.name),
			"browser files response is missing the clipped file",
		);
		const browserPreview = await browser.filePreview({ id: projectId, name: htmlFile.name });
		check(browserPreview.status === 200, `browser preview returned ${browserPreview.status}`);
		check((await browserPreview.text()).includes(SAMPLE_MARKER), "browser preview is missing the smoke marker");
		console.log(`browser proxy: status + ${browserProjects.projects.length} projects + files + preview ok`);
	} finally {
		proxy?.stop(true);
		if (projectCreated) {
			try {
				const deleted = await client.request("deleteProject", { id: projectId });
				check(deleted.ok === true, "delete response did not confirm deletion");
				console.log(`deleted project: ${projectId}`);
			} catch (error) {
				console.error(`cleanup failed for project ${projectId}:`, error);
				process.exitCode = 1;
			}
		}
	}
}

main().catch(error => {
	console.error("Open Design smoke failed:", error);
	process.exitCode = 1;
});
