/**
 * Harness for the Open Design end-to-end suites.
 *
 * These suites drive the real stack: a live Open Design daemon, and a real `omp --mode rpc` child
 * started from this worktree's `src/cli.ts` with an isolated agent directory. Only the model is
 * scripted — `ScriptedModel` answers every chat completion from a queue the test pushes into, so the
 * `open_design` tool runs with the daemon on the other end and nothing else is faked.
 *
 * External dependency: `OD_DAEMON_URL` pointing at a reachable daemon. Without it (or when the URL
 * does not answer `/api/version`) every suite skips, so the default test run stays green.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord, readJsonl } from "@oh-my-pi/pi-utils";

export const CLI_ENTRY = path.resolve(import.meta.dir, "../../src/cli.ts");

/** The daemon this run drives, or `undefined` when the suite must skip. */
export function daemonUrlFromEnv(): string | undefined {
	const url = Bun.env.OD_DAEMON_URL?.trim();
	return url && url.length > 0 ? url.replace(/\/+$/, "") : undefined;
}

/**
 * Ask the daemon for its version. `undefined` means "skip": the contract these suites prove exists
 * only against a running daemon, and a missing one is an absent dependency, not a failure.
 */
export async function liveDaemonVersion(url: string | undefined): Promise<string | undefined> {
	if (!url) return undefined;
	try {
		const response = await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(5_000) });
		if (!response.ok) return undefined;
		const body = (await response.json()) as { version?: { version?: unknown } };
		const version = body.version?.version;
		return typeof version === "string" ? version : "unknown";
	} catch {
		return undefined;
	}
}

/** One frame of the RPC host protocol: session events arrive as top-level records. */
export type RpcFrame = { type?: string } & Record<string, unknown>;

export interface ToolOutcome {
	/** `details` of the `open_design` result, exactly as the transcript stores it. */
	details?: unknown;
	isError: boolean;
	text: string;
}

export interface ApprovalRecord {
	method: string;
	title: string;
	options: string[];
	answer: string;
}

interface ScriptedReply {
	text: string;
}

type Reply = ScriptedReply | { tool: string; args: Record<string, unknown> };

/**
 * A scripted OpenAI-compatible chat completions server. The test pushes the next reply; an empty
 * queue answers `ok`, which ends the turn after a tool result.
 */
export class ScriptedModel {
	/** Tools offered in each request, in order: the harness asserts what the model could even call. */
	readonly offeredTools: string[][] = [];
	/** System prompt of the first request, for the mounted-command presentation assertions. */
	#firstSystemPrompt: string | undefined;
	#queue: Reply[] = [];
	#server: Bun.Server<undefined>;

	private constructor(server: Bun.Server<undefined>) {
		this.#server = server;
	}

	static start(): ScriptedModel {
		const model = new ScriptedModel(
			Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: async request => model.#handle(request),
			}),
		);
		return model;
	}

	get url(): string {
		return `http://127.0.0.1:${this.#server.port}`;
	}

	get firstSystemPrompt(): string {
		return this.#firstSystemPrompt ?? "";
	}

	/** Queue the next assistant reply; the oldest queued reply wins. */
	push(reply: Reply): void {
		this.#queue.push(reply);
	}

	clear(): void {
		this.#queue.length = 0;
	}

	stop(): void {
		this.#server.stop(true);
	}

	async #handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
		}
		if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const body = (await request.json()) as {
			messages?: { role?: string; content?: unknown }[];
			tools?: { function?: { name?: string } }[];
			stream?: boolean;
			system?: unknown;
		};
		this.offeredTools.push((body.tools ?? []).flatMap(tool => (tool.function?.name ? [tool.function.name] : [])));
		if (this.#firstSystemPrompt === undefined) this.#firstSystemPrompt = systemText(body);
		const reply = this.#queue.shift() ?? { text: "ok" };
		return body.stream === true ? streamingCompletion(reply) : Response.json(completion(reply));
	}
}

function systemText(body: { system?: unknown; messages?: { role?: string; content?: unknown }[] }): string {
	const parts: string[] = [];
	if (typeof body.system === "string") parts.push(body.system);
	for (const message of body.messages ?? []) {
		if (message.role === "system") parts.push(messageText(message.content));
	}
	return parts.join("\n");
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
		.join("");
}

const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function assistantMessage(reply: Reply): Record<string, unknown> {
	if ("text" in reply) return { role: "assistant", content: reply.text };
	return {
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
			},
		],
	};
}

