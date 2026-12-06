export const CHANNEL_HEALTH_DEFAULTS = Object.freeze({
  channelHealthEnabled: false,
  channelHealthIntervalMinutes: 30,
  channelHealthTimeoutMs: 8000,
  channelHealthSlowMs: 3000,
});

export const CHANNEL_HEALTH_LIMITS = Object.freeze({
  channelHealthIntervalMinutes: [10, 1440],
  channelHealthTimeoutMs: [1000, 30000],
  channelHealthSlowMs: [1, 30000],
});

export const HEARTBEAT_STEP_MS = 1800000;
export const CHANNEL_HEALTH_DAY_MS = 86400000;
export const CHANNEL_HEALTH_MODEL_MAX = 128;
export const CHANNEL_HEALTH_MAX_MODELS = 5;
export const CHANNEL_HEALTH_ACTION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const CHANNEL_HEALTH_STATES = Object.freeze([
  "auto_disabled", "failing", "slow", "needs_model", "healthy", "unknown", "paused", "disabled",
]);
export const CHANNEL_HEALTH_STATE_GROUPS = Object.freeze({
  attention: ["auto_disabled", "failing", "slow", "needs_model"],
  incidents: ["auto_disabled", "failing"],
  degraded: ["slow", "needs_model"],
  inactive: ["paused", "disabled", "unknown"],
});
export const CHANNEL_HEALTH_TRIGGER = Object.freeze({ scheduled: 0, manual: 1 });
export const CHANNEL_HEALTH_OUTCOME = Object.freeze({ unavailable: 0, healthy: 1, slow: 2, failing: 3 });
export const CHANNEL_HEALTH_FAILURE_CODES = new Set([
  "TIMEOUT", "NO_USABLE_KEY", "UPSTREAM_REJECTED", "UPSTREAM_NO_CHANNEL", "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_AUTH_FAILED", "UPSTREAM_QUOTA_EXCEEDED", "UPSTREAM_SERVER_ERROR",
]);
export const CHANNEL_HEALTH_PENDING_JOB_STATES = Object.freeze(["queued", "running", "waiting"]);

export function channelHealthModelState(state, model) {
  const models = state?.models;
  return models && Object.hasOwn(models, model) ? models[model] : undefined;
}
