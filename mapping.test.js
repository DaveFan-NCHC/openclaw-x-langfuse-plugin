import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compact,
  classifyToolType,
  usageDetails,
  toolAttributes,
  runAttributes,
  contextSummary,
  errorAttributes,
  sanitizeContent,
  lastAssistantText,
  normalizeTimelineMessage,
  timelinePhases,
} from "./mapping.js";

test("compact drops undefined and null", () => {
  assert.deepEqual(compact({ a: 1, b: undefined, c: null, d: 0, e: "" }), {
    a: 1,
    d: 0,
    e: "",
  });
});

test("classifyToolType: retrieval/search tools become retriever", () => {
  for (const name of [
    "vector_search",
    "rag",
    "semantic_lookup",
    "knowledge_base",
    "web_fetch",
    "grep",
    "memory_recall",
  ]) {
    assert.equal(classifyToolType(name), "retriever", name);
  }
  for (const name of ["edit", "bash", "write_file", "send_message", undefined]) {
    assert.equal(classifyToolType(name), "tool", String(name));
  }
});

test("usageDetails maps OpenClaw usage to snake_case, dropping empties", () => {
  assert.deepEqual(
    usageDetails({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 }),
    { input: 10, output: 5, cache_read: 2, cache_write: 1, total: 18 },
  );
  assert.deepEqual(usageDetails({ input: 3 }), { input: 3 });
  assert.deepEqual(usageDetails(), {});
});

test("toolAttributes carries source/owner/paramsSummary", () => {
  const attrs = toolAttributes({
    toolSource: "mcp",
    toolOwner: "my-server",
    toolCallId: "tc1",
    paramsSummary: { kind: "object" },
  });
  assert.equal(attrs.metadata.toolSource, "mcp");
  assert.deepEqual(attrs.metadata.paramsSummary, { kind: "object" });
});

test("runAttributes carries OpenClaw agent and conversation identities", () => {
  assert.deepEqual(
    runAttributes({
      runId: "r1",
      agentId: "main",
      chatId: "chat-1",
      senderId: "sender-1",
    }).metadata,
    {
      runId: "r1",
      agentId: "main",
      chatId: "chat-1",
      senderId: "sender-1",
    },
  );
});

test("contextSummary formats present size fields and skips missing ones", () => {
  assert.equal(
    contextSummary({ messageCount: 5, promptChars: 64, systemPromptChars: 30753, contextTokenBudget: 1048576 }),
    "messages=5 · promptChars=64 · systemPromptChars=30753 · tokenBudget=1048576",
  );
  assert.equal(contextSummary({ messageCount: 0 }), "messages=0");
  assert.equal(contextSummary({}), undefined);
});

test("errorAttributes sets ERROR level + status from category/kind/denied", () => {
  assert.equal(errorAttributes({ errorCategory: "timeout" }).level, "ERROR");
  assert.equal(errorAttributes({ errorCategory: "timeout" }).statusMessage, "timeout");
  assert.equal(errorAttributes({ deniedReason: "policy" }).statusMessage, "policy");
});

test("sanitizeContent redacts credentials, omits images/binary, and does not mutate", () => {
  const original = {
    token: "super-secret-token",
    headers: { Authorization: "Bearer abcdefghijklmnop" },
    prompt: "use api_key=abcdefghijklmnop",
    image: `data:image/png;base64,${"A".repeat(1024)}`,
    bytes: Buffer.from("secret bytes"),
  };
  const sanitized = sanitizeContent(original, 10_000);
  assert.equal(sanitized.token, "[REDACTED]");
  assert.equal(sanitized.headers.Authorization, "[REDACTED]");
  assert.match(sanitized.prompt, /\[REDACTED\]/);
  assert.equal(sanitized.image, "[OMITTED_IMAGE]");
  assert.match(sanitized.bytes, /OMITTED_BINARY/);
  assert.equal(original.token, "super-secret-token");
});

test("sanitizeContent enforces the configured byte bound", () => {
  const sanitized = sanitizeContent("long content: ".repeat(1000), 512);
  assert.ok(Buffer.byteLength(sanitized, "utf8") <= 512);
  assert.match(sanitized, /TRUNCATED/);
});