function completion(reply: Reply): Record<string, unknown> {
	return {
		id: "chatcmpl-fake",
		object: "chat.completion",
		created: 0,
		model: "fake-model",
		choices: [{ index: 0, message: assistantMessage(reply), finish_reason: "text" in reply ? "stop" : "tool_calls" }],
		usage: USAGE,
	};
}

function streamingCompletion(reply: Reply): Response {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const message = assistantMessage(reply);
	const delta =
		"text" in reply
			? { role: "assistant", content: reply.text }
			: {
					role: "assistant",
					tool_calls: (message.tool_calls as { function: unknown }[]).map((call, index) => ({ index, ...call })),
				};
	const chunks = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }] },
		{ ...base, choices: [], usage: USAGE },
	];
	const events = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(`${events}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** A real `omp --mode rpc` child, addressed by frames; the harness answers approval prompts for it. */
export class OmpRpc {
	readonly frames: RpcFrame[] = [];
	readonly approvals: ApprovalRecord[] = [];
	/** Chooses the approval answer by prompt; the default refuses, so a test must opt in to a grant. */
	approvalAnswer: (request: { title: string; options: string[] }) => string = () => "Deny";
	#process: Bun.Subprocess<"pipe", "pipe", "pipe">;
	#stderr = "";
	#listeners = new Set<() => void>();
	#closed = false;

	private constructor(process: Bun.Subprocess<"pipe", "pipe", "pipe">) {
		this.#process = process;
	}

	static async start(launch: { args: string[]; cwd: string; env: Record<string, string> }): Promise<OmpRpc> {
		const child = Bun.spawn([process.execPath, CLI_ENTRY, ...launch.args], {
			cwd: launch.cwd,
			env: launch.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const rpc = new OmpRpc(child);
		rpc.#pump();
		await rpc.waitFor(0, frame => frame.type === "ready", 60_000);
		return rpc;
	}

	/** A cursor for {@link waitFor}: frames before it are never matched. */
	cursor(): number {
		return this.frames.length;
	}

	send(frame: Record<string, unknown>): void {
		this.#process.stdin.write(`${JSON.stringify(frame)}\n`);
		this.#process.stdin.flush();
	}

	/** Resolve with the first frame at or after `start` that matches; reject on timeout. */
	async waitFor(start: number, match: (frame: RpcFrame) => boolean, timeoutMs = 120_000): Promise<RpcFrame> {
		const deadline = Date.now() + timeoutMs;
		let index = start;
		for (;;) {
			while (index < this.frames.length) {
				const frame = this.frames[index];
				index += 1;
				if (frame && match(frame)) return frame;
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error(
					`timed out after ${timeoutMs}ms waiting for an RPC frame; stderr:\n${this.#stderr.slice(-2_000)}`,
				);
			}
			await this.#nextFrame(left);
		}
	}

	async stop(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		try {
			this.#process.stdin.end();
		} catch {
			// The child may have exited first.
		}
		this.#process.kill();
		await this.#process.exited;
	}

	async #pump(): Promise<void> {
		void (async () => {
			this.#stderr = await new Response(this.#process.stderr).text();
		})();
		for await (const frame of readJsonl<RpcFrame>(this.#process.stdout)) {
			this.frames.push(frame);
			this.#answerIfApproval(frame);
			for (const listener of this.#listeners) listener();
		}
	}

	/**
	 * Approval prompts arrive as `select` requests; the host answer is the chosen label. Recording the
	 * options is what lets a test prove which tier the tool declared.
	 */
	#answerIfApproval(frame: RpcFrame): void {
		if (frame.type !== "extension_ui_request") return;
		const method = typeof frame.method === "string" ? frame.method : "";
		const options = Array.isArray(frame.options)
			? frame.options.filter((o): o is string => typeof o === "string")
			: [];
		if (method !== "select" || frame.approval !== true) return;
		const title = typeof frame.title === "string" ? frame.title : "";
		const answer = this.approvalAnswer({ title, options });
		this.approvals.push({ method, title, options, answer });
		if (typeof frame.id !== "string") return;
		this.send({ type: "extension_ui_response", id: frame.id, value: answer });
	}

	#nextFrame(timeoutMs: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const done = () => {
			this.#listeners.delete(done);
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(done, timeoutMs);
		this.#listeners.add(done);
		return promise;
	}
}

