const UTILITY_PURPOSES = new Set([
  "isolated-completion",
  "session-activity-summary",
  "session-observer",
  "conversation-label",
  "composer-prediction",
  "progress-narration",
  "transcript-summary",
  "skill-diet",
]);

const MODEL_CALL_EVENTS = new Set([
  "model.call.started",
  "model.call.completed",
  "model.call.error",
  "model_call_started",
  "model_call_ended",
]);

function modelRef(value) {
  if (typeof value !== "string") return "";
  const ref = value.trim().toLowerCase();
  // Preserve OpenClaw's model version and quantization suffixes.
  const profile = /@(?!\d{8}(?:@|$)|(?:i?q\d+(?:_[a-z0-9]+)*|\d+bit)(?:@|$))[^/]+$/i;
  return ref.replace(profile, "");
}

function configuredUtilityModels(agents) {
  const aliases = new Map();
  for (const [ref, model] of Object.entries(agents?.defaults?.models ?? {})) {
    if (typeof model?.alias === "string") {
      aliases.set(model.alias.trim().toLowerCase(), modelRef(ref));
    }
  }

  const models = new Set();
  const list = Array.isArray(agents?.list) ? agents.list : [];
  for (const agent of [agents?.defaults, ...Object.values(agents?.entries ?? {}), ...list]) {
    const setting = agent?.utilityModel;
    const fallbacks = Array.isArray(setting?.fallbacks) ? setting.fallbacks : [];
    const refs = typeof setting === "string" ? [setting] : [setting?.primary, ...fallbacks];
    for (const ref of refs) {
      const model = modelRef(ref);
      if (model) models.add(aliases.get(model) ?? model);
    }
  }
  return models;
}

function isDetachedCall(evt) {
  if (evt.sessionKey || evt.channel) return false;
  if (!evt.runId) return !evt.sessionId;

  // A prepared one-shot request uses its call ID as its run ID. The isolated
  // Claude CLI path instead uses its temporary session ID as its run ID.
  return evt.sessionId
    ? evt.runId === evt.sessionId && evt.api === "claude-code" && evt.observationUnit === "turn"
    : evt.runId === evt.callId;
}

export function createUtilityEventFilter(gatewayConfig) {
  const models = configuredUtilityModels(gatewayConfig?.agents);
  return (evt, type) => {
    if (!evt) return false;
    if (evt.utilityAttemptId || UTILITY_PURPOSES.has(evt.purpose) || UTILITY_PURPOSES.has(evt.trigger)) {
      return true;
    }
    if (evt.purpose === "plugin-completion" || typeof evt.model !== "string") return false;

    if (type === "model.usage") {
      if (evt.runId || evt.sessionId || evt.sessionKey || evt.channel || evt.trace?.traceId || evt.traceId) {
        return false;
      }
    } else if (!MODEL_CALL_EVENTS.has(type) || !isDetachedCall(evt)) {
      return false;
    }

    const model = evt.model.trim().toLowerCase();
    const provider = typeof evt.provider === "string" ? evt.provider.trim().toLowerCase() : "";
    return models.has(model) || Boolean(provider && models.has(`${provider}/${model}`));
  };
}
