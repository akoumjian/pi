import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

// Native sessions own their context; the Pi transcript remains available for other providers.
describe("provider-managed context", () => {
	let h: Harness;
	afterEach(() => h?.cleanup());

	async function setup() {
		h = await createHarness({
			models: [{ id: "native", contextWindow: 4000 }],
			settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 100 } },
			tools: [
				{
					name: "large_result",
					label: "Large result",
					description: "Return an oversized result",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "x".repeat(20_000) }], details: {} }),
				},
			],
		});
		const runtime = h.session.modelRuntime;
		const model = h.getModel();
		const config = runtime.getRegisteredProviderConfig(model.provider)!;
		let snapshot: { used: number; size: number } | undefined;
		runtime.registerProvider(model.provider, {
			...config,
			providerManagedContext: (sessionId, modelId) => {
				expect(sessionId).toBe(h.session.sessionId);
				expect(modelId).toBe(model.id);
				return snapshot;
			},
		});
		return (used: number, size: number) => {
			snapshot = { used, size };
		};
	}

	it("uses occupancy, including zero, never assistant usage totals or a Pi estimate", async () => {
		const update = await setup();
		expect(h.session.getContextUsage()).toEqual({
			providerManaged: true,
			tokens: null,
			contextWindow: 4000,
			percent: null,
		});
		update(0, 1000);
		expect(h.session.getContextUsage()).toMatchObject({ tokens: 0, percent: 0 });
		update(600, 1200);
		expect(h.session.getContextUsage()).toEqual({
			providerManaged: true,
			tokens: 600,
			contextWindow: 1200,
			percent: 50,
		});
		expect(h.session.getSessionStats().tokens.total).toBe(0);
		update(1201, 1200);
		expect(h.session.getContextUsage()?.tokens).toBeNull();
	});

	it("never compacts an oversized incoming prompt, tool result, or next turn", async () => {
		await setup();
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after result"),
			fauxAssistantMessage("next"),
		]);
		await h.session.prompt("a".repeat(20_000));
		await h.session.prompt("continue");
		expect(h.session.messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
		expect(h.getPendingResponseCount()).toBe(0);
		expect(h.eventsOfType("compaction_start")).toHaveLength(0);
		expect(h.settingsManager.getCompactionEnabled()).toBe(true);
	});

	it.each(["error", "length"] as const)("does not omit or replay a provider %s", async (stopReason) => {
		await setup();
		h.setResponses([
			fauxAssistantMessage("partial", {
				stopReason,
				errorMessage: stopReason === "error" ? "prompt is too long" : undefined,
			}),
			fauxAssistantMessage("unwanted"),
		]);
		await h.session.prompt("test");
		expect(h.eventsOfType("compaction_start")).toHaveLength(0);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason });
		expect(h.getPendingResponseCount()).toBe(1);
	});

	it("declines manual compaction with a visible reason even on an empty session", async () => {
		await setup();
		await expect(h.session.compact()).rejects.toThrow("faux manages its own context");
		expect(h.eventsOfType("compaction_end")[0]?.errorMessage).toContain("faux manages its own context");
		expect(h.session.messages).toHaveLength(0);
	});
});