export interface FixtureOptions {
	/** Daemon base URL the tool must reach (the recording proxy, or the daemon itself). */
	daemonUrl: string;
	/** `openDesign.enabled`; `false` keeps the tool unregistered. */
	enabled?: boolean;
	/** `openDesign.apiToken` in the operator layer. */
	apiToken?: string;
	/**
	 * Extra launch-environment entries. `OD_DAEMON_URL`/`OD_API_TOKEN` here are the trusted shell
	 * values the security suite contrasts with a project `.env`.
	 */
	env?: Record<string, string>;
	/** `tools.commands`; `false` exposes `open_design` top-level instead of mounting it as a command. */
	commands?: boolean;
	/** `--approval-mode` for the child. */
	approvalMode?: "always-ask" | "always-ask-cached" | "write" | "yolo";
	/** Project `.env` written into the child's cwd, for the dotenv-trust suite. */
	dotenv?: string;
}

const SCRATCH_PREFIX = "omp-open-design-e2e-";

/** An isolated agent directory, project directory and omp child for one scenario. */
export class Fixture {
	readonly model: ScriptedModel;
	readonly rpc: OmpRpc;
	#root: string;
	#turns = 0;

	private constructor(root: string, model: ScriptedModel, rpc: OmpRpc) {
		this.#root = root;
		this.model = model;
		this.rpc = rpc;
	}

	/** Scratch root: the isolated HOME, agent directory and project cwd live under it. */
	get root(): string {
		return this.#root;
	}

	get agentDir(): string {
		return path.join(this.#root, "agent");
	}

	get cwd(): string {
		return path.join(this.#root, "project");
	}

	static async start(options: FixtureOptions): Promise<Fixture> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), SCRATCH_PREFIX));
		const agentDir = path.join(root, "agent");
		const home = path.join(root, "home");
		const cwd = path.join(root, "project");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(home, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		if (options.dotenv !== undefined) await Bun.write(path.join(cwd, ".env"), options.dotenv);

		const model = ScriptedModel.start();
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${model.url}/v1`,
						auth: "none",
						api: "openai-completions",
						models: [
							{
								id: "fake-model",
								name: "Fake Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 131_072,
								maxTokens: 1024,
							},
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/fake-model" },
				retry: { enabled: false },
				compaction: { enabled: false },
				tools: { commands: options.commands ?? false },
				openDesign: {
					enabled: options.enabled ?? true,
					daemonUrl: options.daemonUrl,
					...(options.apiToken === undefined ? {} : { apiToken: options.apiToken }),
				},
			}),
		);

		const args = ["--mode", "rpc", "--no-title", "--no-lsp", "--no-extensions", "--no-skills", "--no-rules"];
		if (options.approvalMode !== undefined) args.push("--approval-mode", options.approvalMode);
		const rpc = await OmpRpc.start({
			args,
			cwd,
			env: {
				PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				USERPROFILE: home,
				TMPDIR: Bun.env.TMPDIR ?? os.tmpdir(),
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
				PI_CODING_AGENT_DIR: agentDir,
				...options.env,
			},
		});
		return new Fixture(root, model, rpc);
	}

	/** Tools the model was offered in the most recent completion request. */
	get offeredTools(): string[] {
		return this.model.offeredTools.at(-1) ?? [];
	}

	/** Drive one `open_design` call through the real agent loop and return its result. */
	async callTool(args: Record<string, unknown>, timeoutMs = 120_000): Promise<ToolOutcome> {
		const before = this.rpc.cursor();
		this.model.push({ tool: "open_design", args });
		this.rpc.send({ type: "prompt", message: `e2e step ${++this.#turns}` });
		const end = await this.rpc.waitFor(
			before,
			frame => frame.type === "tool_execution_end" && frame.toolName === "open_design",
			timeoutMs,
		);
		// The turn is over only after the model's closing reply, so the next queued call cannot be
		// consumed by this one.
		await this.rpc.waitFor(before, frame => frame.type === "agent_end", timeoutMs);
		const result = isRecord(end.result) ? end.result : {};
		const content = Array.isArray(result.content) ? result.content : [];
		const first = content.find(part => isRecord(part) && typeof part.text === "string");
		return {
			details: result.details,
			isError: end.isError === true || result.isError === true,
			text: isRecord(first) && typeof first.text === "string" ? first.text : "",
		};
	}

	/** Drive one `bash` tool call: where a discoverable tool mounted as a command actually runs. */
	async callBash(command: string, timeoutMs = 120_000): Promise<ToolOutcome> {
		const before = this.rpc.cursor();
		this.model.push({ tool: "bash", args: { command } });
		this.rpc.send({ type: "prompt", message: `e2e bash ${++this.#turns}` });
		const end = await this.rpc.waitFor(
			before,
			frame => frame.type === "tool_execution_end" && frame.toolName === "bash",
			timeoutMs,
		);
		await this.rpc.waitFor(before, frame => frame.type === "agent_end", timeoutMs);
		const result = isRecord(end.result) ? end.result : {};
		const content = Array.isArray(result.content) ? result.content : [];
		const first = content.find(part => isRecord(part) && typeof part.text === "string");
		return {
			details: result.details,
			isError: end.isError === true || result.isError === true,
			text: isRecord(first) && typeof first.text === "string" ? first.text : "",
		};
	}

	/** Ask the model once so the offered tool list and system prompt reflect this configuration. */
	async ping(timeoutMs = 60_000): Promise<void> {
		const before = this.rpc.cursor();
		this.model.push({ text: "ready" });
		this.rpc.send({ type: "prompt", message: "e2e ping" });
		await this.rpc.waitFor(before, frame => frame.type === "agent_end", timeoutMs);
	}

	async close(): Promise<void> {
		this.model.clear();
		await this.rpc.stop();
		this.model.stop();
		await fs.rm(this.#root, { recursive: true, force: true }).catch(() => {});
	}
}

/** Forward requests to the daemon while recording what a client actually sent. */
export class RecordingProxy {
	requests: { method: string; path: string; authorization: string | null }[] = [];
	#server: Bun.Server<undefined>;

	private constructor(server: Bun.Server<undefined>) {
		this.#server = server;
	}

	static start(target: string): RecordingProxy {
		const base = target.replace(/\/+$/, "");
		const requests: { method: string; path: string; authorization: string | null }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async request => {
				const url = new URL(request.url);
				requests.push({
					method: request.method,
					path: `${url.pathname}${url.search}`,
					authorization: request.headers.get("authorization"),
				});
				const headers = new Headers();
				for (const name of ["content-type", "accept", "authorization"]) {
					const value = request.headers.get(name);
					if (value !== null) headers.set(name, value);
				}
				const body =
					request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
				return fetch(`${base}${url.pathname}${url.search}`, { method: request.method, headers, body });
			},
		});
		const proxy = new RecordingProxy(server);
		proxy.requests = requests;
		return proxy;
	}

	get url(): string {
		return `http://127.0.0.1:${this.#server.port}`;
	}

	stop(): void {
		this.#server.stop(true);
	}
}