test("sanitizeContent optionally redacts high-confidence PII in free text", () => {
  const value = [
    "email alice@example.com",
    "mobile 0912-345-678",
    "card 4111 1111 1111 1111",
    "national ID A123456789",
  ].join("; ");

  assert.equal(sanitizeContent(value, 10_000), value, "PII filtering is opt-in");
  assert.equal(
    sanitizeContent(value, 10_000, { redactPii: true }),
    "email [REDACTED_EMAIL]; mobile [REDACTED_PHONE]; card [REDACTED_CREDIT_CARD]; national ID [REDACTED_NATIONAL_ID]",
  );
});

test("sanitizeContent preserves package versions while redacting email addresses", () => {
  const versions = [
    "otlp-transformer@0.219.0",
    "@opentelemetry/otlp-transformer@0.219.0",
    "@scope/pkg@1.2.3-rc.1+build.5",
  ].join(" ");
  const value = `${versions} (alice+logs@mail.123example.com, bob@example.xn--p1ai).`;

  assert.equal(
    sanitizeContent(value, 10_000, { redactPii: true }),
    `${versions} ([REDACTED_EMAIL], [REDACTED_EMAIL]).`,
  );
});

test("sanitizeContent validates checksum-based PII before redacting", () => {
  const value =
    "invalid cards 4111 1111 1111 1112 and 0000 0000 0000 0000; invalid ID A123456788";
  assert.equal(sanitizeContent(value, 10_000, { redactPii: true }), value);
});

test("sanitizeContent redacts explicit PII fields without mutating input", () => {
  const original = {
    email_address: "not-even-an-email",
    phoneNumber: 912345678,
    profile: {
      fullName: "王小明",
      streetAddress: "台北市信義區測試路 1 號",
    },
    displayName: "public nickname",
  };

  assert.deepEqual(sanitizeContent(original, 10_000, { redactPii: true }), {
    email_address: "[REDACTED_EMAIL]",
    phoneNumber: "[REDACTED_PHONE]",
    profile: {
      fullName: "[REDACTED_PERSON]",
      streetAddress: "[REDACTED_ADDRESS]",
    },
    displayName: "public nickname",
  });
  assert.equal(original.profile.fullName, "王小明");
});

test("lastAssistantText ignores tool-only blocks and unwraps message rows", () => {
  assert.equal(
    lastAssistantText([
      { role: "assistant", content: [{ type: "toolCall", id: "x" }] },
      { message: { role: "assistant", content: [{ type: "text", text: "answer" }] } },
    ]),
    "answer",
  );
});

test("normalizeTimelineMessage renders reasoning and tool calls as a compact chat message", () => {
  assert.deepEqual(
    normalizeTimelineMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "inspect the repository", signature: "private" },
        { type: "text", text: "I will inspect it." },
        { type: "toolCall", id: "tc1", name: "exec", arguments: { command: "rg TODO" } },
      ],
      stopReason: "toolUse",
    }),
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "inspect the repository" },
        { type: "text", text: "I will inspect it." },
      ],
      tool_calls: [
        {
          id: "tc1",
          type: "function",
          function: { name: "exec", arguments: '{"command":"rg TODO"}' },
        },
      ],
    },
  );
});

test("timelinePhases makes tool results the next generation's incremental input", () => {
  assert.deepEqual(
    timelinePhases([
      { role: "user", content: "find the issue" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "search first" },
          { type: "toolCall", id: "tc1", name: "exec", arguments: { command: "rg bug" } },
        ],
        usage: { input: 10, output: 2 },
      },
      {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "exec",
        content: [{ type: "text", text: "one match" }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "the match explains it" },
          { type: "text", text: "Found it." },
        ],
        usage: { input: 15, output: 4 },
      },
    ]),
    [
      {
        input: [{ role: "user", content: "find the issue" }],
        output: [
          {
            role: "assistant",
            content: [{ type: "reasoning", text: "search first" }],
            tool_calls: [
              {
                id: "tc1",
                type: "function",
                function: { name: "exec", arguments: '{"command":"rg bug"}' },
              },
            ],
          },
        ],
        usage: { input: 10, output: 2 },
      },
      {
        input: [
          {
            role: "tool",
            name: "exec",
            tool_call_id: "tc1",
            content: "one match",
          },
        ],
        output: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "the match explains it" },
              { type: "text", text: "Found it." },
            ],
          },
        ],
        usage: { input: 15, output: 4 },
      },
    ],
  );
});
