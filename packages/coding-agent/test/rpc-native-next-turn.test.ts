import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// Unlike an interrupted agy session, this local fixture permits a new run after clear.
it.skipIf(!existsSync(cliPath))(
	"RPC clear_queue leaves explicit nextTurn input for the next prepared prompt",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-next-"));
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "next-turn.js"),
			`
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function(pi) {
  let calls = 0;
  pi.registerCommand("aside", { description:"Stage input", handler() {
    pi.sendMessage({customType:"aside",content:"separate input",display:false}, {deliverAs:"nextTurn",triggerTurn:true});
  } });
  pi.registerProvider("queue-fixture", {
    name:"Synthetic", api:"queue-probe", baseUrl:"https://unused.invalid", apiKey:"fixture",
    models:[{id:"fixture", name:"Fixture", reasoning:false, input:["text"], contextWindow:100000, maxTokens:1024,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
    pendingToolContinuation(){return undefined;},
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const output = {role:"assistant", api:model.api, provider:model.provider, model:model.id, timestamp:Date.now(),
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
      if (++calls === 1) {
        pi.sendMessage({customType:"notice",content:"held",display:true}, {triggerTurn:false});
        stream.push({type:"error",reason:"error",error:{...output,stopReason:"error",content:[],errorMessage:"simulated failure"}});
      } else {
        const inputs = context.messages.filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : m.content.map(p => p.text).join(""));
        stream.push({type:"done",reason:"stop",message:{...output,stopReason:"stop",content:[{type:"text",text:JSON.stringify({calls,inputs})}]}});
      }
      return stream;
    }
  });
}
`,
		);
		const client = new RpcClient({
			cliPath,
			cwd: root,
			provider: "queue-fixture",
			model: "fixture",
			args: ["--offline"],
			env: { PI_CODING_AGENT_DIR: agentDir },
		});
		try {
			await client.start();
			await Promise.all([client.waitForIdle(10000), client.prompt("begin")]);
			const held = await client.getState();
			expect(held).toMatchObject({
				queueHeld: true,
				pendingMessageCount: 1,
				pendingNotices: [{ customType: "notice" }],
			});
			expect(await client.prompt("/aside")).toBe("handled");
			expect(await client.getState()).toMatchObject({
				queueHeld: true,
				pendingMessageCount: 1,
				pendingNotices: held.pendingNotices,
			});
			expect(await client.clearQueue()).toEqual({
				steering: [],
				followUp: [],
				discardedNotices: held.pendingNotices,
			});
			expect((await client.getMessages()).some((m) => m.role === "custom")).toBe(false);
			await Promise.all([client.waitForIdle(10000), client.prompt("after clear")]);
			expect(await client.getLastAssistantText()).toBe(
				JSON.stringify({ calls: 2, inputs: ["begin", "after clear", "separate input"] }),
			);
			expect((await client.getMessages()).filter((m) => m.role === "custom")).toMatchObject([
				{ customType: "aside", display: false },
			]);
		} finally {
			await client.stop();
			rmSync(root, { recursive: true, force: true });
		}
	},
	30000,
);