/**
 * Start a listener, note its port and close it: a loopback address nothing answers, for the
 * daemon-down contract. The port is not reused by the harness itself.
 */
export async function closedLoopbackUrl(): Promise<string> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("closed") });
	const port = server.port;
	server.stop(true);
	return `http://127.0.0.1:${port}`;
}

export interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Run the real CLI entry point with an isolated agent directory. */
export async function runCli(
	args: string[],
	options: { cwd: string; agentDir: string; home: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<CliResult> {
	const child = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
		cwd: options.cwd,
		env: {
			PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: options.home,
			USERPROFILE: options.home,
			TMPDIR: Bun.env.TMPDIR ?? os.tmpdir(),
			NO_COLOR: "1",
			PI_TEST_RUNTIME: "1",
			PI_CODING_AGENT_DIR: options.agentDir,
			...options.env,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 120_000);
	try {
		const [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		const code = await child.exited;
		return { code, stdout, stderr };
	} finally {
		clearTimeout(timer);
	}
}

/** Isolated directories one CLI scenario runs in. */
export interface CliHome {
	agentDir: string;
	home: string;
	cwd: string;
	cleanup: () => Promise<void>;
}

/** Write a global agent-directory config for a CLI scenario; returns the isolated directories. */
export async function isolatedCliHome(options: {
	daemonUrl: string;
	enabled?: boolean;
	token?: string;
}): Promise<CliHome> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), SCRATCH_PREFIX));
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	const cwd = path.join(root, "project");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(home, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	await Bun.write(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			retry: { enabled: false },
			openDesign: {
				enabled: options.enabled ?? true,
				daemonUrl: options.daemonUrl,
				...(options.token === undefined ? {} : { apiToken: options.token }),
			},
		}),
	);
	return {
		agentDir,
		home,
		cwd,
		cleanup: async () => {
			await fs.rm(root, { recursive: true, force: true }).catch(() => {});
		},
	};
}
