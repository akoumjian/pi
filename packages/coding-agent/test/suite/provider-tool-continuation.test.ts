import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("provider tool continuation delivery", () => {
	let h: Harness;
	afterEach(() => h?.cleanup());

	async function setup(onTool: () => Promise<void>) {
		h = await createHarness({
			models: [{ id: "native" }, { id: "other" }],
			tools: [
				{
					name: "fixture",
					label: "Fixture",
					description: "Return a synthetic result",
					parameters: Type.Object({}),
					async execute() {
						await onTool();
						return { content: [{ type: "text", text: "result" }], details: {} };
					},
				},
			],
		});
		const model = h.getModel();
		const runtime = h.session.modelRuntime;
		let pending: string | undefined;
		runtime.registerProvider(model.provider, {
			...runtime.getRegisteredProviderConfig(model.provider),
			pendingToolContinuation(sessionId, modelId) {
				expect(sessionId).toBe(h.session.sessionId);
				expect(modelId).toBe(model.id);
				return pending;
			},
		});
		return (id?: string) => {
			pending = id;
		};
	}

	it("holds both steering polls, including input queued before tool dispatch, until a terminal segment", async () => {
		const setPending = await setup(async () => {
			await h.session.sendCustomMessage(
				{ customType: "note", content: "context", display: false },
				{ triggerTurn: false },
			);
			await h.session.followUp("follow-up");
			await h.session.steer("second");
		});
		const seen: string[][] = [];
		h.setResponses([
			async () => {
				await h.session.steer("first");
				setPending("call");
				return fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" });
			},
			(context) => {
				expect(h.session.getSteeringMessages()).toEqual(["first", "second"]);
				expect(h.session.getFollowUpMessages()).toEqual(["follow-up"]);
				expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "call" });
				setPending();
				return fauxAssistantMessage("finished");
			},
			...["one", "two", "three"].map((text) => (context: { messages: readonly { role: string }[] }) => {
				seen.push(context.messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage(text);
			}),
		]);
		await h.session.prompt("begin");
		expect(seen).toEqual([
			["begin", "first"],
			["begin", "first", "context", "follow-up"],
			["begin", "first", "context", "follow-up", "second"],
		]);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.messages.filter((message) => message.role === "custom")).toMatchObject([
			{ display: false, content: "context" },
		]);
	});

	it("does not continue a failed response or release held input into a different model", async () => {
		const setPending = await setup(async () => {
			await h.session.steer("private");
			await expect(h.session.setModel(h.getModel("other")!)).rejects.toThrow(/native turn/);
		});
		setPending("call");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture failure" }),
			fauxAssistantMessage("never"),
		]);
		await h.session.prompt("begin");
		expect(h.getPendingResponseCount()).toBe(1);
		expect(h.session.getSteeringMessages()).toEqual(["private"]);
		await h.session.setModel(h.getModel("other")!);
		await expect(h.session.prompt("another")).rejects.toThrow(/Undelivered input/);
		expect(h.session.clearQueue().steering).toEqual(["private"]);
	});

	it("holds queued input if the provider registration changes under the same model ID", async () => {
		const setPending = await setup(async () => {
			await h.session.sendCustomMessage(
				{ customType: "notice", content: "unsent", display: false },
				{ triggerTurn: true },
			);
			const provider = h.getModel().provider;
			const runtime = h.session.modelRuntime;
			runtime.registerProvider(provider, {
				...runtime.getRegisteredProviderConfig(provider),
				pendingToolContinuation: () => undefined,
			});
		});
		setPending("call");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("never"),
		]);
		await h.session.prompt("begin");
		expect(h.getPendingResponseCount()).toBe(1);
		expect(h.session.pendingMessageCount).toBe(1);
		expect(h.session.agent.getQueuedInput()).toMatchObject([{ role: "custom", content: "unsent", display: false }]);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(h.eventsOfType("queue_update").at(-1)?.pendingInputCount).toBe(1);
	});

	it("keeps late completions in receipt order without dispatch, acknowledgement or hidden-content leaks", async () => {
		const setPending = await setup(async () => {
			await h.session.steer("held");
			void h.session.abort();
		});
		setPending("call");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("never"),
		]);
		await h.session.prompt("begin");
		const before = h.getPendingResponseCount();
		const receipt = { deliveryId: "worker-receipt" };
		await h.session.sendCustomMessage(
			{ customType: "worker-run", content: "done", display: true, details: receipt },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		await h.session.sendCustomMessage(
			{ customType: "private", content: "hidden text", details: { secret: "hidden detail" }, display: false },
			{ triggerTurn: false },
		);
		await h.session.sendCustomMessage(
			{ customType: "async-shell", content: "late", display: true },
			{ triggerTurn: true },
		);
		expect(h.session.pendingMessageCount).toBe(4);
		expect(h.getPendingResponseCount()).toBe(before);
		expect(h.session.agent.getQueuedInput()[1]).toMatchObject({ details: receipt });
		expect(h.session.messages.some((m) => m.role === "custom")).toBe(false);
		const preview = h.session.getPendingNotices();
		expect(preview).toMatchObject([
			{ receipt: 1, delivery: "followUp", text: "done" },
			{ receipt: 2, delivery: "context", display: false },
			{ receipt: 3, delivery: "steer", text: "late" },
		]);
		const update = h.eventsOfType("queue_update").at(-1);
		expect(update).toMatchObject({ pendingInputCount: 4, queueHeld: true, pendingNotices: preview });
		const cleared = h.session.clearQueue();
		expect(cleared).toEqual({ steering: ["held"], followUp: [], discardedNotices: preview });
		expect(JSON.stringify([update, cleared])).not.toContain("hidden");
		expect(h.eventsOfType("queue_update").at(-1)?.discardedInputCount).toBe(4);
		expect(h.session.pendingMessageCount).toBe(0);
	});

	for (const native of [true, false])
		it(`retry and before-settle semantics on failure (native=${native})`, async () => {
			let beforeSettle = 0;
			h = await createHarness({
				settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
				extensionFactories: [
					(api) => {
						api.on("agent_before_settle", () => {
							beforeSettle++;
						});
					},
				],
			});
			const provider = h.getModel().provider;
			if (native)
				h.session.modelRuntime.registerProvider(provider, {
					...h.session.modelRuntime.getRegisteredProviderConfig(provider),
					pendingToolContinuation: () => undefined,
				});
			h.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
				fauxAssistantMessage("retry"),
			]);
			await h.session.prompt("begin");
			expect(h.getPendingResponseCount()).toBe(native ? 1 : 0);
			expect(beforeSettle).toBe(native ? 0 : 1);
			expect(h.eventsOfType("agent_settled")).toHaveLength(1);
		});

	it("keeps explicit nextTurn outside the interrupted FIFO across clear and a model change", async () => {
		const setPending = await setup(async () => {
			await h.session.steer("held user input");
			void h.session.abort();
		});
		setPending("call");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("interrupted"),
		]);
		await h.session.prompt("begin");
		setPending();
		expect(h.session.agent.queueDelivery).toBe("hold");
		const calls = h.faux.state.callCount;
		await h.session.sendCustomMessage(
			{ customType: "aside", content: "separate input", display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		expect(h.faux.state.callCount).toBe(calls);
		expect(h.session.pendingMessageCount).toBe(1);
		expect(h.session.getPendingNotices()).toEqual([]);
		expect(h.session.agent.getQueuedInput().map(getMessageText)).toEqual(["held user input"]);
		expect(h.session.clearQueue()).toEqual({ steering: ["held user input"], followUp: [] });
		expect(h.eventsOfType("queue_update").at(-1)?.discardedInputCount).toBe(1);
		// This faux provider accepts new prompts; clearing does not restore a poisoned native session.
		await h.session.setModel(h.getModel("other")!);
		const requests: string[][] = [];
		h.setResponses(
			["first", "second"].map((answer) => (context: { messages: readonly { role: string }[] }) => {
				requests.push(context.messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage(answer);
			}),
		);
		await h.session.prompt("after clear");
		await h.session.prompt("another");
		expect(requests).toEqual([
			["begin", "after clear", "separate input"],
			["begin", "after clear", "separate input", "another"],
		]);
		expect(h.session.messages.filter((m) => m.role === "custom")).toMatchObject([
			{ customType: "aside", display: false, content: "separate input" },
		]);
	});

	it("reports discarded input to API listeners on direct reset", async () => {
		h = await createHarness();
		h.session.agent.queueDelivery = "hold";
		await h.session.sendCustomMessage(
			{ customType: "worker-run", content: "notice", display: true },
			{ triggerTurn: true },
		);
		h.session.agent.reset();
		expect(h.eventsOfType("queue_update").at(-1)?.discardedInputCount).toBe(1);
		expect(h.session.pendingMessageCount).toBe(0);
		expect(h.session.agent.queueDelivery).toBe("normal");
	});

	it("refuses a stale continuation ID without dispatching the next request", async () => {
		const setPending = await setup(async () => {
			await h.session.steer("private");
		});
		setPending("earlier");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "current" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("never"),
		]);
		await h.session.prompt("begin");
		expect(h.getPendingResponseCount()).toBe(1);
		expect(h.session.getSteeringMessages()).toEqual(["private"]);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});
});
