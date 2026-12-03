# openclaw-x-langfuse-plugin

Correlate [OpenClaw](https://openclaw.ai) hooks and diagnostics in
[Langfuse](https://langfuse.com).

The plugin registers a background service that subscribes to OpenClaw's internal
diagnostics bus and reconstructs each turn as a **nested Langfuse trace**: one
root per turn (grouped by the W3C trace id OpenClaw stamps on every event), with
a child observation for every model call, tool call, and retrieval step in it.
Traces are tagged with the OpenClaw session id so a conversation's turns group
together in Langfuse's Sessions view.

Crucially, **tool calls and RAG/retrieval steps appear as their own
observations** (`tool` and `retriever` types) nested under the run — so you can
see the retrieval that fed a generation instead of the context just appearing in
the next prompt out of nowhere.

Built on the Langfuse **v5 SDK** (OpenTelemetry-based), so traces appear in
Langfuse's new observations-first ("fast") UI. The Langfuse `SpanProcessor` runs
on a dedicated, isolated OTel `TracerProvider` (`setLangfuseTracerProvider`) so
it never touches the global OpenTelemetry state OpenClaw's bundled
`diagnostics-otel` service owns.

It subscribes via the public `onInternalDiagnosticEvent` SDK export. (The
`ctx.internalDiagnostics.onEvent` capability is privileged — the runtime injects
it only for the bundled `diagnostics-otel`/`diagnostics-prometheus` services, so
third-party plugins never receive it.) The public listener delivers the
`run.*`, `model.usage`, `tool.execution.*`, `context.assembled`, and
`model.call.error` event bodies this bridge maps (minus private message content
— see below).

## Key differences from the original version

This version uses OpenClaw hooks instead of directly reading and writing
session or trajectory files. This provides several benefits:

- Traces are built directly from runtime events, reducing the risk of losing
  traces because of file rotation, truncation, or read timing.
- Sandbox and subagent context and relationships can be captured.
- Tool inputs and outputs are captured across the entire run, instead of being
  limited to the first 50 tool interactions in the same session.
- High-confidence PII is detected and redacted locally before captured content
  is exported.
- Additional metadata—including `agentId`, `chatId`, `senderId`, `runId`,
  `callId`, `toolCallId`, and channel—is included for easier filtering and
  investigation in Langfuse.

## Install

Requires OpenClaw `2026.8.1` or later.

```bash
openclaw plugins install openclaw-x-langfuse-plugin
```

OpenClaw resolves through ClawHub first and falls back to npm. For local
development, install from a path with `--link`:

```bash
openclaw plugins install ./openclaw-x-langfuse-plugin --link
```

## Configure

Enable the plugin and provide Langfuse credentials in `openclaw.json`:

```json
{
  "plugins": {
    "allow": ["langfuse-bridge"],
    "entries": {
      "langfuse-bridge": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true
        },
        "config": {
          "publicKey": "pk-lf-...",
          "secretKey": "sk-lf-...",
          "baseUrl": "https://cloud.langfuse.com",
          "piiFiltering": true
        }
      }
    }
  }
}
```

Credentials may also be supplied via environment variables, which take effect
when the corresponding config field is absent:

| Config field | Environment fallback   | Default                        |
| ------------ | ---------------------- | ------------------------------ |
| `publicKey`  | `LANGFUSE_PUBLIC_KEY`  | —                              |
| `secretKey`  | `LANGFUSE_SECRET_KEY`  | —                              |
| `baseUrl`    | `LANGFUSE_BASE_URL`    | `https://cloud.langfuse.com`   |

Raw agent/generation I/O is available only when
`plugins.entries.langfuse-bridge.hooks.allowConversationAccess` is explicitly
`true`. Without it, the plugin still starts, tool hooks still capture tool I/O,
and subagent lifecycle relationships remain available; OpenClaw diagnostic
events continue to provide trace structure, usage, cost, timing, and status.

Content capture can be constrained independently:

| Config field                  | Default | Effect |
| ----------------------------- | ------- | ------ |
| `traceLayout`                 | `timeline` | Create one compact generation per model call, interleaved with tools. Set to `legacy` for the previous run-wide generation. |
| `captureConversationContent`  | `true`  | Capture agent and generation prompt/response content. |
| `captureToolContent`          | `true`  | Capture tool arguments and results. |
| `captureSystemPrompt`         | `false` | Capture the full system prompt on the first generation. |
| `captureHistoryMessages`      | `false` | Capture the full pre-run conversation history on the first generation. This can include historical user messages. |
| `captureToolDefinitions`      | `false` | Capture model-visible tool definitions and schemas on the first generation. This is separate from `captureToolContent`. |
| `captureDetachedCalls`        | `false` | Export detached hookless model calls and orphan usage without session/turn context (e.g. Memory Dreaming or other `simple-completion` calls). |
| `captureHeartbeat`            | `true`  | Capture heartbeat-triggered agent turns. Set to `false` to exclude heartbeat runs. |
| `captureCron`                 | `true`  | Capture cron-triggered agent turns. Set to `false` to exclude scheduled cron runs. |
| `piiFiltering`                | `true`  | Locally redact high-confidence PII before captured content is exported. Set to `false` to disable. |
| `maxContentBytes`             | `64000` | Maximum sanitized bytes per input/output field. |

Then restart the gateway:

```bash
openclaw gateway restart
```

If `publicKey`/`secretKey` are missing, the service logs a warning and does not
start — it never blocks the gateway.

### Background and detached events

- **Utility & detached completions (`captureDetachedCalls`, default `false`)**:
  OpenClaw runs internal one-shot completions (utility tasks like
  `session-observer`/`conversation-label`, Memory Dreaming diary/consolidation
  via `subagent.complete`, and other `simple-completion` helpers) with
  conversation hooks suppressed and without session/channel turn context. On a
  stock Gateway these events can only produce blank metadata/usage traces, so
  the bridge excludes them by default regardless of which model they use.
  Ordinary conversation turns using the same model still export normally. Set
  `captureDetachedCalls: true` if you want raw usage/cost observations for
  non-utility detached calls.
- **Heartbeat & Cron (`captureHeartbeat` / `captureCron`, default `true`)**:
  Heartbeat and cron runs execute full agent turns and can consume significant
  tokens, so both are captured by default. Set either option to `false` to
  exclude those runs (including their model calls, hooks, and usage) from
  Langfuse.

## What gets sent

Each OpenClaw run becomes an `agent` observation, named after the channel, with
`session.id` set to the OpenClaw session id so a conversation's turns group in
the Sessions view. `runId` is the observation identity; a shared W3C `traceId`
is correlation context and may contain a main run, continuations, and multiple
subagent runs. Different runs are never collapsed merely because they share a
trace id.

- **Turn root** (`agent`) — anchored by `run.started`/`run.completed`, with
  `agentId`, `chatId`, and `senderId` metadata when available, plus `outcome`
  and `durationMs`. Its trace-level input/output mirror the turn's
  prompt from `before_agent_run` and final response from `agent_end` or
  `before_agent_finalize`. (OpenClaw's per-event span parents are inconsistent
  — `model.usage` hangs off the harness span while tools hang off the run span —
  so children are attached directly to this one root rather than reconstructing
  that internal chain.)
- **Subagent** (`agent`) — correlated from `subagent_spawned`/`subagent_ended`
  by child `runId` and `childSessionKey`. Its delegated task and final answer
  come from the child's own conversation hooks. When the parent observation is
  still open, the child is nested beneath it; otherwise it remains an
  independently correct observation with requester/parent metadata. A child
  never rewrites the initiating trace's input/output.
- **Generation** — in the default `timeline` layout, one observation per
  `model_call_started`/`model_call_ended` pair. Generations use compact
  incremental I/O reconstructed from the current-turn transcript: the first
  call receives the user prompt, later calls receive only new tool results,
  and assistant thinking/text/tool requests stay on the call that produced
  them. Full system prompts, history, and tool schemas are summarized once on
  the run metadata instead of repeated on every call. When their capture settings
  are enabled, the sanitized values are also attached to the first generation's
  metadata. `model.usage` supplies
  aggregate turn usage and `costDetails.totalCost` without duplicating cost
  across calls. Set `traceLayout` to `legacy` to retain one observation per
  `llm_input`/`llm_output` hook pair.
- **Tool / Retriever** — one observation per `tool.execution.*`, named after the
  tool. Retrieval/search tools (vector search, RAG, grep, web fetch, memory
  recall, …) are classified as Langfuse `retriever` observations; everything else
  is a `tool`. Carries `toolSource`, `paramsSummary`, duration, and — when
  recoverable — arguments from `before_tool_call` and result/error from
  `after_tool_call` as input/output. Calls are paired by `toolCallId`, including
  parallel and out-of-order delivery.
- **Context** — `context.assembled` becomes a short span with message/prompt
  size metadata.
- **Errors** — `model.call.error` becomes an ERROR observation with the failure
  category/kind.

Raw hook content is sanitized before export: credential/token/header fields are
redacted, images/base64/binary are omitted, and each input/output is size
bounded. With `piiFiltering` enabled by default, the same local synchronous pass
also redacts email addresses, Taiwan mobile numbers, Luhn-valid payment card numbers,
checksum-valid Taiwan national IDs, and values stored under explicit PII field
names (for example `email`, `phoneNumber`, `fullName`, and `streetAddress`). It
does not attempt model-based detection of names or addresses embedded in free
text. Hook handlers never log full content or mutate OpenClaw payloads.

If a content hook is unavailable, the observation is still forwarded with
empty I/O; the bridge never reads session or trajectory files.

### Robustness

OpenClaw delivers hooks and `tool.execution.*` events asynchronously
(they're queued and can be dropped under heavy load), while `run.*` and
`model.usage` are synchronous — so `run.completed` reaches the bridge *before*
its own tool events, and `model.usage` arrives *after* it. The engine handles
this with `traceId`, `runId`, `callId`, `toolCallId`, `sessionId`, and `sessionKey`
indexes. A terminal event received before its start/hook enriches the same
observation rather than creating a duplicate, and an idle reaper closes any
observation orphaned by a dropped terminal event. Trace-only usage events are
attached only when session/span context identifies one run unambiguously;
ambiguous usage remains standalone instead of contaminating another run.

## How it works

```js
import { onInternalDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { startObservation, setLangfuseTracerProvider } from "@langfuse/tracing";
import { createTraceEngine } from "./tracer.js";

let engine;
api.on("model_call_started", (event, ctx) =>
  engine?.handleHook("model_call_started", event, ctx));
api.on("model_call_ended", (event, ctx) =>
  engine?.handleHook("model_call_ended", event, ctx));
api.on("before_tool_call", (event, ctx) =>
  engine?.handleHook("before_tool_call", event, ctx));
api.on("after_tool_call", (event, ctx) =>
  engine?.handleHook("after_tool_call", event, ctx));
api.on("subagent_spawned", (event, ctx) =>
  engine?.handleHook("subagent_spawned", event, ctx));
api.on("subagent_ended", (event, ctx) =>
  engine?.handleHook("subagent_ended", event, ctx));
// Conversation hooks are registered the same way when access is allowed.

api.registerService({
  id: "langfuse-bridge",
  start(ctx) {
    // Isolated OTel pipeline -> never touches OpenClaw's global tracer provider.
    const provider = new NodeTracerProvider({
      spanProcessors: [new LangfuseSpanProcessor({ publicKey, secretKey, baseUrl })],
    });
    setLangfuseTracerProvider(provider);

    // The engine uses runId as the turn identity and W3C trace context only
    // for correlation, then attaches model.usage /
    // tool.execution.* / context.assembled as children of that turn root.
    engine = createTraceEngine({ startObservation });
    const unsubscribe = onInternalDiagnosticEvent((evt) => engine.handle(evt));
    setInterval(() => engine.sweep(), 60_000).unref(); // reap orphans
  },
});
```

## License

MIT
