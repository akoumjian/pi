# RPC Mode

RPC mode runs Pi as a long-lived subprocess controlled through JSON records on stdin and stdout. Use it for language-independent integrations, process isolation, IDEs, and custom user interfaces.

For an in-process Node.js or Bun integration, prefer the [SDK](sdk.md). For a subprocess-based TypeScript integration, prefer the exported `RpcClient`, which starts Pi, correlates responses, exposes typed command methods, and delivers events to listeners.

| Interface | Process boundary | Control model | Best fit |
|---|---|---|---|
| [SDK](sdk.md) | In process | Direct TypeScript methods and events | Node.js or Bun hosts that want complete API access |
| RPC | Child process | JSONL commands, responses, and events | Other languages, isolated processes, IDEs, or custom clients |

## Start RPC mode

```bash
pi --mode rpc --no-session
```

Normal CLI options still select the working folder, model, tools, resources, and session behavior. Common choices include `--provider`, `--model`, `--name`, `--no-session`, and `--session-dir`. See [Command Line](cli.md) for the complete, version-specific interface; `pi --help` is authoritative for the installed version.

RPC mode rejects `@file` prompt arguments. Send prompts through the [`prompt`](rpc-commands.md#prompt) command instead.

## Protocol records

The protocol has six record families:

| Direction | Record | Purpose |
|---|---|---|
| stdin | Command | Ask Pi to prompt, inspect state, change configuration, or manage the session |
| stdout | `response` | Report whether one command succeeded and return any command data |
| stdout | Session event | Stream run, message, tool, queue, compaction, and retry activity |
| stdout | `rpc_ready` | Announce that startup completed and ordinary commands are accepted |
| Both | Extension UI record | Forward supported extension interactions between Pi and the client |
| Both | Extension host record | Carry bounded application requests from extensions to the embedding host |

See [RPC Commands](rpc-commands.md), [JSON Event Stream](json.md), [RPC Extension UI](rpc-extension-ui.md), and [Extension Host Request Protocol](#extension-host-request-protocol) for the canonical record definitions.

### Correlate commands and responses

Every command accepts an optional string `id`. A matching response repeats it:

```json
{"id":"req-1","type":"get_state"}
{"id":"req-1","type":"response","command":"get_state","success":true,"data":{"...":"..."}}
```

Use unique IDs whenever more than one command can be outstanding. Command handling is asynchronous, so clients should correlate by ID rather than response order.

Session events generally have no command ID because they describe session activity. `bash_execution_update` is the exception: when the originating [`bash`](rpc-commands.md#bash) command has an ID, its output events repeat that ID.

An `extension_ui_response` uses the ID supplied by its `extension_ui_request`. It does not produce a normal command response. An `extension_host_response` likewise uses the UUID supplied by its `extension_host_request` and resolves or rejects that extension request.

## Framing

RPC uses strict JSONL framing. Write one complete JSON object per record and terminate it with LF (`\n`). Read stdout as a byte or UTF-8 stream and split records only on LF. Strip an optional preceding carriage return to accept CRLF input.

Do not use a generic line reader that treats Unicode line or paragraph separators as record boundaries. In particular, Node.js `readline` also splits on `U+2028` and `U+2029`, which are valid inside JSON strings.

Read stdout continuously. Pi honors stdout backpressure, but a client that stops reading can stall the process. Honor stdin backpressure when writing commands. Stdout is reserved for protocol records; diagnostics and application logging go to stderr.

## RPC lifecycle and readiness

RPC mode has four lifecycle states: `STARTING → READY → CLOSING → CLOSED`.

During `STARTING`, Pi processes only correlated `extension_host_response` and `extension_ui_response` records needed by asynchronous extension `session_start` handlers. Every ordinary command received before readiness gets exactly one correlated failure with `RPC session is not ready`; it is never buffered or executed later. After extension binding and all `session_start` handlers complete, Pi emits exactly one strict readiness record:

```json
{"type":"rpc_ready"}
```

`RpcClient.start()` waits for that exact record rather than sleeping for a fixed interval. Extension host requests continue to dispatch while it waits. Startup rejects if the process exits, stdout ends, the transport fails, or `stop()` begins before readiness.

In `READY`, ordinary commands dispatch concurrently. This keeps state queries, abort commands, and reentrant host callbacks responsive while another command is long-running.

EOF, explicit stop, signal, or RPC stdout/stderr channel loss transitions immediately to `CLOSING`, revokes host and UI requests, detaches input, discards unread work, and joins one idempotent runtime-disposal path. No ordinary command is admitted after closing begins, including commands received during startup. In-flight commands may be interrupted; callers that need completion must keep stdin open and wait for their correlated response. A broken RPC output channel suppresses further stdout/stderr writes and exits nonzero when it initiated closing. `session_shutdown` gets one cleanup opportunity, tracked detached children are terminated before exit, and a signal received during cleanup supplies the final signal exit status without starting a second cleanup.

Extension `ctx.shutdown()` remains graceful rather than cancellation-first. During startup, Pi completes extension binding, emits no readiness record, and then shuts down. After readiness, Pi waits until every active RPC command has completed its response and the agent is idle, then joins the same cleanup path.

## Extension host request protocol

RPC-mode extensions can make bounded, service-neutral requests to the embedding host with `pi.requestHost()`. This is separate from extension UI: it carries application data, has correlated success/failure responses, and is unavailable outside RPC mode.

Extension to host (stdout):

```json
{"type":"extension_host_request","id":"550e8400-e29b-41d4-a716-446655440000","service":"example.lookup","payload":{"key":"value"}}
```

Host to extension (stdin), success:

```json
{"type":"extension_host_response","id":"550e8400-e29b-41d4-a716-446655440000","success":true,"data":{"found":true}}
```

Host to extension (stdin), failure:

```json
{"type":"extension_host_response","id":"550e8400-e29b-41d4-a716-446655440000","success":false,"error":"lookup failed"}
```

The request contract is intentionally narrow:

- Service names must match `^[a-z][a-z0-9._-]{0,127}$`.
- Correlation IDs are UUIDs and cannot exceed 128 bytes. Request and response envelopes are strict: required fields must be present, field types and literals must match exactly, and additional properties are rejected without coercion.
- `payload` and successful response `data` must be bounded JSON-compatible values. Validation is iterative and limited to 64 levels and 65,536 visited values; cycles, sparse arrays, accessors, symbol keys, exotic prototypes, proxies, non-finite numbers, and unsupported JavaScript values are rejected.
- Each serialized request or response line is limited to 256 KiB.
- An RPC process can have at most 16 pending extension host requests.
- Extension requests default to a 30-second timeout. A caller can select a positive integer timeout up to 120 seconds and can provide an `AbortSignal`.
- Failure text is limited to 2 KiB.
- Unknown and late responses do not affect another request. A duplicate active request ID is a protocol error: the original handler is aborted and retired, exactly one failure is emitted for that ID, and its later completion is suppressed.
- A malformed matched response rejects only its corresponding extension promise. A deeply nested response cannot terminate the RPC input loop.
- Pending requests are rejected when the RPC transport closes. Child stdout EOF is a terminal transport boundary even if the child has not emitted `exit` yet.
- Shared acyclic object references are accepted and serialize as ordinary duplicated JSON values; actual cycles are rejected.

`RpcClient` dispatches requests by exact service name:

```typescript
const client = new RpcClient({
  hostRequestHandlers: {
    "example.lookup": async (payload, { signal }) => {
      signal.throwIfAborted();
      const { key } = payload as { key: string };
      return { found: key === "value" };
    },
  },
});
```

Handler results must be JSON-compatible. Missing handlers, thrown errors, invalid results, oversized results, malformed requests, duplicate IDs, and request-limit failures become fixed, bounded categories. Raw handler exceptions, provider bodies, and other thrown text are never returned to the guest. Handler signals are aborted when the child process exits, stdout reaches EOF, or the client stops.

`RpcClient.stop()` first rejects a pending readiness wait, revokes active handler authority, and writes bounded host-request cancellation failures while child stdin is still writable. It then closes stdin so Pi immediately enters `CLOSING`, runs the single `session_shutdown`/runtime-disposal path, and interrupts in-flight commands. If the child does not exit within five seconds, the client sends `SIGTERM`; after one more second it sends `SIGKILL`. TERM/KILL are client-side containment fallbacks only; the stop promise still waits for the actual child `exit` event after `SIGKILL`, and a child `error` event alone does not prove exit.

## Prompt lifecycle

A successful `prompt` response means the prompt was accepted, queued, or handled. It does not mean model work completed:

```json
{"id":"req-2","type":"prompt","message":"Review this repository"}
{"id":"req-2","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
```

`data.disposition` reports what happened to the prompt. If it is `"handled"`, no run started for this prompt, so don't wait for `agent_settled`. See [RPC Commands](rpc-commands.md#prompt) for all values.

Continue consuming [events](json.md) after that response. `agent_end` marks the end of one low-level agent run, but retries, overflow recovery, compaction, steering, or follow-up work can still follow. Wait for `agent_settled` when the client needs to know Pi will not continue automatically.

Subscribe before sending a prompt to avoid missing a fast completion. `RpcClient.promptAndWait()` does this internally. If using separate `RpcClient` calls, install the event listener before `prompt()` and call `waitForIdle()` only while a run is active.

## Errors

A failed command returns one response with `success: false`:

```json
{"id":"req-3","type":"response","command":"set_model","success":false,"error":"Model not found: invalid/model"}
```

Malformed JSON produces a parse response without a request ID:

```json
{"type":"response","command":"parse","success":false,"error":"Failed to parse command: Unexpected token..."}
```

A success response only covers command handling. Provider failures and aborts after a prompt is accepted appear in the message and event stream.

Clients must also handle child-process startup failures, unexpected exits, stderr diagnostics, cancellation, and their own deadlines. Do not parse stderr as protocol data.

## Shutdown

Close the child's stdin to request an orderly shutdown. Pi immediately enters `CLOSING`, revokes outstanding host and UI requests, disposes the active runtime once, and exits. In-flight commands may be interrupted. Clients should still handle process signals and unexpected exits.

An extension can also request graceful shutdown through its extension context. Pi waits for active command responses and, when a run is active, for `agent_settled` before disposing the runtime.

## Minimal client

This Python example uses a binary pipe reader, which splits on LF without treating Unicode separators as protocol boundaries:

```python
import json
import subprocess

process = subprocess.Popen(
    ["pi", "--mode", "rpc", "--no-session"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
)

assert process.stdin is not None
assert process.stdout is not None

while line := process.stdout.readline():
    record = json.loads(line)
    if record == {"type": "rpc_ready"}:
        break
else:
    raise RuntimeError("Pi exited before RPC readiness")

command = {"id": "prompt-1", "type": "prompt", "message": "Hello"}
process.stdin.write(json.dumps(command).encode("utf-8") + b"\n")
process.stdin.flush()

while line := process.stdout.readline():
    record = json.loads(line)
    if record.get("type") == "message_update":
        update = record["assistantMessageEvent"]
        if update["type"] == "text_delta":
            print(update["delta"], end="", flush=True)
    elif record.get("type") == "agent_settled":
        print()
        break

process.stdin.close()
process.wait()
```

For maintained TypeScript clients, use the checked [RPC client example](../examples/rpc-client.ts). It requires a built Pi CLI because the repository example points to `dist/cli.js`.

## Reference

- [RPC Commands](rpc-commands.md): every stdin command and response
- [JSON Event Stream](json.md): shared stdout session events and streaming reconstruction
- [RPC Extension UI](rpc-extension-ui.md): dialogs, notifications, responses, and limitations
- [Extension Host Request Protocol](#extension-host-request-protocol): bounded extension-to-host application requests
- [Message Types](message-types.md): messages and content blocks used by responses and events
- [Session File Format](session-format.md): entries returned by session commands
- [`rpc-types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/modes/rpc/rpc-types.ts): exported TypeScript protocol definitions
- [`RpcClient`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/modes/rpc/rpc-client.ts): subprocess client implementation

## Moved reference anchors

The detailed references formerly on this page now have dedicated pages. These anchors preserve existing links.

<a id="prompt"></a>
<a id="steer"></a>
<a id="follow_up"></a>
<a id="abort"></a>
<a id="clear_queue"></a>
<a id="new_session"></a>
<a id="get_state"></a>
<a id="get_messages"></a>
<a id="set_model"></a>
<a id="cycle_model"></a>
<a id="get_available_models"></a>
<a id="set_thinking_level"></a>
<a id="cycle_thinking_level"></a>
<a id="get_available_thinking_levels"></a>
<a id="set_steering_mode"></a>
<a id="set_follow_up_mode"></a>
<a id="compact"></a>
<a id="set_auto_compaction"></a>
<a id="set_auto_retry"></a>
<a id="abort_retry"></a>
<a id="bash"></a>
<a id="abort_bash"></a>
<a id="get_session_stats"></a>
<a id="export_html"></a>
<a id="switch_session"></a>
<a id="fork"></a>
<a id="clone"></a>
<a id="get_fork_messages"></a>
<a id="get_entries"></a>
<a id="get_tree"></a>
<a id="get_last_assistant_text"></a>
<a id="set_session_name"></a>
<a id="get_commands"></a>

Command details moved to [RPC Commands](rpc-commands.md).

<a id="message_update-streaming"></a>
<a id="bash_execution_update"></a>
<a id="compaction_start--compaction_end"></a>
<a id="summarization_retry_scheduled--summarization_retry_attempt_start--summarization_retry_finished"></a>

Event details moved to [JSON Event Stream](json.md).

<a id="extension-ui-protocol"></a>

Extension interaction details moved to [RPC Extension UI](rpc-extension-ui.md).
