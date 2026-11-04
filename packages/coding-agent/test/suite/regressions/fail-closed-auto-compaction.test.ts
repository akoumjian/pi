import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

function largeTool(chars = 8000): AgentTool {
	return {
		name: "large_result",
		label: "Large result",
		description: "Returns enough content to cross the compaction threshold",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: `large-tool-result:${"x".repeat(chars)}` }],
			details: {},
		}),
	};
}

async function seedToolLoop(harness: Harness): Promise<void> {
	await harness.session.prompt("seed old history");
	await harness.session.prompt("seed recent history");
	await harness.session.prompt("run the large tool").catch(() => undefined);
}

function seedPrePromptUsage(harness: Harness, totalTokens = 3000): void {
	const model = harness.getModel();
	harness.sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: Date.now() - 2 });
	const oldAssistant = fauxAssistantMessage("old response", { timestamp: Date.now() - 1 });
	harness.sessionManager.appendMessage({
		...oldAssistant,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...oldAssistant.usage, input: totalTokens, totalTokens },
	});
	harness.session.refreshContext();
}

function seedUnsafePersisted(harness: Harness): void {
	const model = harness.getModel();
	const now = Date.now();
	harness.sessionManager.appendMessage({ role: "user", content: "inspect", timestamp: now - 3000 });
	const assistantId = harness.sessionManager.appendMessage({
		...fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }, { id: "call-1" }), {
			stopReason: "toolUse",
			timestamp: now - 2000,
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
	});
	harness.sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "x".repeat(9600) }],
		isError: false,
		timestamp: now - 1000,
	});
	harness.sessionManager.appendCompaction("unsafe earlier summary", assistantId, 3000, {}, true);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
}

