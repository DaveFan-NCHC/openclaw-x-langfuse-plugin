// Correlates OpenClaw diagnostic events (structure/timing/usage) with typed
// plugin hooks (raw conversation and tool I/O). Hook and diagnostic delivery
// are intentionally treated as independent, reorderable streams.

import {
  compact,
  setTraceFields,
  classifyToolType,
  usageDetails,
  toDate,
  toolAttributes,
  runAttributes,
  contextAttributes,
  contextSummary,
  errorAttributes,
  sanitizeContent,
  lastAssistantText,
  normalizeTimelineMessage,
  timelinePhases,
} from "./mapping.js";

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 5000;
const RUN_LIFECYCLE_EVENTS = new Set([
  "run.started",
  "run.completed",
  "harness.run.started",
  "harness.run.completed",
]);
const TURN_TRIGGERS = new Set([
  "user",
  "event",
  "heartbeat",
  "cron",
  "manual",
  "memory",
  "overflow",
]);
const MODEL_CALL_EVENTS = new Set([
  "model.call.started",
  "model.call.completed",
  "model.call.error",
  "model_call_started",
  "model_call_ended",
]);

function isDetachedCall(evt) {
  if (evt.sessionKey || evt.channel) return false;
  if (!evt.runId) return !evt.sessionId;
  // Prepared one-shot requests use callId as runId; isolated CLI completions use sessionId as runId.
  return evt.sessionId
    ? evt.runId === evt.sessionId && evt.api === "claude-code" && evt.observationUnit === "turn"
    : evt.runId === evt.callId;
}

function isOrphanUsage(evt) {
  return !(
    evt.runId ||
    evt.sessionId ||
    evt.sessionKey ||
    evt.channel ||
    evt.trace?.traceId ||
    evt.traceId
  );
}

function isIsolatedCompletionEvent(evt) {
  if (evt.utilityAttemptId || typeof evt.purpose === "string") return true;
  return typeof evt.trigger === "string" && !TURN_TRIGGERS.has(evt.trigger);
}

function shouldIgnoreEvent(
  evt,
  type,
  { captureDetachedCalls = false, captureHeartbeat = true, captureCron = true } = {},
) {
  if (!evt) return false;
  if (isIsolatedCompletionEvent(evt)) return true;
  if (!captureHeartbeat && evt.trigger === "heartbeat") return true;
  if (!captureCron && (evt.trigger === "cron" || evt.channel === "cron")) return true;
  if (captureDetachedCalls) return false;
  if (type === "model.usage") return isOrphanUsage(evt);
  if (MODEL_CALL_EVENTS.has(type)) return isDetachedCall(evt);
  return false;
}

function sessionOf(evt) {
  return evt?.sessionId ?? evt?.sessionKey;
}

function traceIdOf(evt) {
  return evt?.trace?.traceId ?? evt?.traceId;
}

function mergeHookEvent(event, ctx, now) {
  return {
    ...ctx,
    ...event,
    runId: event?.runId ?? ctx?.runId,
    sessionId: event?.sessionId ?? ctx?.sessionId,
    sessionKey: event?.sessionKey ?? ctx?.sessionKey,
    agentId: event?.agentId ?? ctx?.agentId,
    channel: event?.channel ?? ctx?.channel ?? ctx?.messageProvider,
    trace: event?.trace ?? ctx?.trace,
    ts: event?.ts ?? now(),
  };
}

function toolKey(evt) {
  if (evt?.toolCallId) {
    const scope = evt?.runId ?? traceIdOf(evt) ?? sessionOf(evt) ?? "orphan";
    return `tool:${scope}:${evt.toolCallId}`;
  }
  return evt?.runId && evt?.toolName ? `tool:${evt.runId}:${evt.toolName}` : undefined;
}

function modelCallKey(evt) {
  if (!evt?.callId) return undefined;
  const scope = evt?.runId ?? traceIdOf(evt) ?? sessionOf(evt) ?? "orphan";
  return `model:${scope}:${evt.callId}`;
}

function outputFromLlmEvent(evt) {
  if (Array.isArray(evt?.assistantTexts) && evt.assistantTexts.length > 0) {
    return evt.assistantTexts.length === 1 ? evt.assistantTexts[0] : evt.assistantTexts;
  }
}

/**
 * Create the stateful correlation engine. `handle` accepts diagnostic events;
 * `handleHook` accepts OpenClaw typed hooks.
 */
