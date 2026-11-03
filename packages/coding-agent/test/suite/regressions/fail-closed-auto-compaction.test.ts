import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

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

describe("fail-closed automatic compaction", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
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
		const model = harness.getModel();
		harness.sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: Date.now() - 2 });
		const oldAssistant = fauxAssistantMessage("old response", { timestamp: Date.now() - 1 });
		harness.sessionManager.appendMessage({
			...oldAssistant,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...oldAssistant.usage, input: 3000, totalTokens: 3000 },
		});
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("must not run")]);

		await harness.session.prompt("new prompt");

		expect(compactionAttempts).toBe(1);
		expect(harness.faux.state.callCount).toBe(0);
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

	it("does not auto-retry queued follow-up work after post-run compaction fails", async () => {
		let queued = false;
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
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`large completed response:${"x".repeat(8000)}`),
			fauxAssistantMessage("must not auto-run"),
		]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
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
});
