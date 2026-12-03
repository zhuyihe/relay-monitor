import type { Level } from "../../components/status";
import { COPY } from "./copy";

export type HealthState =
  | "auto_disabled"
  | "failing"
  | "slow"
  | "needs_model"
  | "healthy"
  | "unknown"
  | "paused"
  | "disabled";

export type ChannelUpstream = { id: string; name: string };
export type ChannelRunway = { days: number | null; level?: string; state?: string } | null;

export type ChannelModelRow = {
  model: string;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability24h: number | null;
  heartbeat: string;
};

export type ChannelHealthItem = {
  channelId: number;
  name: string;
  channelStatus: number;
  statusTime: number | null;
  autoBan: boolean | null;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  effectiveModel: string | null;
  effectiveModels: string[];
  modelSource: "custom" | "newapi" | "auto" | "allowlist" | null;
  autoEnabled: boolean;
  customTestModels: string[];
  failedModels: string[];
  modelCount: number;
  failedModelCount: number;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability24h: number | null;
  heartbeat: string;
  models?: ChannelModelRow[];
  upstream: ChannelUpstream | null;
  runway: ChannelRunway;
  attribution: { upstreamAccountId: string; sharedKeyId: string | null } | null;
};

export type ChannelHealthIncident = {
  id: string;
  level: "upstream" | "key";
  healthState: "auto_disabled" | "failing";
  channelCount: number;
  channelIds: number[];
  upstream: ChannelUpstream | null;
};

export type ChannelHealthListResponse = {
  asOf: number;
  catalogueSyncedAt: number;
  heartbeatStartMs: number;
  heartbeatStepMs: number;
  monitoredCount?: number;
  totalCandidateCount?: number;
  upstreams?: ChannelUpstream[];
  summary: Record<string, number>;
  incidents: ChannelHealthIncident[];
  items: ChannelHealthItem[];
  nextCursor: string | null;
};

export type ChannelHealthCandidate = {
  channelId: number;
  name: string;
  channelStatus: number;
  upstream: ChannelUpstream | null;
  modelCount: number;
  customModelCount: number;
  monitored: boolean;
};

export type ChannelHealthCandidatesResponse = {
  asOf: number;
  catalogueSyncedAt: number;
  items: ChannelHealthCandidate[];
};

export type ModelHealthSummary = {
  model: string;
  healthState: HealthState;
  reasonCode: string | null;
  reasonDetail?: string | null;
  latencyMs: number | null;
  observedAtMs: number | null;
  availability: number | null;
};

export type HealthSeriesPoint = {
  slotMs: number;
  observedAtMs: number;
  latencyMs: number | null;
  outcome: number;
  reasonCode: string | null;
};

export type HealthAttemptRecord = {
  channelId: number;
  triggerKind: number;
  slotMs: number;
  attemptNo: number;
  observedAtMs: number;
  model: string;
  outcome: number;
  latencyMs: number | null;
  reasonCode: string | null;
  reasonDetail?: string | null;
};

export type ChannelHealthDetailResponse = {
  asOf: number;
  range: "24h" | "7d";
  startMs: number;
  summary: Omit<ChannelHealthItem, "availability24h" | "heartbeat">;
  supportedModels: string[];
  maxModels: number;
  modelSummaries: ModelHealthSummary[];
  series: HealthSeriesPoint[];
  observedSlots: number;
  successfulSlots: number;
  availability: number | null;
  records: HealthAttemptRecord[];
  nextCursor: string | null;
};

export type ChannelHealthSettings = {
  channelHealthEnabled: boolean;
  channelHealthIntervalMinutes: number;
  channelHealthTimeoutMs: number;
  channelHealthSlowMs: number;
  channelHealthProbeUserId: string | null;
};

export function levelOfHealthState(state: string): Level {
  if (state === "failing" || state === "auto_disabled") return "crit";
  if (state === "slow" || state === "needs_model") return "warn";
  if (state === "healthy") return "good";
  return "muted";
}

export function levelOfOutcome(outcome: number): Level {
  if (outcome === 3) return "crit";
  if (outcome === 2) return "warn";
  if (outcome === 1) return "good";
  return "muted";
}

export function labelOfOutcome(outcome: number): string {
  if (outcome === 1) return COPY.stateLabel.healthy;
  if (outcome === 2) return COPY.stateLabel.slow;
  if (outcome === 3) return COPY.stateLabel.failing;
  return COPY.stateLabel.unknown;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

export function formatAvailability(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const pct = value * 100;
  return `${pct === 100 || pct === 0 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function reasonLabel(code: string | null | undefined): string {
  if (!code) return "";
  return COPY.reasonText[code] || "";
}
