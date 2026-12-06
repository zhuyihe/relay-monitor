"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Button, Checkbox, Drawer, Grid, Input, Popconfirm, Spin, Switch, Tooltip } from "antd";
import { api } from "../../../lib/client";
import { formatZonedTime } from "../../../lib/format";
import { StatusTag } from "../../components/status";
import { COPY } from "./copy";
import {
  formatAvailability,
  formatLatency,
  labelOfOutcome,
  levelOfHealthState,
  levelOfOutcome,
  reasonLabel,
} from "./types";
import type { ChannelHealthDetailResponse, ChannelHealthIncident, HealthAttemptRecord } from "./types";
import type { ActionModalRequest } from "./action-modal";

type Props = {
  open: boolean;
  ownStationId: string;
  channelId: number | null;
  initialModel?: string | null;
  refreshTick: number;
  tz?: string;
  incident?: ChannelHealthIncident | null;
  probing: boolean;
  probingModel?: string | null;
  onClose: () => void;
  onProbe: (channelId: number, model?: string) => Promise<void>;
  onConfigSaved: () => void;
  onRequestAction?: (req: ActionModalRequest) => void;
};

export function ChannelHealthDetailDrawer({
  open,
  ownStationId,
  channelId,
  initialModel,
  refreshTick,
  tz,
  incident,
  probing,
  probingModel,
  onClose,
  onProbe,
  onConfigSaved,
  onRequestAction,
}: Props) {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  const [range, setRange] = useState<"24h" | "7d">("24h");
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChannelHealthDetailResponse | null>(null);
  const [records, setRecords] = useState<HealthAttemptRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [modelSearch, setModelSearch] = useState("");

  const loadDetail = useCallback(
    async (cursor?: string | null) => {
      if (!open || !ownStationId || !channelId) return;
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      try {
        const qs = new URLSearchParams({ ownStationId, range });
        if (selectedModel) qs.set("model", selectedModel);
        if (cursor) qs.set("cursor", cursor);
        const res = (await api(`/api/channel-health/${channelId}?${qs}`)) as ChannelHealthDetailResponse;
        setDetail(res);
        setRecords((prev) => (cursor ? [...prev, ...res.records] : res.records));
        setNextCursor(res.nextCursor);
      } catch {
        if (!cursor) setDetail(null);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [open, ownStationId, channelId, range, selectedModel, refreshTick],
  );

  useEffect(() => {
    if (!open) return;
    setSelectedModel(initialModel ?? null);
    setModelSearch("");
  }, [open, channelId, initialModel]);

  useEffect(() => {
    loadDetail(null);
  }, [loadDetail]);

  const updateConfig = async (patch: { autoEnabled?: boolean; testModels?: string[] | null }) => {
    if (!ownStationId || !channelId || savingConfig) return;
    setSavingConfig(true);
    try {
      await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PATCH",
        body: patch,
      });
      message.success(COPY.drawer.saved);
      onConfigSaved();
      await loadDetail(null);
    } catch {
      message.error(COPY.drawer.saveFailed);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRemoveFromWatchlist = async () => {
    if (!ownStationId || !channelId || savingConfig) return;
    setSavingConfig(true);
    try {
      await api(`/api/channel-health/${channelId}/config?ownStationId=${encodeURIComponent(ownStationId)}`, {
        method: "PATCH",
        body: { monitored: false },
      });
      message.success(COPY.drawer.removed);
      onConfigSaved();
      onClose();
    } catch {
      message.error(COPY.drawer.removeFailed);
    } finally {
      setSavingConfig(false);
    }
  };

  const toggleModel = (model: string, checked: boolean) => {
    if (!detail) return;
    const supported = new Set(detail.supportedModels || []);
    // 先剔除已从渠道下线的历史自定义模型，避免保存时被后端拒绝
    const current = (detail.summary.customTestModels || []).filter((m) => supported.has(m));
    const max = detail.maxModels || 5;
    if (checked) {
      if (current.length >= max) {
        message.warning(COPY.drawer.maxModelsReached(max));
        return;
      }
      updateConfig({ testModels: current.includes(model) ? current : [...current, model] });
    } else {
      const next = current.filter((m) => m !== model);
      updateConfig({ testModels: next.length ? next : null });
    }
  };

  const filteredSupported = useMemo(() => {
    const all = detail?.supportedModels || [];
    const q = modelSearch.trim().toLowerCase();
    return q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
  }, [detail?.supportedModels, modelSearch]);

  const maxLatency = useMemo(() => {
    const vals = (detail?.series || []).map((p) => p.latencyMs || 0).filter((v) => v > 0);
    return Math.max(1000, ...vals);
  }, [detail?.series]);

  const summary = detail?.summary;
  const supportedSet = useMemo(() => new Set(detail?.supportedModels || []), [detail?.supportedModels]);
  const rawCustomSelected = summary?.customTestModels || [];
  const customSelected = useMemo(
    () => rawCustomSelected.filter((m) => supportedSet.has(m)),
    [rawCustomSelected, supportedSet],
  );
  const staleCustomCount = rawCustomSelected.length - customSelected.length;
  const maxModels = detail?.maxModels || 5;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 540}
      title={
        summary ? (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>{summary.name}</span>
              <StatusTag level={levelOfHealthState(summary.healthState)}>
                {COPY.stateLabel[summary.healthState] || summary.healthState}
              </StatusTag>
            </div>
            <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
              {summary.upstream?.name || COPY.unboundUpstream}
              {summary.runway?.days != null ? ` · ${COPY.runwayPrefix} ${COPY.runwayDays(summary.runway.days)}` : ""}
            </div>
          </div>
        ) : (
          COPY.drawer.modelsTitle
        )
      }
      extra={
        summary ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {onRequestAction && summary.channelStatus === 1 && summary.healthState === "failing" && (
              <Button
                size="small"
                danger
                onClick={() =>
                  onRequestAction({
                    action: "drain",
                    channelIds: [summary.channelId],
                    titleHint: `${summary.name}（#${summary.channelId}）`,
                  })
                }
              >
                {COPY.actions.drainBtn}
              </Button>
            )}
            {onRequestAction && summary.consoleDrained && (
              <Button
                size="small"
                type="primary"
                ghost
                onClick={() =>
                  onRequestAction({
                    action: "restore",
                    channelId: summary.channelId,
                    titleHint: `${summary.name}（#${summary.channelId}）`,
                  })
                }
              >
                {COPY.actions.restoreBtn}
              </Button>
            )}
            <Button
              type="primary"
              size="small"
              loading={probing && !probingModel}
              disabled={probing}
              onClick={async () => {
                await onProbe(summary.channelId);
                await loadDetail(null);
              }}
            >
              {summary.effectiveModels.length > 1 ? COPY.probeAllBtn : COPY.probeSingleBtn}
            </Button>
          </div>
        ) : null
      }
    >
      {loading && !detail ? (
        <div style={{ padding: 40, textAlign: "center" }}>
          <Spin />
        </div>
      ) : !detail || !summary ? null : (
        <div>
          {incident && (
            <div className="jy-ch-banner jy-ch-banner--crit" style={{ marginBottom: 14 }}>
              <span>
                {incident.level === "upstream" && incident.upstream?.name
                  ? COPY.drawer.attrUpstream(incident.upstream.name)
                  : COPY.drawer.attrKey}
              </span>
            </div>
          )}

          {/* 已监测模型拆解 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>
                {COPY.drawer.modelsTitle}（{detail.modelSummaries.length}）
              </span>
              {selectedModel && (
                <Button type="link" size="small" onClick={() => setSelectedModel(null)}>
                  {COPY.drawer.allModelsChip}
                </Button>
              )}
            </div>
            {detail.modelSummaries.length === 0 ? (
              <div className="jy-ch-field-hint">
                {summary.modelSource === "custom" ? COPY.drawer.customOfflineHint : COPY.drawer.autoModelHint}
              </div>
            ) : (
              <div className="jy-ch-model-list">
                {detail.modelSummaries.map((ms) => {
                  const active = selectedModel === ms.model;
                  const reason = reasonLabel(ms.reasonCode);
                  return (
                    <div
                      key={ms.model}
                      className={`jy-ch-model-row${active ? " is-active" : ""}`}
                      onClick={() => setSelectedModel(active ? null : ms.model)}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="jy-ch-model">{ms.model}</div>
                        {(reason || ms.reasonDetail) && (
                          <Tooltip title={ms.reasonDetail || reason}>
                            <div className="jy-ch-sub">
                              {reason}
                              {ms.reasonDetail ? `${reason ? "：" : ""}${ms.reasonDetail}` : ""}
                            </div>
                          </Tooltip>
                        )}
                      </div>
                      <div className="jy-ch-model-row-r">
                        <span className="jy-ch-sub jy-ch-num">{formatLatency(ms.latencyMs)}</span>
                        <StatusTag level={levelOfHealthState(ms.healthState)}>
                          {COPY.stateLabel[ms.healthState] || ms.healthState}
                        </StatusTag>
                        <Button
                          size="small"
                          loading={probing && probingModel === ms.model}
                          disabled={probing}
                          onClick={async (e) => {
                            e.stopPropagation();
                            await onProbe(summary.channelId, ms.model);
                            await loadDetail(null);
                          }}
                        >
                          {COPY.probeBtn}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 趋势与指标 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.trendTitle}</span>
              <div className="jy-ch-pills">
                <button
                  type="button"
                  className={`jy-ch-pill${range === "24h" ? " is-active" : ""}`}
                  onClick={() => setRange("24h")}
                >
                  {COPY.drawer.range24h}
                </button>
                <button
                  type="button"
                  className={`jy-ch-pill${range === "7d" ? " is-active" : ""}`}
                  onClick={() => setRange("7d")}
                >
                  {COPY.drawer.range7d}
                </button>
              </div>
            </div>

            <div className="jy-ch-kpi-grid" style={{ marginBottom: 10 }}>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiAvail}</div>
                <div className="jy-ch-kpi-v">{formatAvailability(detail.availability)}</div>
              </div>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiLatency}</div>
                <div className="jy-ch-kpi-v">{formatLatency(summary.latencyMs)}</div>
              </div>
              <div className="jy-ch-kpi">
                <div className="jy-ch-kpi-k">{COPY.drawer.kpiCount}</div>
                <div className="jy-ch-kpi-v">
                  {summary.effectiveModels.length} / {maxModels}
                </div>
              </div>
            </div>

            {detail.series.length === 0 ? (
              <div className="jy-ch-field-hint">{COPY.drawer.trendEmpty}</div>
            ) : (
              <div className="jy-ch-bars">
                {detail.series.slice(-48).map((pt) => {
                  const pct =
                    pt.outcome === 3
                      ? 88
                      : pt.latencyMs != null
                        ? Math.max(14, Math.min(96, Math.round((pt.latencyMs / maxLatency) * 92)))
                        : 12;
                  const tip = `${formatZonedTime(pt.observedAtMs, tz)} · ${labelOfOutcome(pt.outcome)}${pt.latencyMs != null ? ` · ${formatLatency(pt.latencyMs)}` : ""}`;
                  return (
                    <Tooltip key={`${pt.slotMs}-${pt.observedAtMs}`} title={tip}>
                      <span className={`jy-ch-bar jy-ch-bar--${pt.outcome}`} style={{ height: `${pct}%` }} />
                    </Tooltip>
                  );
                })}
              </div>
            )}
          </div>

          {/* 最近探测记录 */}
          <div className="jy-ch-drawer-sec">
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.recordsTitle}</span>
            </div>
            {records.length === 0 ? (
              <div className="jy-ch-field-hint">{COPY.drawer.recordsEmpty}</div>
            ) : (
              <>
                <table className="jy-ch-rec-table">
                  <tbody>
                    {records.map((rec) => (
                      <tr key={`${rec.slotMs}-${rec.triggerKind}-${rec.attemptNo}-${rec.model}`}>
                        <td>{formatZonedTime(rec.observedAtMs, tz)}</td>
                        <td>{rec.triggerKind === 1 ? COPY.drawer.triggerManual : COPY.drawer.triggerScheduled}</td>
                        <td className="jy-ch-model">{rec.model}</td>
                        <td>
                          <Tooltip title={rec.reasonDetail || reasonLabel(rec.reasonCode) || undefined}>
                            <span>
                              <StatusTag level={levelOfOutcome(rec.outcome)}>{labelOfOutcome(rec.outcome)}</StatusTag>
                            </span>
                          </Tooltip>
                        </td>
                        <td className="jy-ch-num">{formatLatency(rec.latencyMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {nextCursor && (
                  <div className="jy-ch-more-row">
                    <Button size="small" loading={loadingMore} onClick={() => loadDetail(nextCursor)}>
                      {COPY.loadMoreRecords}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 本渠道探测设置：开关 + 多模型勾选 */}
          <div className="jy-ch-drawer-sec" style={{ borderTop: "1px solid var(--jy-rule)", paddingTop: 16 }}>
            <div className="jy-ch-drawer-title">
              <span>{COPY.drawer.configTitle}</span>
            </div>

            <div className="jy-ch-field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontSize: 13 }}>{COPY.drawer.autoSwitch}</div>
                {summary.channelStatus === 2 && <div className="jy-ch-field-hint">{COPY.drawer.autoDisabledHint}</div>}
              </div>
              <Switch
                checked={summary.autoEnabled}
                disabled={savingConfig}
                onChange={(checked) => updateConfig({ autoEnabled: checked })}
              />
            </div>

            <div className="jy-ch-field">
              <div className="jy-ch-picker-head">
                <span className="jy-ch-field-label" style={{ marginBottom: 0 }}>
                  {COPY.drawer.modelPickerLabel(customSelected.length, maxModels)}
                </span>
                {(customSelected.length > 0 || staleCustomCount > 0) && (
                  <Button
                    type="link"
                    size="small"
                    disabled={savingConfig}
                    onClick={() => updateConfig({ testModels: null })}
                  >
                    {COPY.drawer.clearCustomModels}
                  </Button>
                )}
              </div>
              {staleCustomCount > 0 && (
                <div className="jy-ch-field-hint" style={{ color: "var(--jy-warn)", marginBottom: 6 }}>
                  {COPY.drawer.staleCustomNotice(staleCustomCount)}
                </div>
              )}
              <div className="jy-ch-field-hint" style={{ marginBottom: 8 }}>
                {COPY.drawer.modelPickerHint}
              </div>

              {detail.supportedModels.length === 0 ? (
                <div className="jy-ch-field-hint">{COPY.drawer.noSupportedModels}</div>
              ) : (
                <>
                  {detail.supportedModels.length > 8 && (
                    <Input
                      allowClear
                      size="small"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder={COPY.drawer.modelSearchPlaceholder}
                      style={{ marginBottom: 8 }}
                    />
                  )}
                  <div className="jy-ch-picker">
                    {filteredSupported.map((m) => {
                      const checked = customSelected.includes(m);
                      const disabled = savingConfig || (!checked && customSelected.length >= maxModels);
                      return (
                        <label key={m} className="jy-ch-picker-item">
                          <Checkbox
                            checked={checked}
                            disabled={disabled}
                            onChange={(e) => toggleModel(m, e.target.checked)}
                          >
                            <span className="jy-ch-model">{m}</span>
                          </Checkbox>
                        </label>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <div style={{ marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--jy-rule-soft)" }}>
              <Popconfirm
                title={COPY.drawer.removeConfirmTitle}
                description={COPY.drawer.removeConfirmDesc}
                onConfirm={handleRemoveFromWatchlist}
              >
                <Button danger type="text" size="small" disabled={savingConfig} style={{ paddingInline: 0 }}>
                  {COPY.drawer.removeBtn}
                </Button>
              </Popconfirm>
            </div>
          </div>
        </div>
      )}
    </Drawer>
  );
}
