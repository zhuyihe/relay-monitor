"use client";
// 用户分组切换共享面板：用于新建客户组第二步、独立切组与历史换回原组，统一执行实时预览、影响提示、显式确认与四终态结果展示。
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App, Button, Checkbox, Input, Select } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { ErrorDetail } from "../../components/error-detail";
import { Icon } from "../../components/icons";
import { StatusText } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import { formatPriceCny, formatRatioText, priceFromRatio } from "./pricing-format";
import type {
  AssignUserPreview,
  CustomerSearchHit,
  GroupOverridePair,
  UserAssignmentRecord,
} from "./pricing-format";

type ManualHandoff = {
  reason: "disabled" | "unsupported_version" | "scope";
  scope?: string;
  isReadScope?: boolean;
  detail?: string;
  unchangedNote?: boolean;
};

type ExecutionOutcome =
  | { kind: "applied"; assignment: UserAssignmentRecord }
  | { kind: "applied_post_error"; assignment?: UserAssignmentRecord; raw?: string }
  | { kind: "unverified"; assignment?: UserAssignmentRecord; tokenInvalid?: boolean; raw?: string };

function OverrideListCard({
  title,
  items,
  totalCount,
  sellRate,
}: {
  title: string;
  items: GroupOverridePair[];
  totalCount: number;
  sellRate: number;
}) {
  return (
    <div className="jy-gp-ov-box">
      <div className="jy-gp-ov-box-head">{title}</div>
      {items.length === 0 ? (
        <p className="jy-gp-ov-box-empty">{C.assignOverridesEmpty}</p>
      ) : (
        <div className="jy-gp-ov-box-body">
          <table className="jy-gp-preview-table jy-gp-preview-table--compact jy-num">
            <tbody>
              {items.map((item) => (
                <tr key={item.channelGroup}>
                  <td>{item.channelGroup}</td>
                  <td className="r">{formatPriceCny(priceFromRatio(item.ratio, sellRate))}</td>
                  <td className="r jy-muted">{formatRatioText(item.ratio)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {totalCount > items.length && (
            <p className="jy-caption jy-gp-ov-box-more">{C.assignOverridesTruncated(items.length, totalCount)}</p>
          )}
        </div>
      )}
    </div>
  );
}

export function PricingAssignUserPanel({
  mode,
  sellRate,
  availableTargetGroups,
  lockedToGroup = null,
  initialUser = null,
  lockedUserId = null,
  lockedUsername = null,
  expectedCurrentGroupForRevert = null,
  revertAssignmentId = null,
  pricingRevisionId = null,
  onBusyChange,
  onAssigned,
  onClose,
}: {
  mode: "post_create" | "standalone" | "revert";
  sellRate: number;
  availableTargetGroups: string[];
  lockedToGroup?: string | null;
  initialUser?: CustomerSearchHit | null;
  lockedUserId?: number | null;
  lockedUsername?: string | null;
  expectedCurrentGroupForRevert?: string | null;
  revertAssignmentId?: number | null;
  pricingRevisionId?: number | null;
  onBusyChange?: (busy: boolean) => void;
  onAssigned: (assignment?: UserAssignmentRecord) => void;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const [searchText, setSearchText] = useState(initialUser?.username || "");
  const [searchHits, setSearchHits] = useState<CustomerSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState<number | null>(lockedUserId ?? initialUser?.id ?? null);
  const [selectedUserLabel, setSelectedUserLabel] = useState<string>(lockedUsername || initialUser?.username || "");
  const [toGroup, setToGroup] = useState<string>(lockedToGroup || "");

  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<AssignUserPreview | null>(null);
  const [manualHandoff, setManualHandoff] = useState<ManualHandoff | null>(null);
  const [previewErr, setPreviewErr] = useState<{ title: string; desc?: string; raw?: string; allowRetry?: boolean } | null>(null);

  const [ackRisk, setAckRisk] = useState(false);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState<{ title: string; desc?: string; raw?: string; needRePreview?: boolean } | null>(null);
  const [outcome, setOutcome] = useState<ExecutionOutcome | null>(null);
  const [copyFallback, setCopyFallback] = useState(false);

  const searchSeq = useRef(0);
  const previewSeq = useRef(0);

  useEffect(() => {
    return () => {
      searchSeq.current += 1;
      previewSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    onBusyChange?.(previewLoading || submitting);
  }, [previewLoading, submitting, onBusyChange]);

  // 按需检索本地普通客户目录（零主站请求）
  useEffect(() => {
    if (lockedUserId != null) return;
    const q = searchText.trim();
    if (!q) {
      searchSeq.current += 1;
      setSearchHits([]);
      setSearching(false);
      return;
    }
    const mine = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      const qs = new URLSearchParams({ q, limit: "12" });
      api(`/api/group-pricing/customers?${qs.toString()}`)
        .then((res) => {
          if (mine !== searchSeq.current) return;
          setSearchHits(Array.isArray(res?.customers) ? res.customers : []);
        })
        .catch(() => {
          if (mine !== searchSeq.current) return;
          setSearchHits([]);
        })
        .finally(() => {
          if (mine === searchSeq.current) setSearching(false);
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [searchText, lockedUserId]);

  const loadPreview = useCallback(async (uid: number, target: string) => {
    const mine = ++previewSeq.current;
    setPreviewLoading(true);
    setPreview(null);
    setManualHandoff(null);
    setPreviewErr(null);
    setSubmitErr(null);
    setOutcome(null);
    setAckRisk(false);
    setCopyFallback(false);
    try {
      const body: Record<string, unknown> = { userId: uid, toGroup: target };
      if (pricingRevisionId != null) body.pricingRevisionId = pricingRevisionId;
      if (revertAssignmentId != null) body.revertAssignmentId = revertAssignmentId;
      const res: AssignUserPreview = await api("/api/group-pricing/assign-user/preview", {
        method: "POST",
        body,
      });
      if (mine !== previewSeq.current) return;
      setPreview(res);
      if (res?.user?.username) setSelectedUserLabel(res.user.username);
    } catch (err: any) {
      if (mine !== previewSeq.current) return;
      const e = err as ApiError;
      const reason = typeof e.payload?.reason === "string" ? e.payload.reason : undefined;
      const scope = typeof e.payload?.scope === "string" ? e.payload.scope : undefined;
      if (e.code === "USER_ASSIGN_DISABLED") {
        setManualHandoff({
          reason: reason === "unsupported_version" ? "unsupported_version" : "disabled",
          detail: e.message,
        });
      } else if (e.code === "OWN_USER_ACCESS_DENIED") {
        if (reason === "scope") {
          setManualHandoff({
            reason: "scope",
            scope,
            isReadScope: scope !== "user:write",
            detail: e.message,
          });
        } else if (reason === "target_role") {
          setPreviewErr({ title: C.assignTargetRoleDenied, raw: e.message });
        } else {
          setPreviewErr({ title: C.assignRoleDenied, raw: e.message });
        }
      } else if (e.code === "USER_ASSIGN_USER_NOT_FOUND") {
        setPreviewErr({ title: C.assignUserNotFound, raw: e.message });
      } else if (e.code === "OWN_USER_TOKEN_INVALID") {
        setPreviewErr({ title: C.assignTokenInvalid, raw: e.message });
      } else if (e.code === "USER_ASSIGN_STALE") {
        if (reason === "revert_source_mismatch") {
          setPreviewErr({
            title: C.assignRevertSourceMismatchTitle,
            desc: C.assignRevertSourceMismatchDesc,
            raw: e.message,
          });
        } else if (reason === "revert_group_changed") {
          setPreviewErr({
            title: C.assignRevertChangedTitle,
            desc: C.assignRevertChangedDesc,
            raw: e.message,
          });
        } else {
          setPreviewErr({ title: C.assignStaleTitle, desc: C.assignStaleDesc, raw: e.message, allowRetry: true });
        }
      } else if (e.code === "USER_ASSIGN_UNRESOLVED_PENDING") {
        const extra =
          reason === "token_invalid"
            ? C.assignTokenInvalid
            : reason === "scope"
              ? C.assignReadScopeDeniedDesc
              : reason === "role"
                ? C.assignRoleDenied
                : reason === "user_not_found"
                  ? C.assignUserNotFound
                  : C.assignUnresolvedPendingDesc;
        setPreviewErr({
          title: C.assignUnresolvedPendingTitle,
          desc: extra,
          raw: e.message,
          allowRetry: true,
        });
      } else {
        const desc = describeError(e);
        setPreviewErr({ title: desc.text, raw: e.message || desc.raw, allowRetry: true });
      }
    } finally {
      if (mine === previewSeq.current) setPreviewLoading(false);
    }
  }, [pricingRevisionId, revertAssignmentId]);

  // 初始已确定用户与目标组时（如建组第二步带入客户、或历史换回原组），打开即拉取一次实时预览。
  useEffect(() => {
    const uid = lockedUserId ?? initialUser?.id ?? null;
    const target = lockedToGroup || "";
    if (uid != null && target) {
      void loadPreview(uid, target);
    }
  }, [lockedUserId, initialUser?.id, lockedToGroup, loadPreview]);

  const copyGroupName = async (name: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(name);
      setCopyFallback(false);
      message.success(C.copiedGroupNameToast(name));
    } catch {
      setCopyFallback(true);
    }
  };

  const submitAssign = async () => {
    const activePreview = preview;
    if (
      submitting
      || !activePreview
      || activePreview.alreadyInGroup
      || !activePreview.userPreviewHash
      || activePreview.previewExpiresAtMs == null
      || !ackRisk
    ) {
      return;
    }
    const mine = previewSeq.current;
    setSubmitting(true);
    setSubmitErr(null);
    setManualHandoff(null);
    setCopyFallback(false);
    try {
      const body: Record<string, unknown> = {
        userId: activePreview.user.id,
        expectedGroup: activePreview.user.currentGroup,
        toGroup: activePreview.toGroup,
        userPreviewHash: activePreview.userPreviewHash,
        previewExpiresAtMs: activePreview.previewExpiresAtMs,
        acknowledgeRoutingRisk: true,
        note: note.trim() || undefined,
      };
      if (pricingRevisionId != null) body.pricingRevisionId = pricingRevisionId;
      if (revertAssignmentId != null) body.revertAssignmentId = revertAssignmentId;
      const res = await api("/api/group-pricing/assign-user", { method: "POST", body });
      if (mine !== previewSeq.current) return;
      if (res?.status === "applied" && res?.assignment) {
        setOutcome({ kind: "applied", assignment: res.assignment });
        onAssigned(res.assignment);
      } else {
        setPreview(null);
        setAckRisk(false);
        setOutcome({ kind: "unverified" });
      }
    } catch (err: any) {
      if (mine !== previewSeq.current) return;
      const e = err as ApiError;
      const reason = typeof e.payload?.reason === "string" ? e.payload.reason : undefined;
      const scope = typeof e.payload?.scope === "string" ? e.payload.scope : undefined;
      const assignment = e.payload?.assignment as UserAssignmentRecord | undefined;
      if (e.code === "USER_ASSIGN_APPLIED_POST_ERROR") {
        setOutcome({ kind: "applied_post_error", assignment, raw: e.message });
        onAssigned(assignment);
      } else if (e.code === "USER_ASSIGN_UNVERIFIED") {
        setPreview(null);
        setAckRisk(false);
        setOutcome({
          kind: "unverified",
          assignment,
          tokenInvalid: reason === "token_invalid",
          raw: e.message,
        });
      } else {
        // 任何非成功写入结果均立即作废旧预览签名并清掉勾选，防止旧签名被重复提交。
        setPreview(null);
        setAckRisk(false);
        if (e.code === "USER_ASSIGN_DISABLED") {
          setManualHandoff({
            reason: reason === "unsupported_version" ? "unsupported_version" : "disabled",
            detail: e.message,
          });
        } else if (e.code === "OWN_USER_ACCESS_DENIED") {
          if (reason === "scope") {
            setManualHandoff({
              reason: "scope",
              scope,
              isReadScope: scope != null && scope !== "user:write",
              detail: e.message,
              unchangedNote: assignment?.status === "unchanged",
            });
          } else if (reason === "target_role") {
            setSubmitErr({ title: C.assignTargetRoleDenied, raw: e.message });
          } else {
            setSubmitErr({ title: C.assignRoleDenied, raw: e.message });
          }
        } else if (e.code === "OWN_USER_TOKEN_INVALID") {
          setSubmitErr({
            title: C.assignTokenInvalid,
            desc: assignment?.status === "unchanged" ? C.assignUnchangedTitle : undefined,
            raw: e.message,
            needRePreview: true,
          });
        } else if (e.code === "USER_ASSIGN_UNCHANGED") {
          setSubmitErr({
            title: C.assignUnchangedTitle,
            raw: e.message,
            needRePreview: true,
          });
        } else if (e.code === "USER_ASSIGN_UNRESOLVED_PENDING") {
          setSubmitErr({
            title: C.assignUnresolvedPendingTitle,
            desc: C.assignUnresolvedPendingDesc,
            raw: e.message,
            needRePreview: true,
          });
        } else if (e.code === "USER_ASSIGN_STALE" || e.code === "PRICING_UNRESOLVED_PENDING") {
          const isRevertSource = reason === "revert_source_mismatch";
          const isRevertChanged = reason === "revert_group_changed";
          setSubmitErr({
            title:
              e.code === "PRICING_UNRESOLVED_PENDING"
                ? C.pendingNoticeTitle
                : isRevertSource
                  ? C.assignRevertSourceMismatchTitle
                  : isRevertChanged
                    ? C.assignRevertChangedTitle
                    : C.assignStaleTitle,
            desc:
              e.code === "PRICING_UNRESOLVED_PENDING"
                ? C.pendingNoticeDesc
                : isRevertSource
                  ? C.assignRevertSourceMismatchDesc
                  : isRevertChanged
                    ? C.assignRevertChangedDesc
                    : C.assignStaleDesc,
            raw: e.message,
            needRePreview: !isRevertSource && !isRevertChanged,
          });
        } else if (e.code === "USER_ASSIGN_AUDIT_UNAVAILABLE") {
          setSubmitErr({
            title: C.assignAuditUnavailable,
            raw: e.message,
            needRePreview: true,
          });
        } else {
          const desc = describeError(e);
          setSubmitErr({ title: desc.text, raw: e.message || desc.raw, needRePreview: true });
        }
      }
    } finally {
      if (mine === previewSeq.current) setSubmitting(false);
    }
  };

  const trimmedQuery = searchText.trim();
  const numericQueryId = /^\d+$/.test(trimmedQuery) && Number(trimmedQuery) > 0 ? Number(trimmedQuery) : null;
  const targetOptions = [...new Set([...(lockedToGroup ? [lockedToGroup] : []), ...availableTargetGroups])].map((g) => ({
    value: g,
    label: g,
  }));

  const revertMismatch =
    mode === "revert"
    && preview != null
    && expectedCurrentGroupForRevert != null
    && preview.user.currentGroup !== expectedCurrentGroupForRevert;

  const canSubmit =
    preview != null
    && !preview.alreadyInGroup
    && !revertMismatch
    && preview.userPreviewHash != null
    && preview.previewExpiresAtMs != null
    && ackRisk
    && outcome == null
    && manualHandoff == null;

  const activeTargetGroup = preview?.toGroup || lockedToGroup || toGroup;
  const effectiveSellRate = preview?.sellRate ?? sellRate;

  return (
    <div className="jy-gp-modal-body">
      {mode === "post_create" && lockedToGroup && (
        <Alert
          type="success"
          showIcon
          title={C.createStep1DoneTitle(lockedToGroup)}
          description={C.createStep1DoneDesc}
        />
      )}

      {/* 选择目标用户与分组（换回原组模式锁定两者；建组第二步锁定目标组） */}
      {outcome == null && (
        <div className="jy-gp-assign-pickers">
          {lockedUserId == null ? (
            <div className="jy-gp-field">
              <label className="jy-gp-field-label" htmlFor="jy-gp-assign-user-search">
                {C.assignUserSearchLabel}
              </label>
              <Input
                id="jy-gp-assign-user-search"
                prefix={<Icon name="search" />}
                allowClear
                placeholder={C.assignUserSearchPlaceholder}
                value={searchText}
                disabled={submitting}
                onChange={(e) => {
                  previewSeq.current += 1;
                  setPreviewLoading(false);
                  setSearchText(e.target.value);
                  setSelectedUserId(null);
                  setSelectedUserLabel("");
                  setPreview(null);
                  setAckRisk(false);
                  setManualHandoff(null);
                  setPreviewErr(null);
                  setSubmitErr(null);
                  setCopyFallback(false);
                }}
              />
              {trimmedQuery && (searchHits.length > 0 || searching || numericQueryId != null) && (
                <div className="jy-gp-inline-hits">
                  {searching && <span className="jy-caption">搜索中</span>}
                  {searchHits.map((hit) => {
                    const active = selectedUserId === hit.id;
                    return (
                      <button
                        key={hit.id}
                        type="button"
                        disabled={submitting || previewLoading}
                        className={`jy-gp-hit-btn${active ? " is-active" : ""}`}
                        onClick={() => {
                          setSelectedUserId(hit.id);
                          setSelectedUserLabel(hit.username);
                          setSearchText(hit.username);
                          const target = lockedToGroup || toGroup;
                          if (target) void loadPreview(hit.id, target);
                        }}
                      >
                        <span className="jy-gp-hit-user">
                          {hit.username}
                          {hit.displayName && hit.displayName !== hit.username && <small>{hit.displayName}</small>}
                        </span>
                        <span className="jy-gp-hit-group">当前 {hit.group || "未分组"} · ID {hit.id}</span>
                      </button>
                    );
                  })}
                  {numericQueryId != null && !searchHits.some((h) => h.id === numericQueryId) && (
                    <button
                      type="button"
                      disabled={submitting || previewLoading}
                      className={`jy-gp-hit-btn${selectedUserId === numericQueryId ? " is-active" : ""}`}
                      onClick={() => {
                        setSelectedUserId(numericQueryId);
                        setSelectedUserLabel(`ID ${numericQueryId}`);
                        const target = lockedToGroup || toGroup;
                        if (target) void loadPreview(numericQueryId, target);
                      }}
                    >
                      <span className="jy-gp-hit-user">按用户 ID {numericQueryId} 直接读取</span>
                      <span className="jy-gp-hit-group">实时查主站</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="jy-gp-assign-locked-row">
              <span className="jy-caption">目标用户</span>
              <strong>{lockedUsername || `ID ${lockedUserId}`}</strong>
              <span className="jy-caption jy-num">ID {lockedUserId}</span>
            </div>
          )}

          {lockedToGroup == null ? (
            <div className="jy-gp-field">
              <label className="jy-gp-field-label">{C.assignTargetGroupLabel}</label>
              <Select
                showSearch
                placeholder={C.assignTargetGroupPlaceholder}
                value={toGroup || undefined}
                options={targetOptions}
                disabled={submitting}
                onChange={(val) => {
                  previewSeq.current += 1;
                  setPreviewLoading(false);
                  setToGroup(val);
                  setPreview(null);
                  setAckRisk(false);
                  setManualHandoff(null);
                  setPreviewErr(null);
                  setSubmitErr(null);
                  setCopyFallback(false);
                  if (selectedUserId != null && val) void loadPreview(selectedUserId, val);
                }}
              />
            </div>
          ) : (
            <div className="jy-gp-assign-locked-row">
              <span className="jy-caption">{C.assignTargetGroupLabel}</span>
              <strong>{lockedToGroup}</strong>
              {mode === "post_create" && (
                <Button size="small" type="link" onClick={() => void copyGroupName(lockedToGroup)}>
                  {C.copyGroupNameBtn}
                </Button>
              )}
            </div>
          )}

          {selectedUserId != null && activeTargetGroup && !previewLoading && (
            <div className="jy-gp-assign-preview-trigger">
              <Button
                size="small"
                onClick={() => void loadPreview(selectedUserId, activeTargetGroup)}
                disabled={submitting}
              >
                {preview ? C.assignRefreshPreviewBtn : C.assignLoadPreviewBtn}
              </Button>
              <span className="jy-caption">{C.assignPermissionHint}</span>
            </div>
          )}
        </div>
      )}

      {previewLoading && (
        <Alert type="info" showIcon title={C.assignPreviewingText} />
      )}

      {/* 门禁关闭 / 软件版本未放行 / 缺少权限：体面切到手动操作清单 */}
      {manualHandoff && (
        <div className="jy-gp-handoff-card">
          <Alert
            type="warning"
            showIcon
            title={C.assignManualTitle}
            description={
              <>
                <p style={{ margin: "0 0 6px" }}>
                  {manualHandoff.reason === "unsupported_version"
                    ? C.assignUnsupportedVersionDesc
                    : manualHandoff.reason === "scope"
                      ? manualHandoff.isReadScope
                        ? C.assignReadScopeDeniedDesc
                        : C.assignScopeDeniedDesc
                      : C.assignDisabledDesc}
                </p>
                {mode === "revert" && expectedCurrentGroupForRevert && activeTargetGroup && (
                  <p style={{ margin: "0 0 6px", fontWeight: 600 }}>
                    {C.assignRevertManualPrecondition(expectedCurrentGroupForRevert, activeTargetGroup)}
                  </p>
                )}
                {manualHandoff.unchangedNote && (
                  <p style={{ margin: "0 0 6px" }}>{C.assignUnchangedTitle}</p>
                )}
                {manualHandoff.detail && <ErrorDetail raw={manualHandoff.detail} />}
              </>
            }
          />
          <div className="jy-gp-handoff-meta">
            <div>
              <span className="jy-caption">客户账号</span>
              <strong>{selectedUserLabel || (selectedUserId != null ? `ID ${selectedUserId}` : "未选择")}</strong>
            </div>
            <div>
              <span className="jy-caption">目标客户分组</span>
              {activeTargetGroup ? (
                <code className="jy-gp-selectable-code">{activeTargetGroup}</code>
              ) : (
                <strong>—</strong>
              )}
            </div>
            {activeTargetGroup && (
              <Button size="small" onClick={() => void copyGroupName(activeTargetGroup)}>
                {C.copyGroupNameBtn}
              </Button>
            )}
          </div>
          {copyFallback && <p className="jy-gp-copy-fallback">{C.copyFallbackHint}</p>}
        </div>
      )}

      {submitErr && outcome == null && (
        <Alert
          type="error"
          showIcon
          title={submitErr.title}
          description={
            <>
              {submitErr.desc && <p style={{ margin: "0 0 6px" }}>{submitErr.desc}</p>}
              {submitErr.raw && <ErrorDetail raw={submitErr.raw} />}
            </>
          }
          action={
            submitErr.needRePreview && selectedUserId != null && activeTargetGroup ? (
              <Button size="small" onClick={() => void loadPreview(selectedUserId, activeTargetGroup)}>
                {C.assignRefreshPreviewBtn}
              </Button>
            ) : undefined
          }
        />
      )}

      {previewErr && (
        <Alert
          type="error"
          showIcon
          title={previewErr.title}
          description={
            <>
              {previewErr.desc && <p style={{ margin: "0 0 6px" }}>{previewErr.desc}</p>}
              {previewErr.raw && <ErrorDetail raw={previewErr.raw} />}
            </>
          }
          action={
            previewErr.allowRetry && selectedUserId != null && activeTargetGroup ? (
              <Button size="small" onClick={() => void loadPreview(selectedUserId, activeTargetGroup)}>
                {C.assignRefreshPreviewBtn}
              </Button>
            ) : undefined
          }
        />
      )}

      {/* 预览完成后的主体展示 */}
      {preview && outcome == null && !manualHandoff && (
        <>
          <div className="jy-gp-assign-banner">
            <div className="jy-gp-assign-user">
              <strong>{preview.user.username}</strong>
              {preview.user.displayName && preview.user.displayName !== preview.user.username && (
                <span className="jy-caption">{preview.user.displayName}</span>
              )}
              <span className="jy-caption jy-num">ID {preview.user.id}</span>
            </div>
            <div className="jy-gp-assign-arrow">
              <span className="jy-gp-group-chip">{preview.user.currentGroup}</span>
              <span className="jy-caption">→</span>
              <span className="jy-gp-group-chip is-target">{preview.toGroup}</span>
            </div>
          </div>

          {revertMismatch ? (
            <Alert
              type="warning"
              showIcon
              title={C.assignRevertGroupMismatch(
                preview.user.username,
                preview.user.currentGroup,
                expectedCurrentGroupForRevert!,
              )}
            />
          ) : preview.alreadyInGroup ? (
            <Alert
              type="info"
              showIcon
              title={C.assignAlreadyInGroup(preview.user.username, preview.toGroup)}
            />
          ) : (
            <>
              <div className="jy-gp-ov-compare">
                <OverrideListCard
                  title={C.assignOldOverridesTitle(preview.user.currentGroup, preview.oldGroupOverrideCount)}
                  items={preview.oldGroupOverrides}
                  totalCount={preview.oldGroupOverrideCount}
                  sellRate={effectiveSellRate}
                />
                <OverrideListCard
                  title={C.assignTargetOverridesTitle(preview.toGroup, preview.targetGroupOverrideCount)}
                  items={preview.targetGroupOverrides}
                  totalCount={preview.targetGroupOverrideCount}
                  sellRate={effectiveSellRate}
                />
              </div>

              <div className="jy-gp-impact-box">
                <div className="jy-gp-impact-title">{C.assignImpactTitle}</div>
                <ul className="jy-gp-impact-list">
                  <li>
                    {preview.targetHasEnabledChannel === false ? (
                      <StatusText level="warn">{C.assignNoChannelWarn}</StatusText>
                    ) : preview.targetHasEnabledChannel === null ? (
                      <StatusText level="warn">{C.assignChannelUnknownWarn}</StatusText>
                    ) : (
                      <span>{C.assignHasChannelInfo}</span>
                    )}
                  </li>
                  <li>{C.assignSessionWarn}</li>
                  <li>{C.assignKeyRoutingWarn}</li>
                  <li className="jy-caption">{C.assignPermissionHint}</li>
                </ul>
              </div>

              <div className="jy-gp-modal-note">
                <label htmlFor="jy-gp-assign-note">{C.assignNoteLabel}</label>
                <Input
                  id="jy-gp-assign-note"
                  maxLength={128}
                  placeholder={C.assignNotePlaceholder}
                  value={note}
                  disabled={submitting}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>

              <Checkbox
                checked={ackRisk}
                disabled={submitting}
                onChange={(e) => setAckRisk(e.target.checked)}
              >
                <span>{C.assignAckCheck}</span>
              </Checkbox>
            </>
          )}
        </>
      )}

      {/* 执行终态展示（applied / applied_post_error / unverified） */}
      {outcome?.kind === "applied" && (
        <Alert
          type="success"
          showIcon
          title={C.assignSuccessTitle(
            outcome.assignment.username,
            outcome.assignment.fromGroup,
            outcome.assignment.toGroup,
          )}
          description={C.assignSessionWarn}
        />
      )}

      {outcome?.kind === "applied_post_error" && (
        <Alert
          type="warning"
          showIcon
          title={C.assignPostErrorTitle}
          description={
            <>
              <p style={{ margin: "0 0 6px" }}>{C.assignPostErrorDesc}</p>
              {outcome.raw && <ErrorDetail raw={outcome.raw} />}
            </>
          }
        />
      )}

      {outcome?.kind === "unverified" && (
        <Alert
          type="warning"
          showIcon
          title={C.assignUnverifiedTitle}
          description={
            <>
              <p style={{ margin: "0 0 6px" }}>
                {outcome.assignment?.observedGroup
                  ? C.assignUnverifiedThirdGroup(outcome.assignment.observedGroup)
                  : C.assignUnverifiedDesc}
              </p>
              {outcome.tokenInvalid && <p style={{ margin: "0 0 6px" }}>{C.assignTokenInvalid}</p>}
              {outcome.raw && <ErrorDetail raw={outcome.raw} />}
            </>
          }
          action={
            selectedUserId != null && activeTargetGroup ? (
              <Button size="small" onClick={() => void loadPreview(selectedUserId, activeTargetGroup)}>
                {C.assignRefreshPreviewBtn}
              </Button>
            ) : undefined
          }
        />
      )}

      {/* 底部动作栏 */}
      <div className="jy-gp-panel-footer">
        {outcome != null ? (
          <Button type="primary" onClick={onClose}>完成</Button>
        ) : manualHandoff != null ? (
          <Button type="primary" onClick={onClose}>
            {mode === "post_create" ? "知道了，完成" : "关闭"}
          </Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={submitting}>
              {mode === "post_create" ? C.createSkipStep2Btn : "取消"}
            </Button>
            {preview && !preview.alreadyInGroup && !revertMismatch && (
              <Button
                type="primary"
                loading={submitting}
                disabled={!canSubmit}
                onClick={() => void submitAssign()}
              >
                {submitting ? C.assignSubmittingBtn : C.assignConfirmBtn}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
