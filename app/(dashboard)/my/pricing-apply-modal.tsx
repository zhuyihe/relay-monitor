"use client";
// 改价确认弹窗：同时支持「按渠道分组」与「按客户跨多渠道」两种提交模式，逐行展示变动、处理并发冲突或部分写入。
import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { ErrorDetail } from "../../components/error-detail";
import { StatusText } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import { formatPriceCny, formatRatioText, formatSignedPrice } from "./pricing-format";
import type {
  ChannelGroupPricing,
  DraftPlan,
  GroupPricingData,
  GroupPricingRevision,
  UserGroupDraftPlan,
  UserGroupPricingView,
} from "./pricing-format";

export function PricingApplyModal({
  open,
  mode = "group",
  group,
  plan,
  userGroupView,
  userPlan,
  baseHash,
  onClose,
  onApplied,
  onStaleRefresh,
}: {
  open: boolean;
  mode?: "group" | "customer";
  group?: ChannelGroupPricing | null;
  plan?: DraftPlan | null;
  userGroupView?: UserGroupPricingView | null;
  userPlan?: UserGroupDraftPlan | null;
  baseHash: string;
  onClose: () => void;
  onApplied: (nextData: GroupPricingData, revision: GroupPricingRevision) => void;
  onStaleRefresh: () => void;
}) {
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [writeDenied, setWriteDenied] = useState<{ raw?: string } | null>(null);
  const [partialRevision, setPartialRevision] = useState<GroupPricingRevision | null>(null);
  const [genericError, setGenericError] = useState<{ text: string; raw?: string } | null>(null);

  const isCustomer = mode === "customer";
  const targetName = isCustomer ? userGroupView?.name : group?.name;
  const activeCount = isCustomer ? (userPlan?.items.length ?? 0) : (plan?.items.length ?? 0);
  const activeErrors = isCustomer ? (userPlan?.errors.length ?? 0) : (plan?.errors.length ?? 0);
  const belowCostCount = isCustomer ? (userPlan?.belowCostCount ?? 0) : (plan?.belowCostCount ?? 0);

  useEffect(() => {
    if (!open) return;
    setNote("");
    setSubmitting(false);
    setStaleError(null);
    setWriteDenied(null);
    setPartialRevision(null);
    setGenericError(null);
  }, [open, baseHash, mode, targetName]);

  const submit = async () => {
    if (submitting || !activeCount || activeErrors > 0) return;
    if (isCustomer && (!userGroupView || !userPlan)) return;
    if (!isCustomer && (!group || !plan)) return;

    setSubmitting(true);
    setStaleError(null);
    setWriteDenied(null);
    setPartialRevision(null);
    setGenericError(null);
    try {
      const body = isCustomer
        ? {
          baseHash,
          userGroup: userGroupView!.name,
          floorCny: userPlan!.floorCny,
          changes: userPlan!.changes,
          note: note.trim() || undefined,
        }
        : {
          baseHash,
          channelGroup: group!.name,
          floorCny: plan!.floorCny,
          publicChange: plan!.publicChange,
          overrideChanges: plan!.overrideChanges,
          note: note.trim() || undefined,
        };
      const res = await api("/api/group-pricing/apply", { method: "POST", body });
      if (res?.data && res?.revision) {
        onApplied(res.data, res.revision);
      } else {
        onStaleRefresh();
        onClose();
      }
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_STALE" || e.code === "PRICING_UNRESOLVED_PENDING") {
        setStaleError(e.code === "PRICING_UNRESOLVED_PENDING" ? C.pendingNoticeDesc : C.staleDesc);
      } else if (e.code === "OWN_OPTION_WRITE_DENIED") {
        setWriteDenied({ raw: e.message });
      } else if (
        (e.code === "OWN_OPTION_PARTIAL_WRITE" || e.code === "OWN_OPTION_UNVERIFIED")
        && e.payload?.revision
      ) {
        setPartialRevision(e.payload.revision);
        onStaleRefresh();
      } else {
        const desc = describeError(e);
        setGenericError({ text: desc.text, raw: e.message || desc.raw });
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={() => { if (!submitting) onClose(); }}
      title={isCustomer ? C.modalCustomerTitle : C.modalTitle}
      width={720}
      destroyOnHidden
      mask={{ closable: !submitting }}
      footer={
        partialRevision ? (
          <Button type="primary" onClick={onClose}>知道了</Button>
        ) : staleError ? (
          <>
            <Button onClick={onClose}>{C.modalCancelBtn}</Button>
            <Button type="primary" onClick={() => { onStaleRefresh(); onClose(); }}>
              {C.staleRefreshBtn}
            </Button>
          </>
        ) : (
          <>
            <Button onClick={onClose} disabled={submitting}>{C.modalCancelBtn}</Button>
            <Button
              type="primary"
              loading={submitting}
              disabled={!activeCount || activeErrors > 0}
              onClick={() => void submit()}
            >
              {submitting ? C.modalApplying : C.modalConfirmBtn}
            </Button>
          </>
        )
      }
    >
      {targetName && (
        <div className="jy-gp-modal-body">
          <p className="jy-gp-modal-sub">
            {isCustomer ? C.modalCustomerSub(targetName) : C.modalSub(targetName)}
          </p>

          {isCustomer && userGroupView && userGroupView.totalUsers > 1 && !partialRevision && (
            <Alert type="info" showIcon title={C.sharedGroupWarn(userGroupView.totalUsers)} />
          )}

          {belowCostCount > 0 && !partialRevision && (
            <Alert type="warning" showIcon title={C.modalBelowCostWarn(belowCostCount)} />
          )}

          {staleError && (
            <Alert type="warning" showIcon title={C.staleTitle} description={staleError} />
          )}

          {writeDenied && (
            <Alert
              type="error"
              showIcon
              title={C.writeDeniedTitle}
              description={
                <>
                  <p style={{ margin: "0 0 6px" }}>{C.writeDeniedDesc}</p>
                  {writeDenied.raw && <ErrorDetail raw={writeDenied.raw} />}
                </>
              }
            />
          )}

          {partialRevision && (
            <Alert type="warning" showIcon title={C.partialTitle} description={C.partialDesc} />
          )}

          {genericError && (
            <Alert
              type="error"
              showIcon
              title={genericError.text}
              description={genericError.raw ? <ErrorDetail raw={genericError.raw} /> : undefined}
            />
          )}

          <div className="jy-gp-modal-table-wrap">
            <table className="jy-gp-preview-table jy-num">
              <thead>
                <tr>
                  <th>{isCustomer ? C.colChannelGroup : "调整对象"}</th>
                  <th className="r">改价前</th>
                  <th className="r">改价后</th>
                  <th className="r">写入主站倍率</th>
                  <th className="r">状态</th>
                </tr>
              </thead>
              <tbody>
                {partialRevision
                  ? partialRevision.changes.map((ch, idx) => (
                    <tr key={`${ch.target}:${ch.channelGroup}:${ch.userGroup ?? ""}:${idx}`}>
                      <td>
                        <strong>
                          {isCustomer
                            ? ch.channelGroup
                            : ch.target === "public"
                              ? "公开价"
                              : ch.userGroup}
                        </strong>
                      </td>
                      <td className="r">{formatPriceCny(ch.beforePriceCny)}</td>
                      <td className="r">
                        {ch.action === "remove"
                          ? `恢复公开价（${formatPriceCny(ch.effectiveAfterPriceCny)}）`
                          : formatPriceCny(ch.afterPriceCny)}
                      </td>
                      <td className="r">
                        {ch.action === "remove" ? "移除专属项" : formatRatioText(ch.afterRatio)}
                      </td>
                      <td className="r">
                        <StatusText level={ch.applied === true ? "good" : ch.applied === false ? "crit" : "warn"}>
                          {ch.applied === true ? "已更新" : ch.applied === false ? "未写入" : "待确认"}
                        </StatusText>
                      </td>
                    </tr>
                  ))
                  : isCustomer
                    ? (userPlan?.items || []).map((item) => {
                      const delta =
                        item.beforePriceCny != null && item.effectiveAfterPriceCny != null
                          ? item.effectiveAfterPriceCny - item.beforePriceCny
                          : null;
                      return (
                        <tr key={item.channelGroup}>
                          <td><strong>{item.channelGroup}</strong></td>
                          <td className="r">
                            <div>{formatPriceCny(item.beforePriceCny)}</div>
                            <span className="jy-gp-cell-sub">{formatRatioText(item.beforeRatio)}</span>
                          </td>
                          <td className="r">
                            <div>
                              {item.action === "remove"
                                ? formatPriceCny(item.effectiveAfterPriceCny)
                                : formatPriceCny(item.afterPriceCny)}
                            </div>
                            <span className="jy-gp-cell-sub">
                              {item.action === "remove" ? C.willRemoveTag : formatSignedPrice(delta)}
                            </span>
                          </td>
                          <td className="r">
                            {item.action === "remove" ? "移除专属项" : formatRatioText(item.afterRatio)}
                          </td>
                          <td className="r">
                            {item.belowCost ? (
                              <StatusText level="crit">{C.belowCostTag}</StatusText>
                            ) : item.floored ? (
                              <StatusText level="warn">{C.flooredTag}</StatusText>
                            ) : item.isNew ? (
                              <StatusText level="info">{C.newOverrideTag}</StatusText>
                            ) : (
                              <StatusText level="good">就绪</StatusText>
                            )}
                          </td>
                        </tr>
                      );
                    })
                    : (plan?.items || []).map((item) => {
                      const delta =
                        item.beforePriceCny != null && item.effectiveAfterPriceCny != null
                          ? item.effectiveAfterPriceCny - item.beforePriceCny
                          : null;
                      return (
                        <tr key={`${item.target}:${item.userGroup ?? ""}`}>
                          <td>
                            <strong>{item.target === "public" ? "公开价" : item.userGroup}</strong>
                            {item.target === "override" && item.totalUsers > 0 && (
                              <span className="jy-gp-cell-sub">{C.activeUsersText(item.activeUsers, item.totalUsers)}</span>
                            )}
                          </td>
                          <td className="r">
                            <div>{formatPriceCny(item.beforePriceCny)}</div>
                            <span className="jy-gp-cell-sub">{formatRatioText(item.beforeRatio)}</span>
                          </td>
                          <td className="r">
                            <div>
                              {item.action === "remove"
                                ? formatPriceCny(item.effectiveAfterPriceCny)
                                : formatPriceCny(item.afterPriceCny)}
                            </div>
                            <span className="jy-gp-cell-sub">
                              {item.action === "remove" ? C.willRemoveTag : formatSignedPrice(delta)}
                            </span>
                          </td>
                          <td className="r">
                            {item.action === "remove" ? "移除专属项" : formatRatioText(item.afterRatio)}
                          </td>
                          <td className="r">
                            {item.belowCost ? (
                              <StatusText level="crit">{C.belowCostTag}</StatusText>
                            ) : item.floored ? (
                              <StatusText level="warn">{C.flooredTag}</StatusText>
                            ) : item.isNew ? (
                              <StatusText level="info">{C.newOverrideTag}</StatusText>
                            ) : (
                              <StatusText level="good">就绪</StatusText>
                            )}
                          </td>
                        </tr>
                      );
                    })}
              </tbody>
            </table>
          </div>

          {!partialRevision && (
            <div className="jy-gp-modal-note">
              <label htmlFor="jy-gp-note">{C.modalNoteLabel}</label>
              <Input
                id="jy-gp-note"
                maxLength={128}
                placeholder={C.modalNotePlaceholder}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={submitting}
              />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
