import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const rpcIo = vi.hoisted(() => ({ outputLines: [] as string[] }));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	registerRawOutputFailureHandler: vi.fn(() => () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => rpcIo.outputLines.push(line),
}));
vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

function outputLines(): Array<Record<string, unknown>> {
	return rpcIo.outputLines
		.flatMap((line) => line.split("\n"))
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createGate(): { entered: Promise<void>; enter(): void; wait: Promise<void>; release(): void } {
	let enter = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	let release = () => {};
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { entered, enter, wait, release };
}

const harnesses: Harness[] = [];
const inputs: PassThrough[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const input of inputs.splice(0)) input.destroy();
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	rpcIo.outputLines = [];
});

async function startRpc(extensionFactories: ExtensionFactory[], responses: ReturnType<typeof fauxAssistantMessage>[]) {
	const harness = await createHarness({ extensionFactories });
	harnesses.push(harness);
	harness.setResponses(responses);
	const input = new PassThrough();
	inputs.push(input);
	const exit = vi.fn();
	const dispose = vi.fn(async () => {});
	const runtimeHost = {
		session: harness.session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose,
		setRebindSession: vi.fn(),
	} as unknown as AgentSessionRuntime;
	void runRpcMode(runtimeHost, { input, exit, signalSource: new EventEmitter() });
	await vi.waitFor(() => expect(outputLines()).toContainEqual({ type: "rpc_ready" }));
	return { harness, input, exit, dispose };
}

describe("RPC prompts deferred during agent_settled", () => {
	it("settles the original promise from the deferred prompt and preserves prompt ordering", async () => {
		const gate = createGate();
		let settledCount = 0;
		const { harness, input, exit, dispose } = await startRpc(
			[
				(pi) => {
					pi.on("agent_settled", async () => {
						settledCount++;
						if (settledCount === 1) {
							gate.enter();
							await gate.wait;
						}
					});
				},
			],
			[fauxAssistantMessage("first"), fauxAssistantMessage("second")],
		);
		const originalPrompt = harness.session.prompt.bind(harness.session);
		let deferredPrompt: Promise<void> | undefined;
		let secondPromptCalls = 0;
		vi.spyOn(harness.session, "prompt").mockImplementation((text, options) => {
			const result = originalPrompt(text, options);
			if (text === "second" && secondPromptCalls++ === 0) deferredPrompt = result;
			return result;
		});

		input.write('{"type":"prompt","id":"p1","message":"first"}\n');
		await gate.entered;
		expect(outputLines().find((line) => line.id === "p1")).toMatchObject({
			success: true,
			data: { disposition: "started" },
		});

		input.write('{"type":"prompt","id":"p2","message":"second"}\n');
		await vi.waitFor(() => expect(deferredPrompt).toBeDefined());
		expect(outputLines().some((line) => line.id === "p2")).toBe(false);
		gate.release();

		await vi.waitFor(() =>
			expect(outputLines().find((line) => line.id === "p2")).toMatchObject({
				success: true,
				data: { disposition: "started" },
			}),
		);
		await vi.waitFor(() => expect(outputLines().filter((line) => line.type === "agent_settled")).toHaveLength(2));
		await expect(deferredPrompt).resolves.toBeUndefined();

		input.end();
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("returns a correlated preflight error, drains command accounting, and honors ctx.shutdown without EOF", async () => {
		const gate = createGate();
		let settledCount = 0;
		const { harness, input, exit, dispose } = await startRpc(
			[
				(pi) => {
					pi.on("agent_settled", async () => {
						settledCount++;
						if (settledCount === 1) {
							gate.enter();
							await gate.wait;
						}
					});
					pi.registerCommand("quit", {
						description: "request graceful shutdown",
						handler: async (_args, ctx) => ctx.shutdown(),
					});
				},
			],
			[fauxAssistantMessage("first")],
		);
		const originalPrompt = harness.session.prompt.bind(harness.session);
		let deferredPrompt: Promise<void> | undefined;
		let secondPromptCalls = 0;
		vi.spyOn(harness.session, "prompt").mockImplementation((text, options) => {
			const result = originalPrompt(text, options);
			if (text === "second" && secondPromptCalls++ === 0) deferredPrompt = result;
			return result;
		});

		input.write('{"type":"prompt","id":"p1","message":"first"}\n');
		await gate.entered;
		const runtime = harness.session.modelRuntime as unknown as {
			hasConfiguredAuth(provider: string): boolean;
			checkAuth(provider: string): Promise<unknown>;
		};
		const hasAuth = vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(false);
		const checkAuth = vi.spyOn(runtime, "checkAuth").mockResolvedValue(undefined);

		input.write('{"type":"prompt","id":"p2","message":"second"}\n');
		await vi.waitFor(() => expect(deferredPrompt).toBeDefined());
		gate.release();
		await vi.waitFor(() =>
			expect(outputLines().find((line) => line.id === "p2")).toMatchObject({
				id: "p2",
				type: "response",
				command: "prompt",
				success: false,
				error: expect.stringContaining("No API key found for faux"),
			}),
		);
		await expect(deferredPrompt).rejects.toThrow("No API key found for faux");
		hasAuth.mockRestore();
		checkAuth.mockRestore();

		input.write('{"type":"prompt","id":"quit","message":"/quit"}\n');
		await vi.waitFor(() =>
			expect(outputLines().find((line) => line.id === "quit")).toMatchObject({
				success: true,
				data: { disposition: "handled" },
			}),
		);
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
		expect(dispose).toHaveBeenCalledOnce();
		expect(input.writableEnded).toBe(false);
	});
});
