import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { nextMediaWaitBody, runMediaWatch } from "../src/client/open-design/media-watch";
import { mediaTaskRows } from "../src/client/open-design/model";
import type { OdMediaModels, WaitMediaTaskRequest, WaitMediaTaskResponse } from "../src/client/open-design/types";
import { MediaGenerationForm, mediaCatalogueState } from "../src/client/open-design/views/MediaView";
import { OD_MEDIA_TASK_COLUMNS } from "../src/client/open-design/views/media-tasks";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

function restoreGlobals(): void {
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals.clear();
}

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
		});
		root = null;
	}
	restoreGlobals();
});

const snapshot = (over: Partial<WaitMediaTaskResponse>): WaitMediaTaskResponse => ({
	taskId: "task-1",
	status: "running",
	startedAt: 1,
	endedAt: null,
	progress: [],
	nextSince: 0,
	...over,
});

describe("media task long-poll", () => {
	it("continues from the previous nextSince cursor and stops at a terminal status", async () => {
		const bodies: WaitMediaTaskRequest[] = [];
		const replies = [
			snapshot({ progress: ["queued"], nextSince: 7 }),
			snapshot({ progress: ["rendering"], nextSince: 11 }),
			snapshot({ status: "done", endedAt: 2, progress: ["saved"], nextSince: 14, file: null }),
			snapshot({ status: "done", progress: ["never requested"], nextSince: 99 }),
		];
		const result = await runMediaWatch({
			taskId: "task-1",
			signal: new AbortController().signal,
			wait: async (_taskId, body) => {
				bodies.push(body);
				return replies[bodies.length - 1];
			},
		});
		expect(result?.status).toBe("done");
		expect(bodies).toEqual([
			{ since: 0, timeoutMs: 25_000 },
			{ since: 7, timeoutMs: 25_000 },
			{ since: 11, timeoutMs: 25_000 },
		]);
	});

	it("starts from an explicit initialSince cursor", async () => {
		const bodies: WaitMediaTaskRequest[] = [];
		await runMediaWatch({
			taskId: "task-1",
			signal: new AbortController().signal,
			initialSince: 7,
			wait: async (_taskId, body) => {
				bodies.push(body);
				return snapshot({ status: "done", nextSince: 9 });
			},
		});
		expect(bodies).toEqual([{ since: 7, timeoutMs: 25_000 }]);
	});

	it("propagates a failed poll without retrying it", async () => {
		let calls = 0;
		await expect(
			runMediaWatch({
				taskId: "task-1",
				signal: new AbortController().signal,
				wait: async () => {
					calls++;
					throw new Error("proxy offline");
				},
			}),
		).rejects.toThrow("proxy offline");
		expect(calls).toBe(1);
	});

	it("does not poll after the watch is stopped", async () => {
		const controller = new AbortController();
		controller.abort();
		let calls = 0;
		const result = await runMediaWatch({
			taskId: "task-1",
			signal: controller.signal,
			wait: async () => {
				calls++;
				return snapshot({});
			},
		});
		expect(result).toBeNull();
		expect(calls).toBe(0);
	});

	it("clamps timeoutMs to the daemon ceiling and since to zero", () => {
		expect(nextMediaWaitBody(5, 99_999)).toEqual({ since: 5, timeoutMs: 25_000 });
		expect(nextMediaWaitBody(-3, -1)).toEqual({ since: 0, timeoutMs: 0 });
	});
});