describe("fail-closed automatic compaction", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("emits failure events and blocks an over-budget request with no compactable history", async () => {
		let extensionFailures = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_compact_failed", () => {
						extensionFailures++;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("must not run")]);

		await harness.session.prompt("x".repeat(12_000));

		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			aborted: false,
			result: undefined,
			errorMessage: expect.stringContaining("cannot be compacted"),
		});
		expect(extensionFailures).toBe(1);
	});

	it("does not retry a cancelled pre-prompt compaction in the same explicit run", async () => {
		let compactionAttempts = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => {
						compactionAttempts++;
						return { cancel: true };
					});
				},
			],
		});
		harnesses.push(harness);
		seedPrePromptUsage(harness);
		harness.setResponses([fauxAssistantMessage("must not run")]);
		const dispositions: string[] = [];

		await expect(
			harness.session.prompt("new prompt", { preflightResult: (disposition) => dispositions.push(disposition) }),
		).rejects.toThrow("Compaction cancelled");

		expect(compactionAttempts).toBe(1);
		expect(dispositions).toEqual([]);
		expect(getUserTexts(harness)).not.toContain("new prompt");
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
	});

	it("does not dispatch a provider request after next-turn compaction is cancelled", async () => {
		const order: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
				retry: { enabled: false },
			},
			tools: [largeTool()],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => {
						order.push("compaction-cancelled");
						return { cancel: true };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			() => {
				order.push("provider");
				return fauxAssistantMessage("must not run");
			},
		]);

		await seedToolLoop(harness);

		expect(order).toEqual(["compaction-cancelled"]);
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: true,
			result: undefined,
		});
	});

	it.each([
		["missing", ""],
		["insufficient", `oversized-summary:${"s".repeat(12000)}`],
	])("does not persist or continue after a %s compaction result", async (_kind, summary) => {
		const order: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
				retry: { enabled: false },
			},
			tools: [largeTool()],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			() => {
				order.push("provider");
				return fauxAssistantMessage("must not run");
			},
		]);

		await seedToolLoop(harness);

		expect(order).toEqual([]);
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			aborted: false,
			result: undefined,
			errorMessage: expect.stringContaining("failed"),
		});
	});

	it("delivers agent_before_settle after failure but defers queued and hook-produced continuation", async () => {
		let queued = false;
		let settleCalls = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
					pi.on("agent_end", () => {
						if (!queued) {
							queued = true;
							pi.sendUserMessage("queued after failure", { deliverAs: "followUp" });
						}
					});
					pi.on("agent_before_settle", () => {
						settleCalls++;
						return {
							entries: [
								{ type: "custom_message", customType: "failure-observer", content: "observed", display: false },
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`large completed response:${"x".repeat(8000)}`),
			fauxAssistantMessage("must not auto-run"),
		]);

		await harness.session.prompt("start");

		expect(settleCalls).toBe(1);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.sessionManager.getEntries()).toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: "failure-observer" }),
		);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
	});

	it("does not continue to the provider after the summary request fails", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 },
				retry: { enabled: false },
			},
			tools: [largeTool(6800)],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary request failed" }),
			fauxAssistantMessage("must not run"),
		]);

		await seedToolLoop(harness);

		// Three assistant requests plus the failed summary request; the continuation stays queued.
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			aborted: false,
			result: undefined,
			errorMessage: expect.stringContaining("summary request failed"),
		});
	});

	it("recompacts an unsafe persisted projection before a later prompt", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "recovered persisted history",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		const now = Date.now();
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "inspect" }],
			timestamp: now - 3000,
		});
		const toolCallAssistant: AssistantMessage = {
			...fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }, { id: "call-1" }), {
				stopReason: "toolUse",
				timestamp: now - 2000,
			}),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		const assistantId = harness.sessionManager.appendMessage(toolCallAssistant);
		harness.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "x".repeat(9600) }],
			isError: false,
			timestamp: now - 1000,
		});
		// Simulate an older release having persisted a compaction that retained the oversized tool pair.
		harness.sessionManager.appendCompaction("unsafe earlier summary", assistantId, 3000, {}, true);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
		let request = "";
		harness.setResponses([
			(context) => {
				request = JSON.stringify(context.messages);
				return fauxAssistantMessage("answered after recovery");
			},
		]);

		await harness.session.prompt("next prompt");

		expect(harness.faux.state.callCount).toBe(1);
		expect(request).toContain("recovered persisted history");
		expect(request).not.toContain("x".repeat(1000));
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(2);
	});

	it("retries compaction before a later prompt and only then dispatches the provider request", async () => {
		let cancel = true;
		let compactionAttempts = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 },
				retry: { enabled: false },
			},
			tools: [largeTool()],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						compactionAttempts++;
						if (cancel) return { cancel: true };
						return {
							compaction: {
								summary: "safely recovered history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("answered after safe recovery"),
		]);

		await seedToolLoop(harness);
		expect(harness.faux.state.callCount).toBe(3);
		cancel = false;
		await harness.session.prompt("later prompt");

		expect(compactionAttempts).toBe(2);
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.session.getLastAssistantText()).toBe("answered after safe recovery");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
	});

	it("rejects a triggered custom message when pre-prompt compaction fails", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		harnesses.push(harness);
		seedPrePromptUsage(harness);
		harness.setResponses([fauxAssistantMessage("must not run")]);

		await expect(
			harness.session.sendCustomMessage(
				{ customType: "probe", content: "CUSTOM-TRIGGER", display: true },
				{ triggerTurn: true },
			),
		).rejects.toThrow("Compaction cancelled");

		expect(JSON.stringify(harness.sessionManager.getEntries())).not.toContain("CUSTOM-TRIGGER");
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	});

	it("isolates a failing deferred custom wake and runs the later deferred prompt", async () => {
		let attempts = 0;
		let armed = false;
		let deferredPrompt: Promise<void> | undefined;
		let sessionRef: Harness["session"] | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 },
				retry: { enabled: false },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						attempts++;
						if (attempts <= 2) return { cancel: true };
						return {
							compaction: {
								summary: "recovered deferred history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
					pi.on("agent_settled", () => {
						if (!armed) return;
						armed = false;
						pi.sendMessage({ customType: "wake", content: "WAKE-UP", display: false }, { triggerTurn: true });
						deferredPrompt = sessionRef!.prompt("DEFERRED-PROMPT");
					});
				},
			],
		});
		harnesses.push(harness);
		sessionRef = harness.session;
		const sendCustomSpy = vi.spyOn(harness.session, "sendCustomMessage");
		const extensionErrors: Array<{ event: string; error: string }> = [];
		(
			harness.session as unknown as {
				_extensionRunner: { onError(listener: (error: { event: string; error: string }) => void): void };
			}
		)._extensionRunner.onError((error) => extensionErrors.push({ event: error.event, error: error.error }));
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(2500)}`),
			fauxAssistantMessage(`recent completed response:${"x".repeat(3000)}`),
			fauxAssistantMessage("deferred prompt answered"),
		]);

		await harness.session.prompt("seed");
		armed = true;
		await expect(harness.session.prompt("start")).resolves.toBeUndefined();
		expect(deferredPrompt).toBeDefined();
		await expect(deferredPrompt!).resolves.toBeUndefined();
		const deferredCustomPromise = sendCustomSpy.mock.results[0]?.value as Promise<void> | undefined;
		expect(deferredCustomPromise).toBeDefined();
		await expect(deferredCustomPromise!).rejects.toThrow("Compaction cancelled");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(attempts).toBe(3);
		expect(harness.faux.state.callCount).toBe(3);
		expect(getUserTexts(harness)).toEqual(["DEFERRED-PROMPT"]);
		expect(extensionErrors).toEqual([{ event: "send_message", error: "Compaction cancelled" }]);
		const entries = JSON.stringify(harness.sessionManager.getEntries());
		expect(entries).toContain("seed");
		expect(entries).toContain("start");
		expect(entries).not.toContain("WAKE-UP");
		expect(harness.session.getLastAssistantText()).toBe("deferred prompt answered");
	});

	it("clears first-request barrier failure state after session.abort so a later prompt recovers", async () => {
		let attempts = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						attempts++;
						if (attempts === 1) {
							void harness.session.abort();
							if (!event.signal.aborted) {
								await new Promise<void>((resolve) =>
									event.signal.addEventListener("abort", () => resolve(), { once: true }),
								);
							}
							return undefined;
						}
						return {
							compaction: {
								summary: "recovered",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		seedUnsafePersisted(harness);
		harness.setResponses([fauxAssistantMessage("answered after abort")]);

		await harness.session.prompt("first prompt").catch(() => undefined);
		expect((harness.session as unknown as { _nextTurnCompactionFailed: boolean })._nextTurnCompactionFailed).toBe(
			false,
		);
		await harness.session.prompt("second prompt");

		expect(attempts).toBe(2);
		expect(getUserTexts(harness)).toContain("second prompt");
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getLastAssistantText()).toBe("answered after abort");
	});

	it("clears next-turn barrier failure state after session.abort so a later prompt recovers", async () => {
		let attempts = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 } },
			tools: [largeTool()],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						attempts++;
						if (attempts === 1) {
							void harness.session.abort();
							if (!event.signal.aborted) {
								await new Promise<void>((resolve) =>
									event.signal.addEventListener("abort", () => resolve(), { once: true }),
								);
							}
							return undefined;
						}
						return {
							compaction: {
								summary: "recovered",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("answered later"),
		]);

		await seedToolLoop(harness);
		expect((harness.session as unknown as { _nextTurnCompactionFailed: boolean })._nextTurnCompactionFailed).toBe(
			false,
		);
		await harness.session.prompt("later prompt");

		expect(attempts).toBe(2);
		expect(getUserTexts(harness)).toContain("later prompt");
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.session.getLastAssistantText()).toBe("answered later");
	});

	it("allows a first prompt on an 8k model with default compaction ceilings", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", contextWindow: 8192, maxTokens: 1000 }] });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello back")]);

		await harness.session.prompt("hi");

		expect(harness.settingsManager.getCompactionSettings(harness.getModel())).toEqual({
			enabled: true,
			reserveTokens: 2048,
			keepRecentTokens: 3072,
		});
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("compacts usable history on an 8k model with default compaction ceilings", async () => {
		let preparationSettings: unknown;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 8192, maxTokens: 1000 }],
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						preparationSettings = event.preparation.settings;
						return {
							compaction: {
								summary: "small-window summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		for (const label of ["one", "two", "three", "four", "five"]) {
			harness.sessionManager.appendMessage({ role: "user", content: label.repeat(4000), timestamp: Date.now() - 2 });
			const assistant = fauxAssistantMessage(label.repeat(4000), { timestamp: Date.now() - 1 });
			harness.sessionManager.appendMessage({
				...assistant,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...assistant.usage, input: 7000, totalTokens: 7000 },
			});
		}
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("continued")]);

		await harness.session.prompt("next");

		expect(preparationSettings).toEqual({ enabled: true, reserveTokens: 2048, keepRecentTokens: 3072 });
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getLastAssistantText()).toBe("continued");
	});

	it("reports agent_end willRetry false when a barrier failure suppresses retry", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 400 },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			},
			tools: [largeTool(6800)],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("must not run"),
		]);

		await seedToolLoop(harness);

		expect(harness.eventsOfType("agent_end").at(-1)).toMatchObject({ willRetry: false });
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(5);
		expect(harness.getPendingResponseCount()).toBe(2);
	});

	it("retains usage-backed barrier sizing when a forced system prompt is active", async () => {
		let compactions = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: {
				compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 },
				retry: { enabled: false },
			},
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nforced` }));
					pi.on("session_before_compact", (event) => {
						compactions++;
						return {
							compaction: {
								summary: "tiny summary",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		for (const [label, tokens] of [
			["你好世界".repeat(60), 1200],
			["继续工作".repeat(60), 2150],
		] as const) {
			harness.sessionManager.appendMessage({ role: "user", content: label, timestamp: Date.now() - 2 });
			const assistant = fauxAssistantMessage(label, { timestamp: Date.now() - 1 });
			harness.sessionManager.appendMessage({
				...assistant,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...assistant.usage, input: tokens, totalTokens: tokens },
			});
		}
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("answered after usage-backed compaction")]);

		await harness.session.prompt(`next ${"q".repeat(2000)}`);

		expect(compactions).toBe(1);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getLastAssistantText()).toBe("answered after usage-backed compaction");
	});

	it("rejects a larger forced system prompt in the barrier and prospective compaction", async () => {
		const forcedPrompt = `large forced prompt:${"z".repeat(12_000)}`;
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => ({ systemPrompt: forcedPrompt }));
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "tiny summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		const model = harness.getModel();
		for (const label of ["old", "recent"]) {
			harness.sessionManager.appendMessage({ role: "user", content: label.repeat(800), timestamp: Date.now() - 2 });
			const assistant = fauxAssistantMessage(label.repeat(800), { timestamp: Date.now() - 1 });
			harness.sessionManager.appendMessage({
				...assistant,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...assistant.usage, input: 1000, totalTokens: 1000 },
			});
		}
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("must not run")]);

		await harness.session.prompt("next");

		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			aborted: false,
			result: undefined,
			errorMessage: expect.stringContaining("still exceeds the provider budget"),
		});
	});
});
