"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Drawer, Grid, Spin } from "antd";
import { api } from "../../../lib/client";
import { formatZonedTime } from "../../../lib/format";
import { StatusTag } from "../../components/status";
import type { Level } from "../../components/status";
import { COPY } from "./copy";
import { reasonLabel } from "./types";
import type { ChannelActionListResponse, ChannelActionRecord } from "./types";

type Props = {
  open: boolean;
  ownStationId: string;
  tz?: string;
  onClose: () => void;
  onRequestRestore: (channelId: number, channelName: string) => void;
};

function levelOfStatus(status: string): Level {
  if (status === "confirmed") return "good";
  if (status === "partial" || status === "unconfirmed" || status === "pending" || status === "sending") return "warn";
  if (status === "failed") return "crit";
  return "muted";
}

function statusShort(code: number | null | undefined): string {
  if (code == null) return "—";
  return COPY.actions.statusShort[code] || String(code);
}

export function ChannelHealthActionsDrawer({ open, ownStationId, tz, onClose, onRequestRestore }: Props) {
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const [items, setItems] = useState<ChannelActionRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    async (cursor?: string | null) => {
      if (!open || !ownStationId) return;
      const seq = ++loadSeqRef.current;
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ ownStationId });
        if (cursor) qs.set("cursor", cursor);
        const res = (await api(`/api/channel-health/actions?${qs}`)) as ChannelActionListResponse;
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        setItems((prev) => (cursor ? [...prev, ...(res.items || [])] : res.items || []));
        setNextCursor(res.nextCursor ?? null);
      } catch {
        if (!aliveRef.current || seq !== loadSeqRef.current) return;
        setError(COPY.actions.historyLoadFailed);
      } finally {
        if (aliveRef.current && seq === loadSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [open, ownStationId],
  );

  useEffect(() => {
    if (open) void load(null);
  }, [open, load]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 560}
      title={
        <div>
          <div>{COPY.actions.historyTitle}</div>
          <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
            {COPY.actions.historySubtitle}
          </div>
        </div>
      }
      extra={
        <Button size="small" loading={loading} onClick={() => void load(null)}>
          刷新
        </Button>
      }
    >
      {loading && items.length === 0 ? (
        <div style={{ padding: 36, textAlign: "center" }}>
          <Spin />
        </div>
      ) : error ? (
        <div className="jy-ch-act-notice jy-ch-act-notice--crit">{error}</div>
      ) : items.length === 0 ? (
        <div className="jy-ch-field-hint">{COPY.actions.historyEmpty}</div>
      ) : (
        <div className="jy-ch-act-history">
          {items.map((rec) => (
            <div key={rec.id} className="jy-ch-act-card">
              <div className="jy-ch-act-card-head">
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <StatusTag level={rec.action === "drain" ? "warn" : "good"}>
                    {COPY.actions.actionKindLabel[rec.action] || rec.action}
                  </StatusTag>
                  <StatusTag level={levelOfStatus(rec.status)}>
                    {COPY.actions.actionStatusLabel[rec.status] || rec.status}
                  </StatusTag>
                  <span className="jy-ch-sub">
                    {COPY.actions.historyActorPrefix}：{rec.actor}
                  </span>
                </div>
                <span className="jy-ch-sub jy-ch-num">{formatZonedTime(rec.createdAtMs, tz)}</span>
              </div>
              <div className="jy-ch-act-card-items">
                {rec.items.map((item) => {
                  const itemError = item.code === "ACCESS_TOKEN_SCOPE_DENIED" && item.scope
                    ? COPY.actions.scopeMissingHint(item.scope)
                    : item.code ? reasonLabel(item.code) || item.code : "";
                  return (
                    <div key={item.channelId} className="jy-ch-act-card-row">
                      <div className="jy-ch-act-item-main">
                        <div className="jy-ch-name">
                          {item.name || COPY.actions.channelIdTag(item.channelId)}{" "}
                          <span className="jy-ch-sub">#{item.channelId}</span>
                        </div>
                        <div className="jy-ch-sub" style={{ maxWidth: "100%" }}>
                          {COPY.actions.targetStatusLabel}：{statusShort(item.fromStatus)} → {statusShort(item.toStatus)} · {COPY.actions.observedStatusLabel}：{statusShort(item.observedStatus)}
                          {item.coverageCounts
                            ? ` · ${COPY.actions.historyCoverageBrief(item.coverageCounts.covered_verified, item.coverageCounts.covered_unprobed)}`
                            : ""}
                          {itemError ? ` · ${itemError}` : ""}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <StatusTag level={levelOfStatus(item.state)}>
                          {COPY.actions.itemStateLabel[item.state] || item.state}
                        </StatusTag>
                        {rec.action === "drain" && item.state === "confirmed" && (
                          <Button
                            size="small"
                            onClick={() => onRequestRestore(item.channelId, item.name || COPY.actions.channelIdTag(item.channelId))}
                          >
                            {COPY.actions.historyCheckRestore}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {nextCursor && (
            <div className="jy-ch-more-row">
              <Button size="small" loading={loadingMore} onClick={() => void load(nextCursor)}>
                {COPY.loadMoreRecords}
              </Button>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
