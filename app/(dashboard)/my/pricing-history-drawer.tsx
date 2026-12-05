"use client";
// 改价记录抽屉：按时间查看每次从控制台发起的改价与恢复，支持预检逐项冲突后再安全恢复。
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Drawer, Grid, Modal } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { formatZonedTime } from "../../../lib/format";
import { ErrorDetail } from "../../components/error-detail";
import { StatusText } from "../../components/status";
import type { Level } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import { EMPTY } from "../../../lib/format";
import { formatPriceCny, formatRatioText, hasRevertibleChanges } from "./pricing-format";
import type {
  GroupPricingData,
  GroupPricingRevision,
  RollbackPreview,
  UserAssignmentRecord,
} from "./pricing-format";

const STATUS_LEVEL: Record<string, Level> = {
  applied: "good",
  applied_post_error: "warn",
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
  refreshKey = 0,
  onClose,
  onRolledBack,
  onRevertAssignment,
  onNeedRefresh,
}: {
  open: boolean;
  channelGroup: string | null;
  baseHash: string;
  tz: string;
  refreshKey?: number;
  onClose: () => void;
  onRolledBack: (
    nextData: GroupPricingData,
    revision: GroupPricingRevision | null,
    retainedUserGroups?: string[],
    retainedChannelGroups?: string[],
  ) => void;
  onRevertAssignment?: (record: UserAssignmentRecord) => void;
  onNeedRefresh: () => void;
}) {
  const phone = Grid.useBreakpoint().md === false;
  const [tab, setTab] = useState<"pricing" | "assignments">("pricing");
  const [scope, setScope] = useState<"current" | "all">(channelGroup ? "current" : "all");
  const [revisions, setRevisions] = useState<GroupPricingRevision[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ text: string; raw?: string } | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  // 切组记录
  const [assignments, setAssignments] = useState<UserAssignmentRecord[]>([]);
  const [assignHasMore, setAssignHasMore] = useState(false);
  const [assignLoading, setAssignLoading] = useState(false);
  const [assignDisabled, setAssignDisabled] = useState(false);
  const [assignError, setAssignError] = useState<{ text: string; raw?: string } | null>(null);
  const revReqSeq = useRef(0);
  const assignReqSeq = useRef(0);

  // 回滚预检与确认态
  const [previewTarget, setPreviewTarget] = useState<GroupPricingRevision | null>(null);
  const [previewingId, setPreviewingId] = useState<number | null>(null);
  const [previewData, setPreviewData] = useState<RollbackPreview | null>(null);
  const [rollbackErr, setRollbackErr] = useState<{ text: string; raw?: string } | null>(null);
  const [rollingBack, setRollingBack] = useState(false);

  const loadList = useCallback(async (append = false, beforeId?: number) => {
    const mine = ++revReqSeq.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "20" });
      if (scope === "current" && channelGroup) qs.set("channelGroup", channelGroup);
      if (append && beforeId != null) qs.set("beforeId", String(beforeId));
      const res = await api(`/api/group-pricing/revisions?${qs.toString()}`);
      if (mine !== revReqSeq.current) return;
      const list = Array.isArray(res?.revisions) ? res.revisions : [];
      setRevisions((prev) => (append ? [...prev, ...list] : list));
      setHasMore(!!res?.hasMore);
    } catch (err: any) {
      if (mine !== revReqSeq.current) return;
      const desc = describeError(err);
      setError({ text: desc.text, raw: err?.message || desc.raw });
    } finally {
      if (mine === revReqSeq.current) setLoading(false);
    }
  }, [scope, channelGroup]);

  const loadAssignments = useCallback(async (append = false, beforeId?: number) => {
    const mine = ++assignReqSeq.current;
    setAssignLoading(true);
    setAssignDisabled(false);
    setAssignError(null);
    try {
      const qs = new URLSearchParams({ limit: "20" });
      if (append && beforeId != null) qs.set("beforeId", String(beforeId));
      const res = await api(`/api/group-pricing/assignments?${qs.toString()}`);
      if (mine !== assignReqSeq.current) return;
      const list = Array.isArray(res?.assignments) ? res.assignments : [];
      setAssignments((prev) => (append ? [...prev, ...list] : list));
      setAssignHasMore(!!res?.hasMore);
    } catch (err: any) {
      if (mine !== assignReqSeq.current) return;
      const e = err as ApiError;
      if (e.code === "USER_ASSIGN_DISABLED") {
        setAssignDisabled(true);
        setAssignments([]);
        setAssignHasMore(false);
      } else {
        const desc = describeError(e);
        setAssignError({ text: desc.text, raw: e?.message || desc.raw });
      }
    } finally {
      if (mine === assignReqSeq.current) setAssignLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!channelGroup && scope === "current") setScope("all");
  }, [channelGroup, scope]);

  useEffect(() => {
    if (!open) {
      revReqSeq.current += 1;
      assignReqSeq.current += 1;
      return;
    }
    if (tab === "pricing") {
      assignReqSeq.current += 1;
      void loadList(false);
    } else {
      revReqSeq.current += 1;
      void loadAssignments(false);
    }
    return () => {
      revReqSeq.current += 1;
      assignReqSeq.current += 1;
    };
  }, [open, tab, refreshKey, loadList, loadAssignments]);

  const startRollbackPreview = async (rev: GroupPricingRevision) => {
    setPreviewingId(rev.id);
    setRollbackErr(null);
    try {
      const res = await api("/api/group-pricing/rollback", {
        method: "POST",
        body: { revisionId: rev.id, baseHash, dryRun: true },
      });
      setPreviewTarget(rev);
      const pv = res?.preview || null;
      setPreviewData(
        pv
          ? {
            ...pv,
            retainedUserGroups: Array.isArray(res?.retainedUserGroups)
              ? res.retainedUserGroups
              : Array.isArray(pv.retainedUserGroups)
                ? pv.retainedUserGroups
                : [],
            retainedChannelGroups: Array.isArray(res?.retainedChannelGroups)
              ? res.retainedChannelGroups
              : Array.isArray(pv.retainedChannelGroups)
                ? pv.retainedChannelGroups
                : [],
          }
          : null,
      );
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
      if (res?.data) {
        onRolledBack(
          res.data,
          res.revision ?? null,
          Array.isArray(res.retainedUserGroups) ? res.retainedUserGroups : undefined,
          Array.isArray(res.retainedChannelGroups) ? res.retainedChannelGroups : undefined,
        );
      } else {
        onNeedRefresh();
        void loadList(false);
      }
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
          <div className="jy-gp-history-tabs">
            <div className="jy-seg" role="tablist" aria-label="记录类型">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "pricing"}
                className={tab === "pricing" ? "is-active" : undefined}
                onClick={() => setTab("pricing")}
              >
                {C.historyTabPricing}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "assignments"}
                className={tab === "assignments" ? "is-active" : undefined}
                onClick={() => setTab("assignments")}
              >
                {C.historyTabAssignments}
              </button>
            </div>
            {tab === "pricing" && (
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
            )}
          </div>
          <Button
            size="small"
            onClick={() => (tab === "pricing" ? void loadList(false) : void loadAssignments(false))}
            loading={tab === "pricing" ? loading : assignLoading}
          >
            刷新
          </Button>
        </div>

        {tab === "pricing" ? (
          <>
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
                  const canRollback = hasRevertibleChanges(rev);
                  const regChange = rev.changes.find((ch) => ch.target === "user_group_register");
                  return (
                    <article key={rev.id} className="jy-gp-rev-item">
                      <div className="jy-gp-rev-head">
                        <div className="jy-gp-rev-meta">
                          <strong>
                            {rev.channelGroup
                              || (regChange?.userGroup
                                ? C.historyCreateGroupTitle(regChange.userGroup)
                                : rev.changes[0]?.userGroup
                                  ? `客户组 · ${rev.changes[0].userGroup}`
                                  : "跨分组改价")}
                          </strong>
                          <span className="jy-caption">
                            {rev.kind === "rollback"
                              ? C.historyKindRollback
                              : rev.kind === "create_channel_group"
                                ? C.historyKindCreateChannel
                                : rev.kind === "channel_visibility"
                                  ? C.historyKindChannelVisibility
                                  : rev.kind === "delete_channel_group"
                                    ? C.historyKindDeleteChannel
                                    : C.historyKindApply} · {rev.actor} · {formatZonedTime(rev.createdAtMs, tz)}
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
                              <th className="r">修改前</th>
                              <th className="r">目标状态</th>
                              <th className="r">执行结果</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rev.changes.map((ch, idx) => {
                              const visibilityActionText =
                                ch.beforeDefaultUsable && ch.afterDefaultUsable
                                  ? C.historyVisibilityEditOnly
                                  : ch.afterDefaultUsable
                                    ? C.historyVisibilityAdd
                                    : C.historyVisibilityRemove;
                              const actionText = ch.target === "channel_group_visibility"
                                ? visibilityActionText
                                : ch.target === "channel_group_delete_visibility"
                                  ? `主站 · ${C.historyVisibilityRemove}`
                                  : ch.target === "channel_group_delete_ratio"
                                    ? "主站 · 移除倍率"
                                    : ch.target === "channel_group_delete_meta"
                                      ? "本控制台 · 清理记录"
                                      : ch.action === "remove"
                                        ? "移除专属项"
                                        : formatRatioText(ch.afterRatio);
                              return (
                                <tr key={`${rev.id}:${idx}`}>
                                  <td>
                                    {ch.target === "user_group_register"
                                      ? C.historyRegisterItemLabel(ch.userGroup || "")
                                      : ch.target === "channel_group_create"
                                        ? C.historyCreateChannelItemLabel
                                        : ch.target === "channel_group_visibility"
                                          ? C.historyVisibilityItemLabel
                                          : ch.target === "channel_group_delete_visibility"
                                            ? C.historyDeleteVisibilityItemLabel
                                            : ch.target === "channel_group_delete_ratio"
                                              ? C.historyDeleteRatioItemLabel
                                              : ch.target === "channel_group_delete_meta"
                                                ? C.historyDeleteMetaItemLabel
                                                : ch.target === "public"
                                                  ? "公开价"
                                                  : rev.channelGroup == null
                                                    ? `${ch.channelGroup} · ${ch.userGroup}`
                                                    : ch.userGroup}
                                  </td>
                                  <td className="r">
                                    {ch.target === "user_group_register" || ch.target === "channel_group_create"
                                      ? EMPTY
                                      : ch.target === "channel_group_visibility" || ch.target === "channel_group_delete_visibility"
                                        ? (ch.beforeDefaultUsable ? C.channelVisibilityOnText(ch.beforeDescription) : C.channelVisibilityOffText)
                                        : ch.target === "channel_group_delete_meta"
                                          ? (ch.beforeDescription || "本地标记")
                                          : formatPriceCny(ch.beforePriceCny)}
                                  </td>
                                  <td className="r">
                                    {ch.target === "user_group_register"
                                      ? EMPTY
                                      : ch.target === "channel_group_visibility"
                                        ? (ch.afterDefaultUsable ? C.channelVisibilityOnText(ch.afterDescription) : C.channelVisibilityOffText)
                                        : ch.target === "channel_group_delete_visibility"
                                          ? C.channelVisibilityOffText
                                          : ch.target === "channel_group_delete_ratio"
                                            ? "移除倍率键"
                                            : ch.target === "channel_group_delete_meta"
                                              ? "清理本地记录"
                                              : ch.action === "remove"
                                                ? `恢复公开（${formatPriceCny(ch.effectiveAfterPriceCny)}）`
                                                : formatPriceCny(ch.afterPriceCny)}
                                  </td>
                                  <td className="r">
                                    {ch.applied === false ? (
                                      <StatusText level="crit">{actionText}（未写入）</StatusText>
                                    ) : ch.applied === null ? (
                                      <StatusText level="warn">{actionText}（待确认）</StatusText>
                                    ) : (
                                      actionText
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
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
          </>
        ) : (
          <>
            {assignDisabled && (
              <Alert
                type="info"
                showIcon
                title={C.historyAssignDisabled}
                style={{ marginBottom: 16 }}
              />
            )}

            {assignError && (
              <Alert
                type="error"
                showIcon
                title={assignError.text}
                description={assignError.raw ? <ErrorDetail raw={assignError.raw} /> : undefined}
                style={{ marginBottom: 16 }}
              />
            )}

            {!assignLoading && !assignDisabled && assignments.length === 0 && !assignError ? (
              <p className="jy-gp-empty">{C.historyAssignEmpty}</p>
            ) : (
              <div className="jy-gp-rev-list">
                {assignments.map((rec) => {
                  const canRevert =
                    (rec.status === "applied" || rec.status === "applied_post_error")
                    && rec.fromGroup !== rec.toGroup
                    && !!onRevertAssignment;
                  return (
                    <article key={rec.id} className="jy-gp-rev-item">
                      <div className="jy-gp-rev-head">
                        <div className="jy-gp-rev-meta">
                          <strong>{rec.username}</strong>
                          <span className="jy-caption jy-num">ID {rec.userId}</span>
                          <span className="jy-caption">
                            {rec.actor} · {formatZonedTime(rec.createdAtMs, tz)}
                          </span>
                        </div>
                        <StatusText level={STATUS_LEVEL[rec.status] || "muted"}>
                          {C.assignStatusLabel[rec.status] || rec.status}
                        </StatusText>
                      </div>
                      <div className="jy-gp-assign-arrow">
                        <span className="jy-gp-group-chip">{rec.fromGroup}</span>
                        <span className="jy-caption">→</span>
                        <span className="jy-gp-group-chip is-target">{rec.toGroup}</span>
                        {rec.observedGroup && rec.observedGroup !== rec.toGroup && (
                          <span className="jy-caption">主站实读：{rec.observedGroup}</span>
                        )}
                      </div>
                      {rec.note && <p className="jy-gp-rev-summary">{rec.note}</p>}
                      {canRevert && (
                        <div className="jy-gp-rev-actions">
                          <Button size="small" onClick={() => onRevertAssignment!(rec)}>
                            {C.revertAssignmentBtn}
                          </Button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            {assignHasMore && (
              <div className="jy-gp-load-more">
                <Button
                  loading={assignLoading}
                  onClick={() => void loadAssignments(true, assignments[assignments.length - 1]?.id)}
                >
                  {C.historyLoadMore}
                </Button>
              </div>
            )}
          </>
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

          {previewData && previewData.retainedUserGroups && previewData.retainedUserGroups.length > 0 && (
            <Alert
              type="info"
              showIcon
              title={C.rollbackRetainedTitle}
              description={C.rollbackRetainedDesc(previewData.retainedUserGroups)}
            />
          )}

          {previewData && previewData.retainedChannelGroups && previewData.retainedChannelGroups.length > 0 && (
            <Alert
              type="info"
              showIcon
              title={C.rollbackRetainedTitle}
              description={C.rollbackRetainedChannelDesc(previewData.retainedChannelGroups)}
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
                      <th className="r">当时改完的值</th>
                      <th className="r">主站当前值</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewData.conflicts.map((cf, i) => (
                      <tr key={i}>
                        <td>
                          {cf.target === "channel_group_visibility"
                            ? (previewData.channelGroup ? C.historyVisibilityItemLabel : `${cf.channelGroup} · ${C.historyVisibilityItemLabel}`)
                            : cf.target === "channel_group_create"
                              ? (cf.channelGroup || C.historyCreateChannelItemLabel)
                              : cf.target === "user_group_register"
                                ? C.historyRegisterItemLabel(cf.userGroup || "")
                                : cf.target === "public"
                                  ? (previewData.channelGroup ? "公开价" : `${cf.channelGroup} · 公开价`)
                                  : previewData.channelGroup == null
                                    ? `${cf.channelGroup} · ${cf.userGroup}`
                                    : cf.userGroup}
                        </td>
                        <td className="r">
                          {cf.reason === "group_deleted" || cf.reason === "missing_group_ratio"
                            ? EMPTY
                            : cf.target === "channel_group_visibility"
                              ? (cf.expectedDefaultUsable
                                ? C.channelVisibilityOnText(cf.expectedDescription)
                                : cf.expectedDescription
                                  ? `${C.channelVisibilityOffText}（${cf.expectedDescription}）`
                                  : C.channelVisibilityOffText)
                              : cf.expectedRatio == null
                                ? "无专属价"
                                : formatRatioText(cf.expectedRatio)}
                        </td>
                        <td className="r">
                          {cf.reason === "group_deleted"
                            ? C.rollbackConflictGroupDeleted
                            : cf.reason === "missing_group_ratio"
                              ? C.rollbackConflictMissingRatio
                              : cf.target === "channel_group_visibility"
                                ? (cf.currentDefaultUsable
                                  ? C.channelVisibilityOnText(cf.currentDescription)
                                  : cf.currentDescription
                                    ? `${C.channelVisibilityOffText}（${cf.currentDescription}）`
                                    : C.channelVisibilityOffText)
                                : cf.currentRatio == null
                                  ? "无专属价"
                                  : formatRatioText(cf.currentRatio)}
                        </td>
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
                    <th className="r">写入主站</th>
                  </tr>
                </thead>
                <tbody>
                  {previewData.changes.map((ch, idx) => (
                    <tr key={idx}>
                      <td>
                        {ch.target === "channel_group_visibility"
                          ? (previewData.channelGroup ? C.historyVisibilityItemLabel : `${ch.channelGroup} · ${C.historyVisibilityItemLabel}`)
                          : ch.target === "public"
                            ? (previewData.channelGroup ? "公开价" : `${ch.channelGroup} · 公开价`)
                            : previewData.channelGroup == null
                              ? `${ch.channelGroup} · ${ch.userGroup}`
                              : ch.userGroup}
                      </td>
                      <td className="r">
                        {ch.target === "channel_group_visibility"
                          ? (ch.beforeDefaultUsable ? C.channelVisibilityOnText(ch.beforeDescription) : C.channelVisibilityOffText)
                          : formatPriceCny(ch.beforePriceCny)}
                      </td>
                      <td className="r">
                        {ch.target === "channel_group_visibility"
                          ? (ch.afterDefaultUsable ? C.channelVisibilityOnText(ch.afterDescription) : C.channelVisibilityOffText)
                          : ch.action === "remove"
                            ? `恢复公开（${formatPriceCny(ch.effectiveAfterPriceCny)}）`
                            : formatPriceCny(ch.afterPriceCny)}
                      </td>
                      <td className="r">
                        {ch.target === "channel_group_visibility"
                          ? (ch.beforeDefaultUsable && ch.afterDefaultUsable
                            ? C.historyVisibilityEditOnly
                            : ch.afterDefaultUsable
                              ? C.historyVisibilityAdd
                              : C.historyVisibilityRemove)
                          : ch.action === "remove"
                            ? "移除专属项"
                            : formatRatioText(ch.afterRatio)}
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