describe("media generation form", () => {
	const staticCatalog: OdMediaModels = {
		providers: [],
		image: [{ id: "image/test-model", label: "Test image", provider: "vela", hint: "", caps: [] }],
		video: [],
		audio: { music: [], speech: [], sfx: [] },
		aspects: ["16:9"],
		videoLengthsSec: [],
		audioDurationsSec: [],
	};

	it("keeps generation behind the confirmation gate and never auto-retries", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		// The lightweight DOM has no HTMLSelectElement; React's select updater reads `.options` directly.
		Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
			configurable: true,
			get(this: Element) {
				return this.querySelectorAll("option");
			},
		});
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		const calls: { url: string; body: Record<string, unknown> | null }[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
			const url = input instanceof Request ? input.url : String(input);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
			calls.push({ url, body });
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/projects/proj-1/media/generate")
				return Response.json({ taskId: "task-1", status: "running", startedAt: 1 });
			if (url === "/api/open-design/media/tasks/task-1/wait") {
				if (body?.since === 0) return Response.json(snapshot({ progress: ["queued"], nextSince: 7 }));
				return Response.json(
					snapshot({
						status: "done",
						endedAt: 2,
						progress: ["rendered"],
						nextSince: 14,
						file: {
							name: "image/out.png",
							size: 2048,
							mime: "image/png",
							usedStubFallback: true,
							warnings: ["provider fallback"],
						},
					}),
				);
			}
			return Response.json({});
		}) as typeof fetch;

		try {
			const container = domWindow.document.getElementById("root");
			if (!container) throw new Error("Expected test root");
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<MediaGenerationForm
						projectId="proj-1"
						projectName="Demo project"
						staticCatalog={staticCatalog}
						cloudCatalog={null}
					/>,
				);
			});

			const findButton = (text: string) => {
				const button = Array.from(domWindow.document.querySelectorAll("button")).find(candidate =>
					candidate.textContent?.includes(text),
				);
				if (!button) throw new Error(`Expected a “${text}” button`);
				return button;
			};
			const isDisabled = (element: Element) => {
				// The lightweight test DOM exposes standard button/input members as plain fields.
				const control = element as unknown as HTMLButtonElement;
				return control.disabled === true || element.hasAttribute("disabled");
			};

			const generate = findButton("Generate");
			expect(isDisabled(generate)).toBe(true);
			expect(calls).toHaveLength(0);

			const confirm = domWindow.document.querySelector('input[type="checkbox"]');
			if (!confirm) throw new Error("Expected the confirmation checkbox");
			const confirmInput = confirm as unknown as HTMLInputElement;
			await act(async () => {
				confirmInput.checked = true;
				confirm.dispatchEvent(new domWindow.Event("click", { bubbles: true, cancelable: true }));
			});
			expect(isDisabled(generate)).toBe(false);

			const generateButton = generate as unknown as HTMLButtonElement;
			await act(async () => {
				generateButton.click();
			});
			const tick = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 0);
				return promise;
			};
			for (let i = 0; i < 8; i++) {
				await act(async () => {
					await tick();
				});
			}

			const generateCalls = calls.filter(call => call.url.endsWith("/media/generate"));
			expect(generateCalls).toHaveLength(1);
			expect(generateCalls[0]?.body).toMatchObject({
				confirm: true,
				surface: "image",
				model: "image/test-model",
			});

			// The one confirmation covered exactly that submission: a second paid
			// submit must need a fresh one.
			expect(isDisabled(generate)).toBe(true);

			const waitBodies = calls.filter(call => call.url.endsWith("/media/tasks/task-1/wait")).map(call => call.body);
			expect(waitBodies).toEqual([
				{ since: 0, timeoutMs: 25_000 },
				{ since: 7, timeoutMs: 25_000 },
			]);

			const text = domWindow.document.body.textContent ?? "";
			expect(text).toContain("Synthetic media");
			expect(text).toContain("Placeholder output — not a deliverable.");
			expect(text).toContain("image/out.png");
			const progress = domWindow.document.querySelector(".od-media-progress");
			expect(progress?.getAttribute("role")).toBe("region");
			expect(progress?.getAttribute("tabindex")).toBe("0");
			expect(progress?.getAttribute("aria-label")).toBe("Media generation progress");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("submits a static-catalogue model while the cloud catalogue is failing", async () => {
		// A permanently failing Workspace Cloud catalogue (no `vela login` on the daemon host) must not pin the form
		// pending: the static catalogue is the daemon's own list.
		const failedCloud = mediaCatalogueState({
			loading: false,
			error: null,
			cloudLoading: false,
			cloudStale: true,
			cloudError: new Error("Cloud media availability could not be verified"),
		});
		expect(failedCloud).toEqual({ pending: false, failed: true, showCloud: false });
		// While it is genuinely still in flight the form does stay pending.
		expect(
			mediaCatalogueState({ loading: false, error: null, cloudLoading: true, cloudStale: false, cloudError: null }),
		).toEqual({ pending: true, failed: false, showCloud: true });

		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
			configurable: true,
			get(this: Element) {
				return this.querySelectorAll("option");
			},
		});
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		const calls: { url: string; body: Record<string, unknown> | null }[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
			const url = input instanceof Request ? input.url : String(input);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
			calls.push({ url, body });
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/projects/proj-1/media/generate") {
				return Response.json({ taskId: "task-static", status: "running", startedAt: 1 });
			}
			if (url === "/api/open-design/media/tasks/task-static/wait") {
				// Terminal on the first poll: the watch must end, or the test process keeps the timer alive.
				return Response.json(
					snapshot({
						taskId: "task-static",
						status: "done",
						endedAt: 2,
						nextSince: 3,
						file: { name: "image/out.png", size: 16, mime: "image/png", intentionalStub: true },
					}),
				);
			}
			return Response.json({});
		}) as typeof fetch;

		try {
			const container = domWindow.document.getElementById("root");
			if (!container) throw new Error("Expected test root");
			root = createRoot(container as unknown as Element);
			await act(async () => {
				root?.render(
					<MediaGenerationForm
						projectId="proj-1"
						projectName="Demo project"
						staticCatalog={staticCatalog}
						cloudCatalog={failedCloud.showCloud ? null : null}
						catalogPending={failedCloud.pending}
						catalogFailed={failedCloud.failed}
					/>,
				);
			});

			const button = () => {
				const found = Array.from(domWindow.document.querySelectorAll("button")).find(candidate =>
					candidate.textContent?.includes("Generate"),
				);
				if (!found) throw new Error("Expected the Generate button");
				return found;
			};
			// The lightweight test DOM exposes button members as plain fields or attributes, never both.
			const isDisabled = (element: Element) =>
				(element as unknown as HTMLButtonElement).disabled === true || element.hasAttribute("disabled");
			expect(isDisabled(button())).toBe(true);

			const confirm = domWindow.document.querySelector('input[type="checkbox"]');
			if (!confirm) throw new Error("Expected the confirmation checkbox");
			await act(async () => {
				(confirm as unknown as HTMLInputElement).checked = true;
				confirm.dispatchEvent(new domWindow.Event("click", { bubbles: true, cancelable: true }));
			});
			// The invariant: a failed cloud catalogue does not keep the button disabled.
			expect(isDisabled(button())).toBe(false);

			await act(async () => {
				button().click();
			});
			const tick = () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 0);
				return promise;
			};
			for (let i = 0; i < 8; i++) {
				await act(async () => {
					await tick();
				});
			}

			const generateCall = calls.find(call => call.url.endsWith("/media/generate"));
			expect(generateCall?.body).toMatchObject({ confirm: true, surface: "image", model: "image/test-model" });
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("resumes the media watch from its cursor after the page is hidden and shown again", async () => {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
			configurable: true,
			get(this: Element) {
				return this.querySelectorAll("option");
			},
		});
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		const waitBodies: Record<string, unknown>[] = [];
		// Every poll after a `since:0` reply stays pending until the test settles
		// it, so the loop is still in flight across the hide/show transition.
		const pendingWaits: { resolve: (response: Response) => void; reject: (reason: unknown) => void }[] = [];
		const abortError = () => Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: FetchInput, init?: FetchInit) => {
			const url = input instanceof Request ? input.url : String(input);
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/projects/proj-1/media/generate")
				return Response.json({ taskId: "task-1", status: "running", startedAt: 1 });
			if (url === "/api/open-design/media/tasks/task-1/wait") {
				waitBodies.push(body ?? {});
				if (body?.since === 0) return Response.json(snapshot({ progress: ["queued"], nextSince: 7 }));
				const { promise, resolve, reject } = Promise.withResolvers<Response>();
				pendingWaits.push({ resolve, reject });
				const signal = init?.signal;
				if (signal?.aborted) reject(abortError());
				else signal?.addEventListener("abort", () => reject(abortError()), { once: true });
				return await promise;
			}
			return Response.json({});
		}) as typeof fetch;

		try {
			const container = domWindow.document.getElementById("root");
			if (!container) throw new Error("Expected test root");
			root = createRoot(container as unknown as Element);
			const renderForm = async (formActive: boolean) => {
				await act(async () => {
					root?.render(
						<MediaGenerationForm
							active={formActive}
							projectId="proj-1"
							projectName="Demo project"
							staticCatalog={staticCatalog}
							cloudCatalog={null}
						/>,
					);
				});
			};
			const flush = async () => {
				await act(async () => {
					const { promise, resolve } = Promise.withResolvers<void>();
					setTimeout(resolve, 0);
					await promise;
				});
			};
			const flushUntil = async (condition: () => boolean, label: string) => {
				for (let i = 0; i < 50 && !condition(); i++) await flush();
				if (!condition()) throw new Error(`Expected ${label}`);
			};
			const findButton = (text: string) => {
				const button = Array.from(domWindow.document.querySelectorAll("button")).find(candidate =>
					candidate.textContent?.includes(text),
				);
				if (!button) throw new Error(`Expected a “${text}” button`);
				return button;
			};
			const isDisabled = (element: Element) => {
				const control = element as unknown as HTMLButtonElement;
				return control.disabled === true || element.hasAttribute("disabled");
			};

			await renderForm(false);
			await renderForm(true);

			const confirm = domWindow.document.querySelector('input[type="checkbox"]');
			if (!confirm) throw new Error("Expected the confirmation checkbox");
			await act(async () => {
				(confirm as unknown as HTMLInputElement).checked = true;
				confirm.dispatchEvent(new domWindow.Event("click", { bubbles: true, cancelable: true }));
			});
			const generate = findButton("Generate");
			expect(isDisabled(generate)).toBe(false);
			await act(async () => {
				(generate as unknown as HTMLButtonElement).click();
			});

			await flushUntil(() => waitBodies.length >= 2, "the first since:0/since:7 long-poll pair");
			expect(waitBodies.slice(0, 2)).toEqual([
				{ since: 0, timeoutMs: 25_000 },
				{ since: 7, timeoutMs: 25_000 },
			]);

			const observed = waitBodies.length;
			await renderForm(false);
			await flush();
			expect(domWindow.document.body.textContent ?? "").toContain("Watching paused while this page is hidden.");

			await renderForm(true);
			await flushUntil(() => waitBodies.length > observed, "the resumed long-poll");
			// The resumed loop continues from the cursor it had reached; restarting would send since:0 again.
			expect(waitBodies[observed]).toEqual({ since: 7, timeoutMs: 25_000 });

			pendingWaits[pendingWaits.length - 1]?.resolve(
				Response.json(snapshot({ status: "done", endedAt: 2, nextSince: 14 })),
			);
			await flush();
			await flush();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("media billing failure", () => {
	const staticCatalog: OdMediaModels = {
		providers: [],
		image: [{ id: "image/test-model", label: "Test image", provider: "vela", hint: "", caps: [] }],
		video: [],
		audio: { music: [], speech: [], sfx: [] },
		aspects: ["16:9"],
		videoLengthsSec: [],
		audioDurationsSec: [],
	};
	const RECHARGE = "https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=ws-1";

	function installDom() {
		const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
		Object.defineProperty(domWindow.HTMLElement.prototype, "options", {
			configurable: true,
			get(this: Element) {
				return this.querySelectorAll("option");
			},
		});
		installGlobal("window", domWindow);
		installGlobal("document", domWindow.document);
		installGlobal("navigator", domWindow.navigator);
		installGlobal("Node", domWindow.Node);
		installGlobal("Element", domWindow.Element);
		installGlobal("HTMLElement", domWindow.HTMLElement);
		installGlobal("SVGElement", domWindow.SVGElement);
		installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = domWindow.document.getElementById("root");
		if (!container) throw new Error("Expected test root");
		root = createRoot(container as unknown as Element);
		return domWindow;
	}

	/** Submit one confirmed generation whose wait reports `error`, and return the failed card. */
	async function failedCard(error: Record<string, unknown>): Promise<Element> {
		const domWindow = installDom();
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: FetchInput) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "/api/open-design/session") return Response.json({ token: "test-token" });
			if (url === "/api/open-design/projects/proj-1/media/generate")
				return Response.json({ taskId: "task-1", status: "running", startedAt: 1 });
			if (url === "/api/open-design/media/tasks/task-1/wait")
				return Response.json(snapshot({ status: "failed", endedAt: 2, nextSince: 3, error }));
			return Response.json({});
		}) as typeof fetch;
		try {
			await act(async () => {
				root?.render(
					<MediaGenerationForm
						projectId="proj-1"
						projectName="Demo project"
						staticCatalog={staticCatalog}
						cloudCatalog={null}
					/>,
				);
			});
			const confirm = domWindow.document.querySelector('input[type="checkbox"]');
			if (!confirm) throw new Error("Expected the confirmation checkbox");
			await act(async () => {
				(confirm as unknown as HTMLInputElement).checked = true;
				confirm.dispatchEvent(new domWindow.Event("click", { bubbles: true, cancelable: true }));
			});
			const generate = Array.from(domWindow.document.querySelectorAll("button")).find(button =>
				button.textContent?.includes("Generate"),
			);
			await act(async () => {
				(generate as unknown as HTMLButtonElement).click();
			});
			for (let i = 0; i < 50; i++) {
				const card = domWindow.document.querySelector(".od-media-watch .od-error");
				if (card) return card;
				await act(async () => {
					const { promise, resolve } = Promise.withResolvers<void>();
					setTimeout(resolve, 0);
					await promise;
				});
			}
			throw new Error("Expected the failed media card");
		} finally {
			globalThis.fetch = originalFetch;
		}
	}

	it("shows the billing reason and a new-tab Recharge link on a failed generation", async () => {
		const card = await failedCard({
			message: "Insufficient balance",
			nextStep: "add-credit",
			billingReason: "insufficient_balance",
			rechargeUrl: RECHARGE,
		});
		expect(card.textContent).toContain("Generation failed.");
		expect(card.textContent).toContain("Billing: insufficient balance");
		const link = card.querySelector("a");
		expect(link?.textContent).toContain("Recharge");
		expect(link?.getAttribute("href")).toBe(RECHARGE);
		expect(link?.getAttribute("target")).toBe("_blank");
		expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("never turns a hostile recharge URL from the wire into a link", async () => {
		const card = await failedCard({ message: "Payment required", rechargeUrl: "javascript:alert(1)" });
		expect(card.querySelector("a")).toBeNull();
		expect(card.textContent).toContain("Recharge: javascript:alert(1)");
	});

	it("links only https or loopback http recharge URLs in the task table", async () => {
		const domWindow = installDom();
		const errorColumn = OD_MEDIA_TASK_COLUMNS.find(column => column.key === "error");
		if (!errorColumn) throw new Error("Expected the media task error column");
		const urls = [
			RECHARGE,
			"http://127.0.0.1:7456/billing",
			"javascript:alert(1)",
			"https://user:secret@open-design.ai/cloud/dashboard",
			"http://open-design.ai/cloud/dashboard",
			"data:text/html,<script>alert(1)</script>",
		];
		const rows = mediaTaskRows(
			urls.map((rechargeUrl, index) => ({
				taskId: `task-${index}`,
				status: "failed",
				startedAt: 1,
				progressCount: 0,
				error: { message: "Payment required", billingReason: "first_recharge_required", rechargeUrl },
			})),
		);
		await act(async () => {
			root?.render(
				<>
					{rows.map(row => (
						<div key={row.key} data-task={row.taskId}>
							{errorColumn.render(row)}
						</div>
					))}
				</>,
			);
		});
		const cells = Array.from(domWindow.document.querySelectorAll("[data-task]"));
		expect(cells.map(cell => cell.querySelector("a")?.getAttribute("href") ?? null)).toEqual([
			RECHARGE,
			"http://127.0.0.1:7456/billing",
			null,
			null,
			null,
			null,
		]);
		for (const cell of cells) expect(cell.textContent).toContain("Billing: first recharge required");
		expect(cells[3]?.textContent).toContain("Recharge: https://user:secret@open-design.ai/cloud/dashboard");
	});
});