export function createTraceEngine(tracing, opts = {}) {
  const {
    logger,
    now = () => Date.now(),
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    defer = (fn) => setImmediate(fn),
    conversationHooksEnabled = false,
    captureConversationContent = true,
    captureToolContent = true,
    captureSystemPrompt = false,
    captureHistoryMessages = false,
    captureToolDefinitions = false,
    captureDetachedCalls = false,
    captureHeartbeat = true,
    captureCron = true,
    traceLayout = "timeline",
    piiFiltering = true,
    maxContentBytes = 64_000,
  } = opts;

  const filterOpts = { captureDetachedCalls, captureHeartbeat, captureCron };
  const ignoredRuns = new Map();
  const ignoredTraces = new Map();
  const live = new Set();
  const rootsByTrace = new Map();
  const rootsByRun = new Map();
  const toolsByKey = new Map();
  const modelCallsByKey = new Map();
  const generationsByRun = new Map();
  const subagentsByRun = new Map();
  const subagentsBySession = new Map();

  function clean(value) {
    return sanitizeContent(value, maxContentBytes, { redactPii: piiFiltering });
  }

  function rememberIgnored(map, key) {
    if (!key) return;
    map.delete(key);
    if (map.size >= maxEntries) {
      map.delete(map.keys().next().value);
    }
    map.set(key, now());
  }

  function shouldIgnore(evt, type) {
    const tid = traceIdOf(evt);
    const ignored =
      ignoredRuns.has(evt?.runId) ||
      (!evt?.runId && Boolean(tid) && ignoredTraces.has(tid) && traceCandidates(tid).length === 0) ||
      shouldIgnoreEvent(evt, type, filterOpts);
    if (!ignored) return false;

    if (RUN_LIFECYCLE_EVENTS.has(type)) {
      // Follow-up diagnostics/hooks for an ignored run (e.g. CLI model calls or
      // trace-only model.usage) may not repeat the originating trigger.
      rememberIgnored(ignoredRuns, evt?.runId);
      if (tid && traceCandidates(tid).length === 0) {
        rememberIgnored(ignoredTraces, tid);
      }
    }
    return true;
  }

  function touch(entry) {
    if (entry) entry.lastMs = now();
    return entry;
  }

  function register(entry) {
    live.add(entry);
    if (live.size > maxEntries) evictOldest();
    return entry;
  }

  function forget(entry) {
    live.delete(entry);
    for (const traceId of entry.traceIds ?? []) {
      const roots = rootsByTrace.get(traceId);
      roots?.delete(entry);
      if (roots?.size === 0) rootsByTrace.delete(traceId);
    }
    if (entry.runId && rootsByRun.get(entry.runId) === entry) rootsByRun.delete(entry.runId);
    for (const key of entry.toolKeys ?? []) {
      if (toolsByKey.get(key) === entry) toolsByKey.delete(key);
    }
    for (const key of entry.modelCallKeys ?? []) {
      if (modelCallsByKey.get(key) === entry) modelCallsByKey.delete(key);
    }
    entry.parentRoot?.children.delete(entry);
  }

  function endEntry(entry, endTimeMs, keep = false) {
    if (!entry || entry.ended) return;
    entry.ended = true;
    try {
      entry.obs.end(toDate(endTimeMs));
    } catch {
      // Never throw into OpenClaw's event or hook runners.
    }
    if (!keep) forget(entry);
  }

  function evictOldest() {
    let oldest;
    for (const entry of live) {
      if (!oldest || entry.lastMs < oldest.lastMs) oldest = entry;
    }
    if (!oldest) return;
    if (oldest.ended) forget(oldest);
    else if (oldest.kind === "root") {
      finalizeTrace(oldest);
      if (oldest.ended) forget(oldest);
    }
    else endEntry(oldest, now());
  }

  function addTraceRoot(traceId, root) {
    if (!traceId) return;
    let roots = rootsByTrace.get(traceId);
    if (!roots) {
      roots = new Set();
      rootsByTrace.set(traceId, roots);
    }
    roots.add(root);
    root.traceIds.add(traceId);
  }

  function recordTraceContext(root, evt) {
    const tid = traceIdOf(evt);
    if (tid) {
      root.traceId ??= tid;
      addTraceRoot(tid, root);
    }
    if (evt?.trace?.spanId) root.traceSpanIds.add(evt.trace.spanId);
    if (evt?.trace?.parentSpanId) root.traceParentSpanIds.add(evt.trace.parentSpanId);
  }

  function rootMatchesSession(root, evt) {
    const eventIds = [evt?.sessionId, evt?.sessionKey].filter(Boolean);
    if (eventIds.length === 0) return false;
    const rootIds = [root.ctx.sessionId, root.ctx.sessionKey].filter(Boolean);
    return eventIds.some((id) => rootIds.includes(id));
  }

  function rootMatchesTraceContext(root, evt) {
    const spanId = evt?.trace?.spanId;
    const parentSpanId = evt?.trace?.parentSpanId;
    return Boolean(
      (spanId &&
        (root.traceSpanIds.has(spanId) || root.traceParentSpanIds.has(spanId))) ||
        (parentSpanId &&
          (root.traceSpanIds.has(parentSpanId) ||
            root.traceParentSpanIds.has(parentSpanId))),
    );
  }

  function traceCandidates(traceId) {
    return [...(rootsByTrace.get(traceId) ?? [])].filter((root) => live.has(root));
  }

  function resolveTraceOnlyRoot(evt) {
    const tid = traceIdOf(evt);
    if (!tid) return null;
    const candidates = traceCandidates(tid);
    if (candidates.length === 0) return null;

    const sessionMatches = candidates.filter((root) => rootMatchesSession(root, evt));
    if (sessionMatches.length === 1) return sessionMatches[0];
    let scoped = sessionMatches.length > 1 ? sessionMatches : candidates;
    if (sessionOf(evt) && sessionMatches.length === 0) {
      // A known, different session is evidence of another run, not permission
      // to attach to the only root currently observed for this trace.
      scoped = candidates.filter((root) => !sessionOf(root.ctx));
      if (scoped.length === 0) return null;
    }

    const traceMatches = scoped.filter((root) => rootMatchesTraceContext(root, evt));
    if (traceMatches.length === 1) return traceMatches[0];
    if (scoped.length === 1) return scoped[0];
    return null;
  }

  function findRootBySession(sessionKey, excludeRunId) {
    if (!sessionKey) return null;
    const candidates = [...new Set(rootsByRun.values())]
      .filter(
        (root) =>
          root.runId !== excludeRunId &&
          (root.ctx.sessionKey === sessionKey || root.ctx.sessionId === sessionKey),
      )
      .sort((a, b) => Number(a.ended) - Number(b.ended) || b.lastMs - a.lastMs);
    return candidates[0] ?? null;
  }

  function subagentInfoFor(evt) {
    return (
      (evt?.runId && subagentsByRun.get(evt.runId)) ||
      (evt?.sessionKey && subagentsBySession.get(evt.sessionKey)) ||
      (evt?.sessionId && subagentsBySession.get(evt.sessionId)) ||
      (evt?.childSessionKey && subagentsBySession.get(evt.childSessionKey)) ||
      (evt?.targetSessionKey && subagentsBySession.get(evt.targetSessionKey))
    );
  }

  function refreshRoot(root, evt) {
    recordTraceContext(root, evt);
    if (evt?.runId && root.runId && evt.runId !== root.runId) {
      logger?.warn?.(
        `langfuse-bridge: refused to merge run ${evt.runId} into ${root.runId}`,
      );
      return;
    }
    if (evt?.runId && !root.runId) {
      root.runId = evt.runId;
      root.ctx.runId = evt.runId;
      rootsByRun.set(evt.runId, root);
      generationsByRun.set(evt.runId, root.generations);
    }
    if (!root.named && evt?.channel) {
      root.named = true;
      try {
        root.obs.update({ name: evt.channel });
        if (!root.parentRoot) setTraceFields(root.obs, evt.channel, undefined);
      } catch {
        // best-effort
      }
    }
    if (!root.sessioned && sessionOf(evt)) {
      root.sessioned = true;
      if (!root.parentRoot) setTraceFields(root.obs, undefined, sessionOf(evt));
    }
    const identityMetadata = {};
    for (const field of ["agentId", "chatId", "senderId"]) {
      if (!root.ctx[field] && evt?.[field]) {
        root.ctx[field] = evt[field];
        identityMetadata[field] = evt[field];
      }
    }
    if (Object.keys(identityMetadata).length > 0) {
      try {
        root.obs.update({ metadata: identityMetadata });
      } catch {
        // best-effort
      }
    }
    root.ctx.sessionId ??= evt?.sessionId;
    root.ctx.sessionKey ??= evt?.sessionKey;
    root.ctx.runId ??= evt?.runId;
    root.ctx.trace ??= evt?.trace;
    touch(root);
  }

  function ensureRoot(evt, preferredParent) {
    const tid = traceIdOf(evt);
    const runId = evt?.runId;
    const existingTraceCandidates = !runId && tid ? traceCandidates(tid) : [];
    let root = runId ? rootsByRun.get(runId) : resolveTraceOnlyRoot(evt);
    if (root) {
      refreshRoot(root, evt);
      return root;
    }
    if (!runId && existingTraceCandidates.length > 0) {
      // The trace contains multiple runs and this event lacks enough identity
      // to select one. Returning no root is safer than inventing an agent root
      // that future trace-only events could incorrectly adopt.
      return null;
    }

    // A trace-only diagnostic can arrive before the first event carrying its
    // runId. Adopt only an unassigned, unambiguous root; never merge two known
    // runs merely because OpenClaw propagated the same W3C traceId.
    if (runId && tid) {
      const adoptable = traceCandidates(tid).filter(
        (candidate) =>
          !candidate.runId &&
          (!sessionOf(evt) ||
            !sessionOf(candidate.ctx) ||
            rootMatchesSession(candidate, evt)),
      );
      if (adoptable.length === 1) {
        root = adoptable[0];
        refreshRoot(root, evt);
        return root;
      }
    }
    if (!tid && !runId) return null;

    const subagent = subagentInfoFor(evt);
    const mappedParent =
      preferredParent ??
      (subagent?.parentRunId && rootsByRun.get(subagent.parentRunId)) ??
      findRootBySession(subagent?.requesterSessionKey, runId);
    const parentRoot =
      mappedParent && !mappedParent.ended ? mappedParent : undefined;

    const name = evt?.channel ?? "openclaw run";
    const observationOptions = compact({ asType: "agent", startTime: toDate(evt?.ts) });
    const obs = parentRoot
      ? parentRoot.obs.startObservation(name, runAttributes(evt), observationOptions)
      : tracing.startObservation(name, runAttributes(evt), observationOptions);
    if (!parentRoot) setTraceFields(obs, name, sessionOf(evt));
    root = register({
      obs,
      kind: "root",
      parentRoot,
      traceId: tid,
      traceIds: new Set(),
      traceSpanIds: new Set(),
      traceParentSpanIds: new Set(),
      runId,
      named: Boolean(evt?.channel),
      sessioned: Boolean(sessionOf(evt)),
      ctx: {
        runId,
        trace: evt?.trace,
        sessionId: evt?.sessionId,
        sessionKey: evt?.sessionKey,
        agentId: evt?.agentId,
        chatId: evt?.chatId,
        senderId: evt?.senderId,
      },
      children: new Set(),
      generations: [],
      modelCalls: [],
      llmInput: undefined,
      agentEnded: false,
      runCompleted: false,
      llmOutputCandidate: undefined,
      delegatedToSubagent: false,
      finalizeScheduled: false,
      inputSet: false,
      outputSet: false,
      traceIO: {},
      lastMs: now(),
      ended: false,
    });
    recordTraceContext(root, evt);
    parentRoot?.children.add(root);
    if (runId) {
      rootsByRun.set(runId, root);
      generationsByRun.set(runId, root.generations);
    }
    if (subagent) updateSubagentMetadata(root, subagent);
    return root;
  }

  function createChild(evt, root, { name, asType, attributes, startMs }) {
    const options = compact({ asType, startTime: toDate(startMs ?? evt?.ts) });
    const obs = root
      ? root.obs.startObservation(name, attributes, options)
      : tracing.startObservation(name, attributes, options);
    if (!root) setTraceFields(obs, evt?.channel ?? "openclaw", sessionOf(evt));
    const entry = register({
      obs,
      kind: asType,
      root,
      traceId: traceIdOf(evt),
      runId: evt?.runId,
      lastMs: now(),
      ended: false,
    });
    root?.children.add(entry);
    return entry;
  }

  function updateSubagentMetadata(root, info) {
    if (!root || !info) return;
    root.subagent = info;
    root.ctx.agentId ??= info.agentId;
    try {
      root.obs.update({
        metadata: compact({
          subagent: true,
          agentId: info.agentId,
          childSessionKey: info.childSessionKey,
          requesterSessionKey: info.requesterSessionKey,
          parentRunId: info.parentRunId,
          label: info.label,
          mode: info.mode,
          subagentOutcome: info.outcome,
          subagentReason: info.reason,
        }),
      });
    } catch {
      // best-effort
    }
  }

  function updateRootIO(root, io, overwrite = false) {
    if (!root || !io) return;
    const patch = {};
    if (io.input !== undefined && (overwrite || !root.inputSet)) {
      patch.input = clean(io.input);
      root.traceIO.input = patch.input;
      root.inputSet = true;
    }
    if (io.output !== undefined && (overwrite || !root.outputSet)) {
      patch.output = clean(io.output);
      root.traceIO.output = patch.output;
      root.outputSet = true;
    }
    if (Object.keys(patch).length === 0) return;
    try {
      root.obs.update(patch);
      // Nested subagent observations own their observation I/O, but must not
      // rewrite the Langfuse trace-level I/O owned by the initiating root.
      if (!root.parentRoot) root.obs.setTraceIO?.({ ...root.traceIO });
    } catch {
      // best-effort
    }
  }

  function applyToolIO(entry, io) {
    if (!entry || !io) return;
    const patch = {};
    if (captureToolContent && io.input !== undefined) {
      patch.input = clean(io.input);
    }
    if (captureToolContent && io.output !== undefined) {
      patch.output = clean(io.output);
    }
    if (io.isError) {
      patch.level = "ERROR";
    }
    if (Object.keys(patch).length === 0) return;
    try {
      entry.obs.update(patch);
    } catch {
      // best-effort
    }
  }

  function ensureTool(evt, source) {
    const key = toolKey(evt);
    let entry = key ? toolsByKey.get(key) : undefined;
    if (!entry && evt?.toolCallId) {
      for (const candidate of new Set(toolsByKey.values())) {
        if (candidate.toolCallId !== evt.toolCallId) continue;
        if (candidate.runId && evt.runId && candidate.runId !== evt.runId) continue;
        if (candidate.traceId && traceIdOf(evt) && candidate.traceId !== traceIdOf(evt)) continue;
        entry = candidate;
        break;
      }
    }
    if (entry) {
      if (entry.root && evt?.toolName === "sessions_spawn") {
        entry.root.delegatedToSubagent = true;
      }
      if (key) {
        entry.toolKeys.add(key);
        toolsByKey.set(key, entry);
      }
      return touch(entry);
    }
    const root = ensureRoot(evt);
    if (root && evt?.toolName === "sessions_spawn") {
      root.delegatedToSubagent = true;
    }
    const asType = classifyToolType(evt?.toolName);
    entry = createChild(evt, root, {
      name: evt?.toolName ?? asType,
      asType,
      attributes: toolAttributes(evt),
      startMs:
        typeof evt?.durationMs === "number" && source === "diagnostic-terminal"
          ? evt.ts - evt.durationMs
          : evt?.ts,
    });
    entry.toolCallId = evt?.toolCallId;
    entry.toolKeys = new Set();
    if (key) {
      entry.toolKeys.add(key);
      toolsByKey.set(key, entry);
    }
    return entry;
  }

  function generationList(runId, root) {
    if (root) {
      if (runId) generationsByRun.set(runId, root.generations);
      return root.generations;
    }
    if (!runId) return [];
    let list = generationsByRun.get(runId);
    if (!list) {
      list = [];
      generationsByRun.set(runId, list);
    }
    return list;
  }

  function createGeneration(
    evt,
    root,
    attributes = {},
    startMs = evt?.ts,
    name = evt?.model ?? "model",
  ) {
    const { metadata, ...generationAttributes } = attributes;
    const entry = createChild(evt, root, {
      name,
      asType: "generation",
      attributes: compact({
        model: evt?.model,
        ...generationAttributes,
        metadata: compact({
          provider: evt?.provider,
          runId: evt?.runId,
          ...metadata,
        }),
      }),
      startMs,
    });
    entry.inputSet = generationAttributes.input !== undefined;
    entry.outputSet = generationAttributes.output !== undefined;
    entry.outputEventReceived = generationAttributes.output !== undefined;
    entry.diagnosticCompleted = false;
    const list = generationList(evt?.runId, root);
    list.push(entry);
    return entry;
  }

  function initialTimelineInput(root) {
    const prompt = root?.llmInput?.prompt ?? root?.traceIO?.input;
    return prompt !== undefined ? [{ role: "user", content: prompt }] : undefined;
  }

  function timelineInputMetadata(root) {
    return compact({
      systemPrompt: root?.llmInput?.systemPrompt,
      historyMessages: root?.llmInput?.historyMessages,
      tools: root?.llmInput?.tools,
    });
  }

  function updateFirstTimelineInput(root) {
    const first = root?.modelCalls?.[0];
    if (!first || first.ended) return;
    const input = initialTimelineInput(root);
    const metadata = timelineInputMetadata(root);
    if (input === undefined && Object.keys(metadata).length === 0) return;
    const inputPatch = input !== undefined && !first.inputSet ? input : undefined;
    if (inputPatch !== undefined) first.inputSet = true;
    try {
      first.obs.update(
        compact({
          input: inputPatch,
          metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
        }),
      );
    } catch {
      // best-effort
    }
  }

  function successfulModelCalls(root) {
    return (root?.modelCalls ?? [])
      .filter((entry) => entry.modelCallOutcome !== "error")
      .toSorted(
        (left, right) =>
          (left.startedMs ?? Number.MAX_SAFE_INTEGER) -
          (right.startedMs ?? Number.MAX_SAFE_INTEGER),
      );
  }

  function applyTimelinePhase(entry, phase, fallbackInput, complete = true) {
    if (!entry || !phase || entry.ended) return;
    const input = phase.input ?? fallbackInput;
    const patch = compact({
      input: input !== undefined ? clean(input) : undefined,
      output: phase.output !== undefined ? clean(phase.output) : undefined,
      model: phase.model,
      usageDetails: phase.usage ? usageDetails(phase.usage) : undefined,
      metadata: compact({
        provider: phase.provider,
        stopReason: phase.stopReason,
        contentSource: "agent transcript",
      }),
    });
    if (patch.input !== undefined) entry.inputSet = true;
    if (patch.output !== undefined) {
      entry.outputSet = true;
      entry.outputEventReceived = true;
    }
    if (complete) entry.contentReconciled = true;
    try {
      entry.obs.update(patch);
    } catch {
      // best-effort
    }
  }

  function finishTimelineGeneration(entry, force = false) {
    if (!entry?.timeline || entry.ended || !entry.modelCallTerminal) return;
    if (!entry.modelCallStarted && !entry.fallbackCall && !entry.root?.runCompleted) {
      return;
    }
    if (entry.modelCallOutcome !== "error" && !entry.root?.modelUsageReceived && !force) {
      return;
    }
    if (
      !force &&
      conversationHooksEnabled &&
      entry.modelCallOutcome !== "error" &&
      !entry.contentReconciled
    ) {
      return;
    }
    // Keep the callId index until the TTL sweep so the diagnostic and typed
    // hook streams can both report the same terminal call without duplication.
    endEntry(entry, entry.completedMs ?? now(), true);
  }

  function reconcileTimeline(root, messages, force = false) {
    if (!root || traceLayout !== "timeline") return;
    const phases = timelinePhases(messages);
    const successfulCalls = successfulModelCalls(root);
    const callOffset = Math.max(0, successfulCalls.length - phases.length);
    const phaseOffset = Math.max(0, phases.length - successfulCalls.length);
    const count = Math.min(successfulCalls.length, phases.length);

    for (let index = 0; index < count; index += 1) {
      const entry = successfulCalls[callOffset + index];
      const phase = phases[phaseOffset + index];
      const fallbackInput =
        callOffset + index === 0 ? initialTimelineInput(root) : undefined;
      applyTimelinePhase(entry, phase, fallbackInput);
      finishTimelineGeneration(entry);
    }

    if (phases.length === 0 && root.pendingLlmOutput && successfulCalls.length > 0) {
      const pending = root.pendingLlmOutput;
      const message = normalizeTimelineMessage(pending.lastAssistant);
      const textOutput = Array.isArray(pending.assistantTexts)
        ? pending.assistantTexts
            .filter((text) => typeof text === "string" && text.trim())
            .at(-1)
        : undefined;
      const output =
        message ??
        (textOutput ? { role: "assistant", content: textOutput } : undefined);
      if (output) {
        applyTimelinePhase(
          successfulCalls.at(-1),
          {
            output: [output],
            usage: successfulCalls.length === 1 ? pending.usage : undefined,
            model: pending.model,
            provider: pending.provider,
          },
          successfulCalls.length === 1 ? initialTimelineInput(root) : undefined,
        );
      }
    }

    if (force) {
      for (const entry of root.modelCalls) {
        finishTimelineGeneration(
          entry,
          entry.modelCallOutcome === "error" || root.modelUsageReceived,
        );
      }
    }
  }

  function ensureModelCall(evt, source) {
    const key = modelCallKey(evt);
    let entry = key ? modelCallsByKey.get(key) : undefined;
    if (!entry && evt?.callId) {
      for (const candidate of new Set(modelCallsByKey.values())) {
        if (candidate.callId !== evt.callId) continue;
        if (candidate.runId && evt.runId && candidate.runId !== evt.runId) continue;
        entry = candidate;
        break;
      }
    }
    if (entry) {
      if (key) {
        entry.modelCallKeys.add(key);
        modelCallsByKey.set(key, entry);
      }
      return touch(entry);
    }

    const root = ensureRoot(evt);
    const startMs =
      source === "terminal" && typeof evt?.durationMs === "number"
        ? evt.ts - evt.durationMs
        : evt?.ts;
    entry = createGeneration(
      evt,
      root,
      {
        input: root?.modelCalls.length === 0 ? initialTimelineInput(root) : undefined,
        metadata: compact({
          provider: evt?.provider,
          runId: evt?.runId,
          callId: evt?.callId,
          api: evt?.api,
          transport: evt?.transport,
          traceLayout: "timeline",
        }),
      },
      startMs,
      "model-call",
    );
    entry.timeline = true;
    entry.startedMs = startMs;
    entry.callId = evt?.callId;
    entry.modelCallKeys = new Set();
    if (key) {
      entry.modelCallKeys.add(key);
      modelCallsByKey.set(key, entry);
    }
    if (root) {
      root.modelCalls.push(entry);
      if (root.modelCalls.length === 1) updateFirstTimelineInput(root);
    }
    return entry;
  }

  function ensureTimelineFallback(root) {
    if (
      !root ||
      traceLayout !== "timeline" ||
      root.modelCalls.length > 0 ||
      !root.pendingLlmOutput
    ) {
      return;
    }
    const output = root.pendingLlmOutput;
    const entry = ensureModelCall(
      {
        ...root.ctx,
        ...output,
        callId: `fallback:${root.runId ?? sessionOf(root.ctx) ?? "run"}`,
        ts: root.llmInput?.ts ?? output.ts,
      },
      "started",
    );
    entry.modelCallStarted = true;
    entry.modelCallTerminal = true;
    entry.modelCallOutcome = "completed";
    entry.completedMs = output.ts;
    entry.fallbackCall = true;
    try {
      entry.obs.update({ metadata: { timingSource: "llm hooks" } });
    } catch {
      // best-effort
    }
  }

  function generationForOutput(evt, root) {
    const list = generationList(evt?.runId, root);
    const match = list.find((entry) => !entry.outputEventReceived && !entry.ended);
    return match ?? createGeneration(evt, root);
  }

  function finishTool(entry, root) {
    if (!entry || entry.ended || !entry.diagnosticTerminal) return;
    // Async diagnostics normally preserve started -> terminal ordering, but a
    // delayed/dropped start must not let a terminal hook close the span before
    // a late started event can enrich it. run.completed bounds the wait.
    if (!entry.diagnosticStarted && root && !root.runCompleted) return;
    endEntry(entry, entry.completedMs ?? now(), true);
  }

  function finishGeneration(entry) {
    if (!entry || entry.ended || !entry.diagnosticCompleted) return;
    if (entry.expectsHookIO && (!entry.inputSet || !entry.outputEventReceived)) return;
    endEntry(entry, entry.diagnosticCompletedMs ?? entry.completedMs ?? now());
  }

  function finishRootChildren(root) {
    for (const child of [...root.children]) {
      if (child.ended) continue;
      if (child.kind === "tool" || child.kind === "retriever") {
        // Tool diagnostics own status and end timing. When hooks participated,
        // keep the observation open until both streams have reached terminal.
        if (!child.diagnosticTerminal) continue;
        if (child.hookStarted && !child.hookTerminal) continue;
        finishTool(child, root);
      } else if (child.kind === "generation") {
        if (child.timeline) {
          finishTimelineGeneration(
            child,
            root.modelUsageReceived && (root.agentEnded || !conversationHooksEnabled),
          );
          continue;
        }
        // A root may end before the outer model.usage event. Do not close a
        // hook-created generation until that diagnostic has supplied usage/cost.
        finishGeneration(child);
      }
    }
  }

  function finalizeTrace(root) {
    if (!root || root.ended) return;
    // A sessions_spawn run's LLM text describes the handoff, not a user reply.
    if (
      !root.outputSet &&
      root.llmOutputCandidate !== undefined &&
      !root.delegatedToSubagent
    ) {
      updateRootIO(root, { output: root.llmOutputCandidate });
    }
    finishRootChildren(root);
    endEntry(root, root.endMs ?? now(), true);
  }

  // Diagnostic event handlers ------------------------------------------------

  function onRunStarted(evt) {
    ensureRoot(evt);
  }

  function onRunCompleted(evt) {
    const root = ensureRoot(evt);
    if (!root) return;
    root.runCompleted = true;
    root.endMs = evt.ts;
    try {
      root.obs.update({
        metadata: compact({ outcome: evt.outcome, durationMs: evt.durationMs }),
        ...(evt.outcome === "error" ? { level: "ERROR" } : {}),
      });
    } catch {
      // best-effort
    }
    if (!root.finalizeScheduled) {
      root.finalizeScheduled = true;
      defer(() => finalizeTrace(root));
    }
  }

  function onModelUsage(evt) {
    let root = ensureRoot(evt);
    if (!root && !evt?.runId && !traceIdOf(evt) && sessionOf(evt)) {
      // Failed embedded runs omit diagnosticTrace on the outer model.usage;
      // attach to the session's recent unaccounted run rather than spawning a blank root.
      const candidate =
        findRootBySession(evt.sessionKey) ?? findRootBySession(evt.sessionId);
      if (candidate && !candidate.modelUsageReceived) {
        root = candidate;
      }
    }
    if (traceLayout === "timeline" && root) {
      if (root.modelCalls.length === 0) {
        root.pendingModelUsage = evt;
        return;
      }
      const target = successfulModelCalls(root).at(-1) ?? root.modelCalls.at(-1);
      const aggregateUsage = usageDetails(evt.usage);
      try {
        target?.obs.update(
          compact({
            usageDetails:
              root.modelCalls.length === 1 && !target.hookUsageSet
                ? aggregateUsage
                : undefined,
            costDetails:
              typeof evt.costUsd === "number" ? { totalCost: evt.costUsd } : undefined,
            metadata: compact({
              usageScope: root.modelCalls.length > 1 ? "run" : "model-call",
              ...(root.modelCalls.length > 1 ? { turnUsage: aggregateUsage } : {}),
              promptTokens: evt.usage?.promptTokens,
              contextLimit: evt.context?.limit,
              contextUsed: evt.context?.used,
              durationMs: evt.durationMs,
            }),
          }),
        );
      } catch {
        // best-effort
      }
      root.modelUsageReceived = true;
      root.pendingModelUsage = undefined;
      for (const generation of root.modelCalls) {
        finishTimelineGeneration(
          generation,
          root.agentEnded || !conversationHooksEnabled,
        );
      }
      return;
    }
    const candidates = root ? generationList(root.runId, root) : generationList(evt?.runId);
    let entry = candidates.findLast((candidate) => !candidate.ended);
    if (!entry) {
      const expectsHookIO = conversationHooksEnabled && Boolean(root || evt?.runId);
      entry = createGeneration(
        evt,
        root,
        {},
        typeof evt.durationMs === "number" ? evt.ts - evt.durationMs : evt.ts,
      );
      entry.syntheticUsage = expectsHookIO;
      entry.expectsHookIO = expectsHookIO;
      entry.completedMs = evt.ts;
    }

    const aggregateUsage = usageDetails(evt.usage);
    const usagePatch = !entry.hookUsageSet || candidates.length <= 1 ? aggregateUsage : undefined;
    try {
      entry.obs.update(
        compact({
          model: evt.model,
          usageDetails: usagePatch,
          costDetails:
            typeof evt.costUsd === "number" ? { totalCost: evt.costUsd } : undefined,
          metadata: compact({
            provider: evt.provider,
            promptTokens: evt.usage?.promptTokens,
            contextLimit: evt.context?.limit,
            contextUsed: evt.context?.used,
            durationMs: evt.durationMs,
            ...(candidates.length > 1 ? { turnUsage: aggregateUsage } : {}),
          }),
        }),
      );
    } catch {
      // best-effort
    }

    if (root) root.modelUsageReceived = true;
    const turnGenerations = candidates.length > 0 ? candidates : [entry];
    for (const generation of turnGenerations) {
      generation.diagnosticCompleted = true;
      generation.diagnosticCompletedMs = evt.ts;
      finishGeneration(generation);
    }
  }

  function onModelCallStarted(evt) {
    if (traceLayout !== "timeline") return;
    const entry = ensureModelCall(evt, "started");
    entry.modelCallStarted = true;
    try {
      entry.obs.update({
        model: evt.model,
        metadata: compact({
          provider: evt.provider,
          callId: evt.callId,
          api: evt.api,
          transport: evt.transport,
          contextTokenBudget: evt.contextTokenBudget,
          contextWindowSource: evt.contextWindowSource,
          contextWindowReferenceTokens: evt.contextWindowReferenceTokens,
        }),
      });
    } catch {
      // best-effort
    }
    finishTimelineGeneration(entry);
  }

  function onModelCallEnded(evt) {
    if (traceLayout !== "timeline") return;
    const entry = ensureModelCall(evt, "terminal");
    entry.modelCallTerminal = true;
    entry.modelCallOutcome =
      evt.outcome ?? (evt.type === "model.call.error" ? "error" : "completed");
    entry.completedMs = evt.ts;
    const isError = entry.modelCallOutcome === "error";
    try {
      entry.obs.update(
        compact({
          model: evt.model,
          level: isError ? "ERROR" : undefined,
          statusMessage: isError ? evt.errorCategory ?? evt.failureKind : undefined,
          metadata: compact({
            provider: evt.provider,
            callId: evt.callId,
            api: evt.api,
            transport: evt.transport,
            durationMs: evt.durationMs,
            timeToFirstByteMs: evt.timeToFirstByteMs,
            requestPayloadBytes: evt.requestPayloadBytes,
            responseStreamBytes: evt.responseStreamBytes,
            outcome: entry.modelCallOutcome,
            errorCategory: evt.errorCategory,
            failureKind: evt.failureKind,
            upstreamRequestIdHash: evt.upstreamRequestIdHash,
          }),
        }),
      );
    } catch {
      // best-effort
    }
    if (entry.root?.pendingModelUsage) onModelUsage(entry.root.pendingModelUsage);
    if (isError) finishTimelineGeneration(entry, true);
    else finishTimelineGeneration(entry);
  }

  function onModelCallError(evt) {
    if (traceLayout === "timeline" && evt?.callId) {
      onModelCallEnded({ ...evt, outcome: "error" });
      return;
    }
    const root = ensureRoot(evt);
    endEntry(
      createChild(evt, root, {
        name: "model.call.error",
        asType: "span",
        attributes: errorAttributes(evt),
      }),
      evt.ts,
    );
  }

  function onToolStarted(evt) {
    const entry = ensureTool(evt, "diagnostic-start");
    entry.diagnosticStarted = true;
    try {
      entry.obs.update(toolAttributes(evt));
    } catch {
      // best-effort
    }
    if (entry.diagnosticTerminal && entry.hookTerminal) finishTool(entry, entry.root);
  }

  function onToolTerminal(evt) {
    const entry = ensureTool(evt, "diagnostic-terminal");
    const root = entry.root ?? ensureRoot(evt);
    const isError = evt.type === "tool.execution.error" || evt.type === "tool.execution.blocked";
    entry.completedMs = evt.ts;
    entry.diagnosticTerminal = true;
    try {
      entry.obs.update(
        compact({
          level: isError ? "ERROR" : undefined,
          statusMessage: evt.errorCategory ?? evt.deniedReason ?? evt.reason,
          metadata: compact({
            durationMs: evt.durationMs,
            errorCategory: evt.errorCategory,
            errorCode: evt.errorCode,
            deniedReason: evt.deniedReason,
          }),
        }),
      );
    } catch {
      // best-effort
    }
    if (isError) applyToolIO(entry, { isError: true });
    if (entry.hookTerminal || (!entry.hookStarted && root?.runCompleted)) {
      finishTool(entry, root);
    } else if (!root) {
      defer(() => {
        if (!entry.hookStarted) finishTool(entry, null);
      });
    }
  }

  function onContextAssembled(evt) {
    const root = ensureRoot(evt);
    endEntry(
      createChild(evt, root, {
        name: "context.assembled",
        asType: "span",
        attributes: compact({ ...contextAttributes(evt), output: contextSummary(evt) }),
      }),
      evt.ts,
    );
  }

  function rememberSubagent(info) {
    if (!info) return;
    info.lastMs = now();
    if (info.runId) subagentsByRun.set(info.runId, info);
    if (info.childSessionKey) subagentsBySession.set(info.childSessionKey, info);
  }

  function onSubagentSpawned(evt) {
    const childSessionKey = evt.childSessionKey ?? evt.sessionKey;
    const existing =
      (evt.runId && subagentsByRun.get(evt.runId)) ||
      (childSessionKey && subagentsBySession.get(childSessionKey));
    const parentRoot = findRootBySession(evt.requesterSessionKey, evt.runId);
    if (parentRoot) {
      parentRoot.delegatedToSubagent = true;
      touch(parentRoot);
    }
    const info = {
      ...existing,
      runId: evt.runId ?? existing?.runId,
      childSessionKey: childSessionKey ?? existing?.childSessionKey,
      requesterSessionKey: evt.requesterSessionKey ?? existing?.requesterSessionKey,
      parentRunId: parentRoot?.runId ?? existing?.parentRunId,
      agentId: evt.agentId ?? existing?.agentId,
      label: evt.label ?? existing?.label,
      mode: evt.mode ?? existing?.mode,
      resolvedModel: evt.resolvedModel ?? existing?.resolvedModel,
      resolvedProvider: evt.resolvedProvider ?? existing?.resolvedProvider,
    };
    rememberSubagent(info);

    // Do not synthesize the child observation here. Its first agent/diagnostic
    // event owns the real start time and can use the relationship just stored.
    // If that event raced ahead, enrich the already-created observation.
    const root =
      (info.runId && rootsByRun.get(info.runId)) ||
      findRootBySession(info.childSessionKey);
    updateSubagentMetadata(root, info);
  }

  function onSubagentEnded(evt) {
    const childSessionKey = evt.targetSessionKey ?? evt.childSessionKey ?? evt.sessionKey;
    const existing =
      (evt.runId && subagentsByRun.get(evt.runId)) ||
      (childSessionKey && subagentsBySession.get(childSessionKey));
    const parentRoot = findRootBySession(existing?.requesterSessionKey, evt.runId);
    const info = {
      ...existing,
      runId: evt.runId ?? existing?.runId,
      childSessionKey: childSessionKey ?? existing?.childSessionKey,
      parentRunId: existing?.parentRunId ?? parentRoot?.runId,
      outcome: evt.outcome ?? existing?.outcome,
      reason: evt.reason ?? existing?.reason,
      error: evt.error ?? existing?.error,
      ended: true,
      endedAt: evt.endedAt ?? existing?.endedAt,
    };
    rememberSubagent(info);

    const root =
      (info.runId && rootsByRun.get(info.runId)) ||
      findRootBySession(info.childSessionKey) ||
      ensureRoot(
        {
          ...evt,
          runId: info.runId,
          sessionKey: info.childSessionKey,
        },
        parentRoot,
      );
    updateSubagentMetadata(root, info);
    if (root && (info.outcome === "error" || info.outcome === "timeout" || info.error)) {
      try {
        root.obs.update({
          level: "ERROR",
          statusMessage: info.error ? clean(info.error) : info.outcome,
        });
      } catch {
        // best-effort
      }
    }
    // The child run's diagnostic run.completed remains authoritative for its
    // observation end time. subagent_ended contributes relationship/status only.
  }

  // Typed hook handlers ------------------------------------------------------

  function onBeforeAgentRun(evt) {
    const root = ensureRoot(evt);
    if (!root || !captureConversationContent) return;
    root.agentStartMessageCount = Array.isArray(evt.messages) ? evt.messages.length : undefined;
    updateRootIO(root, { input: evt.prompt });
    try {
      root.obs.update({
        metadata: compact({
          hookInputCaptured: true,
          historyMessageCount: Array.isArray(evt.messages) ? evt.messages.length : undefined,
          hasSystemPrompt: typeof evt.systemPrompt === "string",
        }),
      });
    } catch {
      // best-effort
    }
  }

  function onLlmInput(evt) {
    const root = ensureRoot(evt);
    if (!captureConversationContent) return;
    if (traceLayout === "timeline" && root) {
      root.llmInput = {
        ts: evt.ts,
        model: evt.model,
        provider: evt.provider,
        systemPrompt:
          captureSystemPrompt && evt.systemPrompt !== undefined
            ? clean(evt.systemPrompt)
            : undefined,
        historyMessages:
          captureHistoryMessages && evt.historyMessages !== undefined
            ? clean(evt.historyMessages)
            : undefined,
        prompt: evt.prompt !== undefined ? clean(evt.prompt) : undefined,
        tools:
          captureToolDefinitions && evt.tools !== undefined ? clean(evt.tools) : undefined,
        historyMessageCount: Array.isArray(evt.historyMessages)
          ? evt.historyMessages.length
          : undefined,
        systemPromptChars:
          typeof evt.systemPrompt === "string" ? evt.systemPrompt.length : undefined,
        toolCount: Array.isArray(evt.tools) ? evt.tools.length : undefined,
        imagesCount: evt.imagesCount,
      };
      updateFirstTimelineInput(root);
      try {
        root.obs.update({
          metadata: compact({
            generationInputMode: "incremental",
            historyMessageCount: root.llmInput.historyMessageCount,
            systemPromptChars: root.llmInput.systemPromptChars,
            toolCount: root.llmInput.toolCount,
            imagesCount: root.llmInput.imagesCount,
          }),
        });
      } catch {
        // best-effort
      }
      updateRootIO(root, { input: evt.prompt });
      return;
    }
    const list = generationList(evt.runId, root);
    let entry = list.find(
      (item) => !item.ended && !item.inputSet && (item.syntheticOutput || item.syntheticUsage),
    );
    const selectedInput = compact({
      systemPrompt: captureSystemPrompt ? evt.systemPrompt : undefined,
      historyMessages: captureHistoryMessages ? evt.historyMessages : undefined,
      prompt: evt.prompt,
      tools: captureToolDefinitions ? evt.tools : undefined,
      imagesCount: evt.imagesCount,
    });
    const input = clean(selectedInput);
    if (!entry) entry = createGeneration(evt, root, { input });
    else {
      entry.inputSet = true;
      entry.syntheticOutput = false;
      entry.syntheticUsage = false;
      try {
        entry.obs.update({ input });
      } catch {
        // best-effort
      }
      finishGeneration(entry);
    }
    entry.expectsHookIO = true;
    updateRootIO(root, { input: evt.prompt });
  }

  function onLlmOutput(evt) {
    const root = ensureRoot(evt);
    if (!captureConversationContent) return;
    if (traceLayout === "timeline" && root) {
      const entry = successfulModelCalls(root).at(-1);
      if (entry) {
        const lastAssistant = normalizeTimelineMessage(evt.lastAssistant);
        const fallbackText = Array.isArray(evt.assistantTexts)
          ? evt.assistantTexts
              .filter((text) => typeof text === "string" && text.trim())
              .at(-1)
          : undefined;
        const output =
          lastAssistant ??
          (fallbackText ? { role: "assistant", content: fallbackText } : undefined);
        if (output) {
          applyTimelinePhase(
            entry,
            {
              output: [output],
              usage: root.modelCalls.length === 1 ? evt.usage : undefined,
              model: evt.model,
              provider: evt.provider,
            },
            root.modelCalls.length === 1 ? initialTimelineInput(root) : undefined,
            root.modelCalls.length === 1,
          );
        }
        entry.hookUsageSet = root.modelCalls.length === 1 && evt.usage !== undefined;
        try {
          entry.obs.update({
            metadata: compact({
              resolvedRef: evt.resolvedRef,
              harnessId: evt.harnessId,
              reasoningEffort: evt.reasoningEffort,
              fastMode: evt.fastMode,
            }),
          });
        } catch {
          // best-effort
        }
        finishTimelineGeneration(entry);
      } else {
        root.pendingLlmOutput = evt;
      }
      if (root.pendingModelUsage) onModelUsage(root.pendingModelUsage);
      const finalText = Array.isArray(evt.assistantTexts)
        ? evt.assistantTexts.filter((text) => typeof text === "string" && text.trim()).at(-1)
        : undefined;
      if (finalText) root.llmOutputCandidate = clean(finalText);
      return;
    }
    const entry = generationForOutput(evt, root);
    entry.expectsHookIO = true;
    const output = outputFromLlmEvent(evt);
    entry.outputSet = output !== undefined;
    entry.outputEventReceived = true;
    entry.syntheticOutput = !entry.inputSet;
    entry.completedMs = evt.ts;
    entry.hookUsageSet = evt.usage !== undefined;
    try {
      entry.obs.update(
        compact({
          output: output !== undefined ? clean(output) : undefined,
          model: evt.model,
          usageDetails: evt.usage ? usageDetails(evt.usage) : undefined,
          metadata: compact({
            provider: evt.provider,
            resolvedRef: evt.resolvedRef,
            harnessId: evt.harnessId,
          }),
        }),
      );
    } catch {
      // best-effort
    }
    finishGeneration(entry);
    const finalText = Array.isArray(evt.assistantTexts)
      ? evt.assistantTexts.filter((text) => typeof text === "string" && text.trim()).at(-1)
      : undefined;
    if (root && finalText) root.llmOutputCandidate = clean(finalText);
  }

  function onBeforeAgentFinalize(evt) {
    const root = ensureRoot(evt);
    if (!root || !captureConversationContent) return;
    if (traceLayout === "timeline" && Array.isArray(evt.messages)) {
      const messages =
        Number.isInteger(root.agentStartMessageCount) &&
        evt.messages.length >= root.agentStartMessageCount
          ? evt.messages.slice(root.agentStartMessageCount)
          : evt.messages;
      reconcileTimeline(root, messages);
    }
    const output =
      (typeof evt.lastAssistantMessage === "string" && evt.lastAssistantMessage.trim()) ||
      lastAssistantText(evt.messages);
    if (output) updateRootIO(root, { output }, true);
  }

  function onAgentEnd(evt) {
    const root = ensureRoot(evt);
    if (!root) return;
    const messages = Array.isArray(evt.messages) ? evt.messages : [];
    const currentTurnMessages =
      Number.isInteger(root.agentStartMessageCount) &&
      messages.length >= root.agentStartMessageCount
        ? messages.slice(root.agentStartMessageCount)
        : messages;
    root.agentEnded = true;
    if (captureConversationContent && traceLayout === "timeline") {
      ensureTimelineFallback(root);
      reconcileTimeline(root, currentTurnMessages, true);
      if (root.pendingModelUsage) onModelUsage(root.pendingModelUsage);
    }
    let output;
    if (captureConversationContent && evt.success !== false && !root.outputSet) {
      output = lastAssistantText(currentTurnMessages);
    }
    if (output) updateRootIO(root, { output }, true);
    try {
      root.obs.update({
        ...(evt.success === false ? { level: "ERROR", statusMessage: clean(evt.error) } : {}),
        metadata: compact({
          success: evt.success,
          durationMs: evt.durationMs,
          noAnswer: !root.outputSet,
          aborted: evt.success === false && /abort|cancel|stop/i.test(evt.error ?? ""),
        }),
      });
    } catch {
      // best-effort
    }
    // run.completed remains authoritative for the root end timestamp. Agent
    // hooks only make its I/O complete; they never end a run on their own.
    if (root.runCompleted) defer(() => finalizeTrace(root));
  }

  function onBeforeToolCall(evt) {
    const entry = ensureTool(evt, "hook-before");
    entry.hookStarted = true;
    applyToolIO(entry, { input: evt.params });
    try {
      entry.obs.update({
        metadata: compact({
          toolCallId: evt.toolCallId,
          runId: evt.runId,
          ioSource: captureToolContent ? "hook" : undefined,
        }),
      });
    } catch {
      // best-effort
    }
  }

  function onAfterToolCall(evt) {
    const entry = ensureTool(evt, "hook-after");
    entry.hookTerminal = true;
    const isError = Boolean(evt.error);
    applyToolIO(entry, {
      input: evt.params,
      output: evt.result !== undefined ? evt.result : evt.error,
      isError,
    });
    try {
      entry.obs.update(
        compact({
          level: isError ? "ERROR" : undefined,
          statusMessage: isError ? clean(evt.error) : undefined,
          metadata: compact({ durationMs: evt.durationMs }),
        }),
      );
    } catch {
      // best-effort
    }
    if (entry.diagnosticTerminal) finishTool(entry, entry.root);
  }

  function handle(evt) {
    try {
      if (shouldIgnore(evt, evt?.type)) return true;
      switch (evt?.type) {
        case "run.started":
          onRunStarted(evt);
          return true;
        case "run.completed":
          onRunCompleted(evt);
          return true;
        case "model.call.error":
          onModelCallError(evt);
          return true;
        case "model.call.started":
          onModelCallStarted(evt);
          return true;
        case "model.call.completed":
          onModelCallEnded({ ...evt, outcome: "completed" });
          return true;
        case "model.usage":
          onModelUsage(evt);
          return true;
        case "tool.execution.started":
          onToolStarted(evt);
          return true;
        case "tool.execution.completed":
        case "tool.execution.error":
        case "tool.execution.blocked":
          onToolTerminal(evt);
          return true;
        case "context.assembled":
          onContextAssembled(evt);
          return true;
        default:
          return false;
      }
    } catch (err) {
      logger?.error?.(
        `langfuse-bridge: diagnostic handler failed (${evt?.type}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  function handleHook(name, event, ctx) {
    const evt = mergeHookEvent(event, ctx, now);
    try {
      if (shouldIgnore(evt, name)) return true;
      switch (name) {
        case "subagent_spawned":
          onSubagentSpawned(evt);
          return true;
        case "subagent_ended":
          onSubagentEnded(evt);
          return true;
        case "before_agent_run":
          onBeforeAgentRun(evt);
          return true;
        case "model_call_started":
          onModelCallStarted(evt);
          return true;
        case "model_call_ended":
          onModelCallEnded(evt);
          return true;
        case "llm_input":
          onLlmInput(evt);
          return true;
        case "llm_output":
          onLlmOutput(evt);
          return true;
        case "before_agent_finalize":
          onBeforeAgentFinalize(evt);
          return true;
        case "agent_end":
          onAgentEnd(evt);
          return true;
        case "before_tool_call":
          onBeforeToolCall(evt);
          return true;
        case "after_tool_call":
          onAfterToolCall(evt);
          return true;
        default:
          return false;
      }
    } catch (err) {
      logger?.error?.(
        `langfuse-bridge: hook handler failed (${name}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  function sweep(nowMs = now()) {
    const cutoff = nowMs - ttlMs;
    for (const [runId, lastMs] of ignoredRuns) {
      if (lastMs < cutoff) ignoredRuns.delete(runId);
    }
    for (const [traceId, lastMs] of ignoredTraces) {
      if (lastMs < cutoff) ignoredTraces.delete(traceId);
    }
    for (const entry of [...live]) {
      if (entry.lastMs >= cutoff) continue;
      if (entry.ended) forget(entry);
      else if (entry.kind === "root") finalizeTrace(entry);
      else endEntry(entry, entry.completedMs ?? nowMs);
    }
    for (const [runId, entries] of generationsByRun) {
      const retained = entries.filter((entry) => live.has(entry));
      if (retained.length > 0) generationsByRun.set(runId, retained);
      else generationsByRun.delete(runId);
    }
    for (const info of new Set([
      ...subagentsByRun.values(),
      ...subagentsBySession.values(),
    ])) {
      const childRoot = info.runId ? rootsByRun.get(info.runId) : undefined;
      if (info.lastMs >= cutoff || (childRoot && !childRoot.ended)) continue;
      if (info.runId && subagentsByRun.get(info.runId) === info) {
        subagentsByRun.delete(info.runId);
      }
      if (
        info.childSessionKey &&
        subagentsBySession.get(info.childSessionKey) === info
      ) {
        subagentsBySession.delete(info.childSessionKey);
      }
    }
  }

  function flushAll() {
    ignoredRuns.clear();
    ignoredTraces.clear();
    for (const entry of [...live]) {
      if (entry.kind === "root" && !entry.ended) finalizeTrace(entry);
    }
    const time = now();
    for (const entry of [...live]) {
      if (entry.ended) forget(entry);
      else endEntry(entry, entry.completedMs ?? time);
    }
    generationsByRun.clear();
    subagentsByRun.clear();
    subagentsBySession.clear();
  }

  return { handle, handleHook, sweep, flushAll };
}
