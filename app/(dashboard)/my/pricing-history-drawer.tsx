"use client";
// 改价记录抽屉：按时间查看每次从控制台发起的改价与恢复，支持预检逐项冲突后再安全恢复。
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Drawer, Grid, Modal } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { formatZonedTime } from "../../../lib/format";
import { ErrorDetail } from "../../components/error-detail";
import { StatusText } from "../../components/status";
import type { Level } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import { formatPriceCny, formatRatioText } from "./pricing-format";
import type { GroupPricingData, GroupPricingRevision, RollbackPreview } from "./pricing-format";

const STATUS_LEVEL: Record<string, Level> = {
  applied: "good",
  partial: "warn",
  unverified: "warn",
  pending: "info",
  unchanged: "muted",
  failed: "crit",
};

export function PricingHistoryDrawer({
  open,
  channelGroup,
  baseHash,
  tz,
  onClose,
  onRolledBack,
  onNeedRefresh,
}: {
  open: boolean;
  channelGroup: string | null;
  baseHash: string;
  tz: string;
  onClose: () => void;
  onRolledBack: (nextData: GroupPricingData, revision: GroupPricingRevision) => void;
  onNeedRefresh: () => void;
}) {
  const phone = Grid.useBreakpoint().md === false;
  const [scope, setScope] = useState<"current" | "all">(channelGroup ? "current" : "all");
  const [revisions, setRevisions] = useState<GroupPricingRevision[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ text: string; raw?: string } | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  // 回滚预检与确认态
  const [previewTarget, setPreviewTarget] = useState<GroupPricingRevision | null>(null);
  const [previewingId, setPreviewingId] = useState<number | null>(null);
  const [previewData, setPreviewData] = useState<RollbackPreview | null>(null);
  const [rollbackErr, setRollbackErr] = useState<{ text: string; raw?: string } | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  const loadList = useCallback(async (append = false, beforeId?: number) => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "20" });
      if (scope === "current" && channelGroup) qs.set("channelGroup", channelGroup);
      if (append && beforeId != null) qs.set("beforeId", String(beforeId));
      const res = await api(`/api/group-pricing/revisions?${qs.toString()}`);
      const list = Array.isArray(res?.revisions) ? res.revisions : [];
      setRevisions((prev) => (append ? [...prev, ...list] : list));
      setHasMore(!!res?.hasMore);
    } catch (err: any) {
      const desc = describeError(err);
      setError({ text: desc.text, raw: err?.message || desc.raw });
    } finally {
      setLoading(false);
    }
  }, [scope, channelGroup]);

  useEffect(() => {
    if (!channelGroup && scope === "current") setScope("all");
  }, [channelGroup, scope]);

  useEffect(() => {
    if (open) void loadList(false);
  }, [open, loadList]);

  const startRollbackPreview = async (rev: GroupPricingRevision) => {
    setPreviewingId(rev.id);
    setRollbackErr(null);
    try {
      const res = await api("/api/group-pricing/rollback", {
        method: "POST",
        body: { revisionId: rev.id, baseHash, dryRun: true },
      });
      setPreviewTarget(rev);
      setPreviewData(res?.preview || null);
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_STALE") {
        onNeedRefresh();
        setRollbackErr({ text: C.staleDesc });
      } else {
        const desc = describeError(e);
        setRollbackErr({ text: desc.text, raw: e.message || desc.raw });
      }
      setPreviewTarget(rev);
      setPreviewData(null);
    } finally {
      setPreviewingId(null);
    }
  };

  const confirmRollback = async () => {
    if (!previewTarget || rollingBack) return;
    setRollingBack(true);
    setRollbackErr(null);
    try {
      const res = await api("/api/group-pricing/rollback", {
        method: "POST",
        body: { revisionId: previewTarget.id, baseHash },
      });
      setPreviewTarget(null);
      setPreviewData(null);
      if (res?.data && res?.revision) {
        onRolledBack(res.data, res.revision);
      } else {
        onNeedRefresh();
      }
      void loadList(false);
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_ROLLBACK_CONFLICT" && Array.isArray(e.payload?.conflicts)) {
        setPreviewData((prev) => ({
          revisionId: previewTarget.id,
          channelGroup: previewTarget.channelGroup,
          changes: prev?.changes || [],
          conflicts: e.payload.conflicts,
        }));
      } else if (e.code === "PRICING_STALE") {
        onNeedRefresh();
        setRollbackErr({ text: C.staleDesc });
      } else {
        const desc = describeError(e);
        setRollbackErr({ text: desc.text, raw: e.message || desc.raw });
      }
    } finally {
      setRollingBack(false);
    }
  };

  return (
    <>
      <Drawer
        className="jy-drawer jy-gp-history-drawer"
        open={open}
        onClose={onClose}
        size={phone ? "100%" : 640}
        title={C.historyTitle}
      >
        <div className="jy-gp-history-bar">
          <div className="jy-seg" role="tablist" aria-label="记录筛选">
            <button
              type="button"
              role="tab"
              aria-selected={scope === "current"}
              className={scope === "current" ? "is-active" : undefined}
              onClick={() => setScope("current")}
              disabled={!channelGroup}
            >
              {C.historyFilterCurrent}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "all"}
              className={scope === "all" ? "is-active" : undefined}
              onClick={() => setScope("all")}
            >
              {C.historyFilterAll}
            </button>
          </div>
          <Button size="small" onClick={() => void loadList(false)} loading={loading}>刷新</Button>
        </div>

        {error && (
          <Alert
            type="error"
            showIcon
            title={error.text}
            description={error.raw ? <ErrorDetail raw={error.raw} /> : undefined}
            style={{ marginBottom: 16 }}
          />
        )}

        {!loading && revisions.length === 0 && !error ? (
          <p className="jy-gp-empty">{C.historyEmpty}</p>
        ) : (
          <div className="jy-gp-rev-list">
            {revisions.map((rev) => {
              const isOpen = expandedId === rev.id;
              const canRollback = (rev.status === "applied" || rev.status === "partial") && rev.changes.length > 0;
              return (
                <article key={rev.id} className="jy-gp-rev-item">
                  <div className="jy-gp-rev-head">
                    <div className="jy-gp-rev-meta">
                      <strong>
                        {rev.channelGroup
                          || (rev.changes[0]?.userGroup ? `客户组 · ${rev.changes[0].userGroup}` : "跨分组改价")}
                      </strong>
                      <span className="jy-caption">
                        {rev.kind === "rollback" ? C.historyKindRollback : C.historyKindApply} · {rev.actor} · {formatZonedTime(rev.createdAtMs, tz)}
                      </span>
                    </div>
                    <StatusText level={STATUS_LEVEL[rev.status] || "muted"}>
                      {C.statusLabel[rev.status] || rev.status}
                    </StatusText>
                  </div>
                  <p className="jy-gp-rev-summary">{rev.summary}</p>
                  {rev.errorMessage && (
                    <div className="jy-gp-rev-err"><ErrorDetail raw={rev.errorMessage} /></div>
                  )}
                  <div className="jy-gp-rev-actions">
                    <button
                      type="button"
                      className="jy-my-linkbtn jy-link"
                      onClick={() => setExpandedId(isOpen ? null : rev.id)}
                    >
                      {isOpen ? "收起明细" : `查看 ${rev.changes.length} 项明细`}
                    </button>
                    {canRollback && (
                      <Button
                        size="small"
                        loading={previewingId === rev.id}
                        onClick={() => void startRollbackPreview(rev)}
                      >
                        {C.historyRollbackBtn}
                      </Button>
                    )}
                  </div>
                  {isOpen && (
                    <table className="jy-gp-preview-table jy-gp-preview-table--compact jy-num">
                      <thead>
                        <tr>
                          <th>对象</th>
                          <th className="r">改价前</th>
                          <th className="r">改价后</th>
                          <th className="r">写入倍率</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rev.changes.map((ch, idx) => (
                          <tr key={`${rev.id}:${idx}`}>
                            <td>
                              {ch.target === "public"
                                ? "公开价"
                                : rev.channelGroup == null
                                  ? `${ch.channelGroup} · ${ch.userGroup}`
                                  : ch.userGroup}
                            </td>
                            <td className="r">{formatPriceCny(ch.beforePriceCny)}</td>
                            <td className="r">
                              {ch.action === "remove"
                                ? `恢复公开（${formatPriceCny(ch.effectiveAfterPriceCny)}）`
                                : formatPriceCny(ch.afterPriceCny)}
                            </td>
                            <td className="r">
                              {ch.action === "remove" ? "移除专属项" : formatRatioText(ch.afterRatio)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {hasMore && (
          <div className="jy-gp-load-more">
            <Button
              loading={loading}
              onClick={() => void loadList(true, revisions[revisions.length - 1]?.id)}
            >
              {C.historyLoadMore}
            </Button>
          </div>
        )}
      </Drawer>

      <Modal
        open={previewTarget != null}
        onCancel={() => { if (!rollingBack) { setPreviewTarget(null); setPreviewData(null); setRollbackErr(null); } }}
        title={C.rollbackTitle}
        width={680}
        destroyOnHidden
        mask={{ closable: !rollingBack }}
        footer={
          previewData && previewData.conflicts.length === 0 && previewData.changes.length > 0 && !rollbackErr ? (
            <>
              <Button onClick={() => { setPreviewTarget(null); setPreviewData(null); }} disabled={rollingBack}>
                {C.modalCancelBtn}
              </Button>
              <Button type="primary" loading={rollingBack} onClick={() => void confirmRollback()}>
                {C.rollbackConfirmBtn}
              </Button>
            </>
          ) : (
            <Button type="primary" onClick={() => { setPreviewTarget(null); setPreviewData(null); setRollbackErr(null); }}>
              关闭
            </Button>
          )
        }
      >
        <div className="jy-gp-modal">
          <p className="jy-gp-modal-sub">{C.rollbackSub}</p>

          {rollbackErr && (
            <Alert
              type="error"
              showIcon
              title={rollbackErr.text}
              description={rollbackErr.raw ? <ErrorDetail raw={rollbackErr.raw} /> : undefined}
            />
          )}

          {previewData && previewData.conflicts.length > 0 && (
            <>
              <Alert type="warning" showIcon title={C.rollbackConflictTitle} description={C.rollbackConflictDesc} />
              <div className="jy-gp-modal-table-wrap">
                <table className="jy-gp-preview-table jy-num">
                  <thead>
                    <tr>
                      <th>冲突对象</th>
                      <th className="r">当时改完的倍率</th>
                      <th className="r">主站当前倍率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewData.conflicts.map((cf, i) => (
                      <tr key={i}>
                        <td>
                          {cf.target === "public"
                            ? (previewData.channelGroup ? "公开价" : `${cf.channelGroup} · 公开价`)
                            : previewData.channelGroup == null
                              ? `${cf.channelGroup} · ${cf.userGroup}`
                              : cf.userGroup}
                        </td>
                        <td className="r">{cf.expectedRatio == null ? "无专属价" : formatRatioText(cf.expectedRatio)}</td>
                        <td className="r">{cf.currentRatio == null ? "无专属价" : formatRatioText(cf.currentRatio)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {previewData && previewData.conflicts.length === 0 && previewData.changes.length > 0 && (
            <div className="jy-gp-modal-table-wrap">
              <table className="jy-gp-preview-table jy-num">
                <thead>
                  <tr>
                    <th>恢复对象</th>
                    <th className="r">主站当前</th>
                    <th className="r">恢复为</th>
                    <th className="r">写入主站倍率</th>
                  </tr>
                </thead>
                <tbody>
                  {previewData.changes.map((ch, idx) => (
                    <tr key={idx}>
                      <td>
                        {ch.target === "public"
                          ? (previewData.channelGroup ? "公开价" : `${ch.channelGroup} · 公开价`)
                          : previewData.channelGroup == null
                            ? `${ch.channelGroup} · ${ch.userGroup}`
                            : ch.userGroup}
                      </td>
                      <td className="r">{formatPriceCny(ch.beforePriceCny)}</td>
                      <td className="r">
                        {ch.action === "remove"
                          ? `恢复公开（${formatPriceCny(ch.effectiveAfterPriceCny)}）`
                          : formatPriceCny(ch.afterPriceCny)}
                      </td>
                      <td className="r">
                        {ch.action === "remove" ? "移除专属项" : formatRatioText(ch.afterRatio)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {previewData && previewData.conflicts.length === 0 && previewData.changes.length === 0 && !rollbackErr && (
            <p className="jy-gp-empty">这条记录涉及的价格已经与改价前一致，无需再恢复。</p>
          )}
        </div>
      </Modal>
    </>
  );
}
