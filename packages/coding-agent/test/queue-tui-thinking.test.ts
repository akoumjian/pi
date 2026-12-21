// Real CustomEditor and TUI input path: a refused selection must not escape into stdin.

import { tmpdir } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Container, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { createInteractiveTui, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

describe("interactive native queue", () => {
	let h: Harness;
	afterEach(() => h?.cleanup());

	it("lists held notices, hides private content and reports notice-only dequeue without editing user text", async () => {
		initTheme("dark");
		h = await createHarness();
		h.session.agent.queueDelivery = "hold";
		await h.session.sendCustomMessage(
			{ customType: "worker-run", content: "result ready", display: true },
			{ triggerTurn: true },
		);
		await h.session.sendCustomMessage(
			{ customType: "private", content: "do not reveal", display: false },
			{ triggerTurn: false },
		);
		const pendingMessagesContainer = new Container();
		const status: string[] = [];
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			pendingMessagesContainer,
			compactionQueuedMessages: [],
			getAppKeyDisplay: () => "Alt+Up",
			showStatus: (message: string) => status.push(message),
		});
		Object.defineProperty(mode, "session", { value: h.session });
		mode.updatePendingMessagesDisplay();
		const shown = stripAnsi(pendingMessagesContainer.render(160).join("\n"));
		expect(shown).toContain("#0 worker-run (steer): result ready");
		expect(shown).toContain("#1 private (context): [hidden]");
		expect(shown).not.toContain("do not reveal");
		mode.handleDequeue();
		expect(status[0]).toMatch(/Restored 0 user.*Discarded 2 unsent custom/);
		expect(h.session.pendingMessageCount).toBe(0);
	});

	for (const native of [true, false]) {
		it.each(["sync shortcut", "async shortcut", "terminal listener"])(
			`guards the %s extension boundary (native=${native})`,
			async (kind) => {
				initTheme("dark");
				const terminal = new VirtualTerminal(80, 10);
				const ui = createInteractiveTui({
					tuiMode: "regular",
					showHardwareCursor: false,
					logDirectory: tmpdir(),
					terminal,
				});
				const keybindings = KeybindingsManager.create();
				const editor = new CustomEditor(ui, getEditorTheme(), keybindings);
				ui.addChild(editor);
				ui.setFocus(editor);
				const trace: string[] = [];
				const errors: string[] = [];
				const inputs: string[] = [];
				let escapes = 0;
				editor.onEscape = () => {
					escapes++;
				};
				let pending: string | undefined = "call";
				h = await createHarness({
					models: [{ id: "native", reasoning: true }],
					extensionFactories: [
						(api) => {
							const change = () => {
								trace.push("handler");
								api.setThinkingLevel("high");
							};
							if (kind === "terminal listener") {
								api.on("session_start", (_event, ctx) => {
									ctx.ui.onTerminalInput((data) => (data === "a" ? { data: "b" } : undefined));
									ctx.ui.onTerminalInput((data) => {
										inputs.push(`handler:${data}`);
										if (data === "b" || matchesKey(data, "escape")) api.setThinkingLevel("high");
										return undefined;
									});
									ctx.ui.onTerminalInput((data) => {
										inputs.push(`later:${data}`);
										return { consume: data === "x" };
									});
								});
							} else {
								api.registerShortcut("f9", {
									handler:
										kind === "sync shortcut"
											? change
											: async () => {
													change();
												},
								});
							}
						},
					],
					tools: [
						{
							name: "fixture",
							label: "Fixture",
							description: "Synthetic tool",
							parameters: Type.Object({}),
							async execute() {
								if (kind === "terminal listener") {
									terminal.sendInput("a");
									terminal.sendInput("x");
									terminal.sendInput("\x1b");
									mode.rebindExtensionTerminalInputListeners();
									terminal.sendInput("a");
								} else terminal.sendInput("\x1b[20~");
								trace.push("returned");
								await Promise.resolve();
								return { content: [{ type: "text", text: "done" }], details: {} };
							},
						},
					],
				});
				const mode = Object.create(InteractiveMode.prototype) as {
					createExtensionUIContext(): ExtensionUIContext;
					setupExtensionShortcuts(runner: unknown): void;
					rebindExtensionTerminalInputListeners(): void;
				};
				for (const [key, value] of Object.entries({
					ui,
					keybindings,
					defaultEditor: editor,
					session: h.session,
					sessionManager: h.sessionManager,
					settingsManager: h.settingsManager,
					extensionTerminalInputSubscriptions: new Set(),
					showError: (message: string) => errors.push(message),
				})) {
					Object.defineProperty(mode, key, { value });
				}
				await h.session.bindExtensions({ mode: "tui", uiContext: mode.createExtensionUIContext() });
				mode.setupExtensionShortcuts(h.session.extensionRunner);
				const model = h.getModel();
				if (native)
					h.session.modelRuntime.registerProvider(model.provider, {
						...h.session.modelRuntime.getRegisteredProviderConfig(model.provider),
						pendingToolContinuation: () => pending,
					});
				h.session.setThinkingLevel("low");
				h.settingsManager.setModelThinkingLevel(model.provider, model.id, "medium");
				const defaults = h.settingsManager.getDefaultThinkingLevel();
				h.setResponses([
					fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
					() => {
						pending = undefined;
						return fauxAssistantMessage("done");
					},
				]);
				ui.start();
				try {
					await h.session.prompt("begin");
					if (kind === "terminal listener") {
						expect(inputs).toEqual(
							["b", "x", "\x1b", "b"].flatMap((data) => [`handler:${data}`, `later:${data}`]),
						);
						expect(editor.getText()).toBe("bb");
						expect(escapes).toBe(1);
						expect(trace).toEqual(["returned"]);
					} else expect(trace).toEqual(["handler", "returned"]);
					expect(errors).toHaveLength(native ? (kind === "terminal listener" ? 3 : 1) : 0);
					if (native)
						expect(errors[0]).toMatch(
							kind === "terminal listener"
								? /^Terminal input handler error: .*native turn/
								: /^Shortcut handler error: .*native turn/,
						);
					expect(h.session.thinkingLevel).toBe(native ? "low" : "high");
					expect(h.session.model?.id).toBe(model.id);
					expect(h.settingsManager.getDefaultThinkingLevel()).toBe(defaults);
					expect(h.settingsManager.getModelThinkingLevel(model.provider, model.id)).toBe("medium");
					expect(h.session.messages.find((message) => message.role === "toolResult")).toMatchObject({
						isError: false,
					});
				} finally {
					ui.stop();
				}
			},
		);

		it(`Shift+Tab through the real CustomEditor/TUI input path (native=${native})`, async () => {
			initTheme("dark");
			const terminal = new VirtualTerminal(80, 10);
			const ui = createInteractiveTui({
				tuiMode: "regular",
				showHardwareCursor: false,
				logDirectory: tmpdir(),
				terminal,
			});
			const editor = new CustomEditor(ui, getEditorTheme(), KeybindingsManager.create());
			ui.addChild(editor);
			ui.setFocus(editor);
			const outcomes: string[] = [];
			const statuses: string[] = [];
			const overrides: boolean[] = [];
			h = await createHarness({
				models: [{ id: "native", reasoning: true }],
				tools: [
					{
						name: "fixture",
						label: "Fixture",
						description: "Return a synthetic result",
						parameters: Type.Object({}),
						async execute() {
							try {
								terminal.sendInput("\x1b[Z"); // shift+tab -> app.thinking.cycle
								outcomes.push(`handled; thinking=${h.session.thinkingLevel}`);
								const { provider, id } = h.getModel();
								overrides.push(
									update.call(modeLike, provider, id, "high"),
									update.call(modeLike, provider, id),
								);
							} catch (error) {
								outcomes.push(`escaped TUI input handler: ${(error as Error).message}`);
							}
							return { content: [{ type: "text", text: "result" }], details: {} };
						},
					},
				],
			});
			// Bind exactly the handler InteractiveMode registers (interactive-mode.ts: onAction("app.thinking.cycle", () => this.cycleThinkingLevel())).
			const modeLike = {
				session: h.session,
				settingsManager: h.settingsManager,
				showStatus(message: string) {
					statuses.push(message);
				},
				footer: { invalidate() {} },
				updateEditorBorderColor() {},
			};
			const cycle = (InteractiveMode.prototype as unknown as { cycleThinkingLevel(this: unknown): void })
				.cycleThinkingLevel;
			const update = (
				InteractiveMode.prototype as unknown as {
					updateModelThinkingOverride(provider: string, model: string, level?: "high"): boolean;
				}
			).updateModelThinkingOverride;
			editor.onAction("app.thinking.cycle", () => cycle.call(modeLike));
			ui.start();
			try {
				if (native) {
					const model = h.getModel();
					const runtime = h.session.modelRuntime;
					let pending: string | undefined = "call";
					runtime.registerProvider(model.provider, {
						...runtime.getRegisteredProviderConfig(model.provider),
						pendingToolContinuation: () => pending,
					});
					h.setResponses([
						fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
						() => {
							pending = undefined;
							return fauxAssistantMessage("done");
						},
					]);
				} else {
					h.setResponses([
						fauxAssistantMessage(fauxToolCall("fixture", {}, { id: "call" }), { stopReason: "toolUse" }),
						fauxAssistantMessage("done"),
					]);
				}
				h.settingsManager.setModelThinkingLevel(h.getModel().provider, h.getModel().id, "medium");
				h.session.setThinkingLevel("low");
				await h.session.prompt("begin");
				expect(outcomes).toEqual([`handled; thinking=${native ? "low" : "medium"}`]);
				expect(overrides).toEqual([!native, !native]);
				expect(h.settingsManager.getModelThinkingLevel(h.getModel().provider, h.getModel().id)).toBe(
					native ? "medium" : undefined,
				);
				if (native) {
					expect(h.session.thinkingLevel).toBe("low");
					expect(statuses).toHaveLength(3);
					for (const status of statuses) expect(status).toMatch(/native turn/);
				}
			} finally {
				ui.stop();
			}
		});
	}
});
