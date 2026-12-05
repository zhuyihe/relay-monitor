"use client";
// 渠道分组 Phase A 弹窗：新建渠道分组（公开倍率 + 可选默认可用性），以及编辑渠道分组说明与默认可用性。
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Checkbox, Input, Modal, Switch } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { ErrorDetail } from "../../components/error-detail";
import { StatusText } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import {
  buildCreateChannelGroupPlan,
  formatPriceCny,
  formatRatioText,
  MAX_CHANNEL_GROUP_DESC_LEN,
  MAX_USER_GROUP_NAME_LEN,
} from "./pricing-format";
import type {
  ChannelGroupPricing,
  GroupPricingData,
  GroupPricingRevision,
} from "./pricing-format";

export function PricingCreateChannelGroupModal({
  open,
  data,
  onClose,
  onCreated,
  onPartialFixVisibility,
  onStaleRefresh,
}: {
  open: boolean;
  data: GroupPricingData;
  onClose: () => void;
  onCreated: (nextData: GroupPricingData, revision: GroupPricingRevision, channelGroup: string) => void;
  onPartialFixVisibility: (channelGroup: string) => Promise<boolean>;
  onStaleRefresh: () => void;
}) {
  const [nameText, setNameText] = useState("");
  const [priceText, setPriceText] = useState("");
  const [descriptionText, setDescriptionText] = useState("");
  const [defaultUsable, setDefaultUsable] = useState(true);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [fixingPartial, setFixingPartial] = useState(false);
  const [partialFixErr, setPartialFixErr] = useState<string | null>(null);
  const [staleErr, setStaleErr] = useState<string | null>(null);
  const [partialState, setPartialState] = useState<{ revision: GroupPricingRevision; name: string } | null>(null);
  const [errBox, setErrBox] = useState<{ title: string; desc?: string; raw?: string } | null>(null);

  const sellRate = data.own.sellRate || 1;

  useEffect(() => {
    if (!open) return;
    setNameText("");
    setPriceText(String(sellRate));
    setDescriptionText("");
    setDefaultUsable(true);
    setNote("");
    setConfirmed(false);
    setSubmitting(false);
    setFixingPartial(false);
    setPartialFixErr(null);
    setStaleErr(null);
    setPartialState(null);
    setErrBox(null);
  }, [open, sellRate]);

  // 前端已知占用的分组名（服务端仍会补充检查停用渠道、特殊规则、自动路由与全角色用户目录）
  const knownOccupiedNames = useMemo(() => {
    const set = new Set<string>();
    for (const ug of data.userGroups) set.add(ug.name);
    for (const name of data.assignableUserGroups || []) set.add(name);
    for (const cg of data.channelGroups) {
      set.add(cg.name);
      for (const ov of cg.overrides) set.add(ov.userGroup);
    }
    return set;
  }, [data.userGroups, data.assignableUserGroups, data.channelGroups]);

  const knownChannelNames = useMemo(
    () => data.channelGroups.map((cg) => cg.name),
    [data.channelGroups],
  );

  const plan = useMemo(
    () =>
      buildCreateChannelGroupPlan(
        { nameText, priceText, descriptionText, defaultUsable },
        sellRate,
        knownOccupiedNames,
        knownChannelNames,
      ),
    [nameText, priceText, descriptionText, defaultUsable, sellRate, knownOccupiedNames, knownChannelNames],
  );

  const submit = async () => {
    if (submitting || plan.errors.length > 0 || plan.publicRatio == null || !confirmed) return;
    setSubmitting(true);
    setStaleErr(null);
    setPartialState(null);
    setErrBox(null);
    try {
      const res = await api("/api/group-pricing/channel-groups", {
        method: "POST",
        body: {
          name: plan.name,
          publicRatio: plan.publicRatio,
          description: plan.description,
          defaultUsable: plan.defaultUsable,
          baseHash: data.baseHash,
          confirmed: true,
          note: note.trim() || undefined,
        },
      });
      if (res?.ok && res?.status === "applied" && res?.data && res?.revision) {
        onCreated(res.data, res.revision, plan.name);
      } else {
        onStaleRefresh();
        setErrBox({ title: C.partialTitle, desc: C.partialDesc });
      }
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_GROUP_EXISTS") {
        setErrBox({ title: C.createChannelExistsTitle, desc: C.createChannelExistsDesc, raw: e.message });
      } else if (e.code === "PRICING_STALE" || e.code === "PRICING_UNRESOLVED_PENDING") {
        setStaleErr(e.code === "PRICING_UNRESOLVED_PENDING" ? C.pendingNoticeDesc : C.staleDesc);
      } else if (e.code === "OWN_OPTION_WRITE_DENIED") {
        setErrBox({ title: C.writeDeniedTitle, desc: C.writeDeniedDesc, raw: e.message });
      } else if (e.code === "PRICING_CATALOGUE_UNAVAILABLE") {
        setErrBox({ title: C.createCatalogueUnreadyTitle, desc: C.createCatalogueUnreadyDesc, raw: e.message });
      } else if (e.code === "GROUP_RATIO_MALFORMED") {
        setErrBox({ title: C.malformedTitle, desc: C.malformedDesc, raw: e.message });
      } else if (
        (e.code === "OWN_OPTION_PARTIAL_WRITE" || e.code === "OWN_OPTION_UNVERIFIED")
        && e.payload?.revision
      ) {
        setPartialState({ revision: e.payload.revision, name: plan.name });
        onStaleRefresh();
      } else {
        const desc = describeError(e);
        setErrBox({ title: desc.text, raw: e.message || desc.raw });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const canFixVisibility = Boolean(
    partialState
    && partialState.revision.changes.some((ch) => ch.target === "channel_group_create" && ch.applied === true)
    && partialState.revision.changes.some((ch) => ch.target === "channel_group_visibility" && ch.applied !== true),
  );

  const busy = submitting || fixingPartial;

  const handleFixVisibility = async () => {
    if (!partialState || fixingPartial) return;
    setFixingPartial(true);
    setPartialFixErr(null);
    try {
      const opened = await onPartialFixVisibility(partialState.name);
      if (!opened) setPartialFixErr(C.partialFixRefreshFailed);
    } finally {
      setFixingPartial(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={() => { if (!busy) onClose(); }}
      title={C.createChannelModalTitle}
      width={620}
      destroyOnHidden
      mask={{ closable: !busy }}
      footer={null}
    >
      <div className="jy-gp-modal-body">
        {staleErr && (
          <Alert
            type="warning"
            showIcon
            title={C.staleTitle}
            description={staleErr}
            action={
              <Button size="small" type="primary" onClick={() => { onStaleRefresh(); onClose(); }}>
                {C.staleRefreshBtn}
              </Button>
            }
          />
        )}

        {errBox && (
          <Alert
            type="error"
            showIcon
            title={errBox.title}
            description={
              <>
                {errBox.desc && <p style={{ margin: "0 0 6px" }}>{errBox.desc}</p>}
                {errBox.raw && <ErrorDetail raw={errBox.raw} />}
              </>
            }
          />
        )}

        {partialState ? (
          <>
            <Alert
              type="warning"
              showIcon
              title={canFixVisibility ? C.createChannelPartialTitle : C.partialTitle}
              description={canFixVisibility ? C.createChannelPartialDesc : C.partialDesc}
            />
            <div className="jy-gp-modal-table-wrap">
              <table className="jy-gp-preview-table jy-num">
                <thead>
                  <tr>
                    <th>步骤</th>
                    <th className="r">目标设置</th>
                    <th className="r">结果</th>
                  </tr>
                </thead>
                <tbody>
                  {partialState.revision.changes.map((ch, idx) => (
                    <tr key={idx}>
                      <td>
                        <strong>
                          {ch.target === "channel_group_create"
                            ? C.historyCreateChannelItemLabel
                            : C.historyVisibilityItemLabel}
                        </strong>
                      </td>
                      <td className="r">
                        {ch.target === "channel_group_create"
                          ? `${formatPriceCny(ch.afterPriceCny)}（${formatRatioText(ch.afterRatio)}）`
                          : ch.afterDefaultUsable
                            ? C.channelVisibilityOnText(ch.afterDescription)
                            : C.channelVisibilityOffText}
                      </td>
                      <td className="r">
                        <StatusText level={ch.applied === true ? "good" : ch.applied === false ? "crit" : "warn"}>
                          {ch.applied === true ? "已写入" : ch.applied === false ? "未写入" : "待确认"}
                        </StatusText>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {partialFixErr && <Alert type="error" showIcon title={partialFixErr} />}
            <div className="jy-gp-panel-footer">
              <Button onClick={onClose} disabled={fixingPartial}>关闭</Button>
              {canFixVisibility && (
                <Button type="primary" loading={fixingPartial} onClick={() => void handleFixVisibility()}>
                  {C.createChannelFixVisibilityBtn}
                </Button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="jy-gp-form-grid">
              <div className="jy-gp-field">
                <label className="jy-gp-field-label" htmlFor="jy-gp-new-cg-name">
                  {C.createChannelNameLabel}
                </label>
                <Input
                  id="jy-gp-new-cg-name"
                  placeholder={C.createChannelNamePlaceholder}
                  value={nameText}
                  disabled={submitting}
                  onChange={(e) => {
                    setNameText(e.target.value);
                    setConfirmed(false);
                  }}
                />
                {[...nameText.trim()].length > MAX_USER_GROUP_NAME_LEN - 10 && (
                  <span className="jy-caption jy-num">{[...nameText.trim()].length}/{MAX_USER_GROUP_NAME_LEN}</span>
                )}
              </div>
              <div className="jy-gp-field">
                <label className="jy-gp-field-label" htmlFor="jy-gp-new-cg-price">
                  {C.createChannelPriceLabel}
                </label>
                <Input
                  id="jy-gp-new-cg-price"
                  prefix="¥"
                  className="jy-num"
                  inputMode="decimal"
                  placeholder={C.createChannelPricePlaceholder}
                  value={priceText}
                  disabled={submitting}
                  onChange={(e) => {
                    setPriceText(e.target.value);
                    setConfirmed(false);
                  }}
                />
                <span className="jy-caption jy-num">
                  {plan.publicRatio != null
                    ? `${C.publicRatioHint(formatRatioText(plan.publicRatio))}${data.own.sellRateConfigured ? ` · ${C.sellRateConfigured(formatPriceCny(sellRate))}` : ""}`
                    : "请输入大于 0 的价格"}
                </span>
              </div>
            </div>
            <p className="jy-caption jy-gp-inline-warn">{C.createChannelNameHint}</p>

            <div className="jy-gp-field">
              <label className="jy-gp-field-label" htmlFor="jy-gp-new-cg-desc">
                {C.createChannelDescLabel}
              </label>
              <Input
                id="jy-gp-new-cg-desc"
                placeholder={C.createChannelDescPlaceholder}
                value={descriptionText}
                disabled={submitting}
                onChange={(e) => {
                  setDescriptionText(e.target.value);
                  setConfirmed(false);
                }}
              />
              {[...descriptionText.trim()].length > MAX_CHANNEL_GROUP_DESC_LEN - 30 && (
                <span className="jy-caption jy-num">{[...descriptionText.trim()].length}/{MAX_CHANNEL_GROUP_DESC_LEN}</span>
              )}
            </div>

            <div className="jy-gp-meta-toggle-box">
              <label className="jy-gp-switch-row">
                <Switch
                  size="small"
                  checked={defaultUsable}
                  disabled={submitting}
                  onChange={(checked) => {
                    setDefaultUsable(checked);
                    setConfirmed(false);
                  }}
                />
                <strong>{C.channelDefaultUsableLabel}</strong>
              </label>
              <p className="jy-caption" style={{ margin: 0 }}>
                {defaultUsable ? C.channelDefaultUsableOnHint : C.channelDefaultUsableOffHint}
              </p>
            </div>

            {plan.errors.length > 0 && (nameText.trim() || priceText.trim() || descriptionText.trim()) && (
              <StatusText level="crit">{plan.errors[0]}</StatusText>
            )}

            <div className="jy-gp-modal-note">
              <label htmlFor="jy-gp-new-cg-note">{C.modalNoteLabel}</label>
              <Input
                id="jy-gp-new-cg-note"
                maxLength={128}
                placeholder="例如：为新接入直连线路建立渠道分组"
                value={note}
                disabled={submitting}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>

            <Checkbox
              checked={confirmed}
              disabled={submitting || plan.errors.length > 0}
              onChange={(e) => setConfirmed(e.target.checked)}
            >
              <span>{C.createChannelConfirmCheck}</span>
            </Checkbox>

            <div className="jy-gp-panel-footer">
              <Button onClick={onClose} disabled={submitting}>取消</Button>
              <Button
                type="primary"
                loading={submitting}
                disabled={!confirmed || plan.errors.length > 0 || plan.publicRatio == null}
                onClick={() => void submit()}
              >
                {submitting ? C.createChannelSubmittingBtn : C.createChannelSubmitBtn}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function PricingChannelMetaModal({
  open,
  group,
  baseHash,
  initialDefaultUsable,
  onClose,
  onSaved,
  onStaleRefresh,
}: {
  open: boolean;
  group: ChannelGroupPricing | null;
  baseHash: string;
  initialDefaultUsable?: boolean | null;
  onClose: () => void;
  onSaved: (nextData: GroupPricingData, revision: GroupPricingRevision | null, localOnly: boolean) => void;
  onStaleRefresh: () => void;
}) {
  const [defaultUsable, setDefaultUsable] = useState(false);
  const [descriptionText, setDescriptionText] = useState("");
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [staleErr, setStaleErr] = useState<string | null>(null);
  const [errBox, setErrBox] = useState<{ title: string; desc?: string; raw?: string } | null>(null);

  useEffect(() => {
    if (!open || !group) return;
    const prevUsable = Boolean(group.defaultUsable);
    setDefaultUsable(initialDefaultUsable != null ? initialDefaultUsable : prevUsable);
    setDescriptionText(prevUsable ? (group.upstreamDescription ?? "") : (group.savedDescription ?? ""));
    setNote("");
    setConfirmed(false);
    setSubmitting(false);
    setStaleErr(null);
    setErrBox(null);
  }, [open, group, initialDefaultUsable]);

  const prevUsable = Boolean(group?.defaultUsable);
  const prevUpstreamDesc = prevUsable ? (group?.upstreamDescription ?? "") : "";
  const prevSavedDesc = group?.savedDescription ?? "";
  const trimmedDesc = descriptionText.trim();
  const canEnableDefaultUsable = Boolean(group?.inGroupRatio);
  const blockedEnableNoRatio = !canEnableDefaultUsable && defaultUsable;

  const descErr = useMemo(() => {
    if (/\p{Cc}/u.test(descriptionText)) return "分组说明不能包含控制字符";
    if ([...trimmedDesc].length > MAX_CHANNEL_GROUP_DESC_LEN) {
      return `分组说明不能超过 ${MAX_CHANNEL_GROUP_DESC_LEN} 个字符`;
    }
    return null;
  }, [descriptionText, trimmedDesc]);

  const upstreamWillChange = prevUsable !== defaultUsable || (defaultUsable && trimmedDesc !== prevUpstreamDesc);
  const localOnlyChange = !prevUsable && !defaultUsable && trimmedDesc !== prevSavedDesc;
  const hasChange = upstreamWillChange || localOnlyChange;
  const turningOff = prevUsable && !defaultUsable;
  const needConfirm = upstreamWillChange;

  const submit = async () => {
    if (!group || submitting || descErr || blockedEnableNoRatio || !hasChange || (needConfirm && !confirmed)) return;
    setSubmitting(true);
    setStaleErr(null);
    setErrBox(null);
    try {
      const res = await api("/api/group-pricing/channel-groups/visibility", {
        method: "PATCH",
        body: {
          name: group.name,
          description: trimmedDesc,
          defaultUsable,
          baseHash,
          confirmed: true,
          note: upstreamWillChange && note.trim() ? note.trim() : undefined,
        },
      });
      if (res?.ok && res?.status === "applied" && res?.data) {
        onSaved(res.data, res.revision ?? null, Boolean(res.localOnly));
      } else {
        onStaleRefresh();
        setErrBox({ title: C.partialTitle, desc: C.partialDesc });
      }
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_STALE" || e.code === "PRICING_UNRESOLVED_PENDING") {
        setStaleErr(e.code === "PRICING_UNRESOLVED_PENDING" ? C.pendingNoticeDesc : C.staleDesc);
      } else if (e.code === "OWN_OPTION_WRITE_DENIED") {
        setErrBox({ title: C.writeDeniedTitle, desc: C.writeDeniedDesc, raw: e.message });
      } else if (e.code === "GROUP_RATIO_MALFORMED") {
        setErrBox({ title: C.malformedTitle, desc: C.malformedDesc, raw: e.message });
      } else if (e.code === "OWN_OPTION_PARTIAL_WRITE" || e.code === "OWN_OPTION_UNVERIFIED") {
        onStaleRefresh();
        setErrBox({ title: e.message || C.partialTitle, desc: C.pendingNoticeDesc });
      } else {
        const desc = describeError(e);
        setErrBox({ title: desc.text, raw: e.message || desc.raw });
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!group) return null;

  return (
    <Modal
      open={open}
      onCancel={() => { if (!submitting) onClose(); }}
      title={C.editChannelMetaTitle(group.name)}
      width={560}
      destroyOnHidden
      mask={{ closable: !submitting }}
      footer={null}
    >
      <div className="jy-gp-modal-body">
        {staleErr && (
          <Alert
            type="warning"
            showIcon
            title={C.staleTitle}
            description={staleErr}
            action={
              <Button size="small" type="primary" onClick={() => { onStaleRefresh(); onClose(); }}>
                {C.staleRefreshBtn}
              </Button>
            }
          />
        )}

        {errBox && (
          <Alert
            type="error"
            showIcon
            title={errBox.title}
            description={
              <>
                {errBox.desc && <p style={{ margin: "0 0 6px" }}>{errBox.desc}</p>}
                {errBox.raw && <ErrorDetail raw={errBox.raw} />}
              </>
            }
          />
        )}

        <div className="jy-gp-assign-banner">
          <span className="jy-caption">{C.editChannelMetaStatusLabel}</span>
          <StatusText level={prevUsable ? "good" : "muted"}>
            {prevUsable ? C.channelVisibilityOnText(group.upstreamDescription) : C.channelVisibilityOffText}
          </StatusText>
        </div>

        <div className="jy-gp-meta-toggle-box">
          <label className="jy-gp-switch-row">
            <Switch
              size="small"
              checked={defaultUsable}
              disabled={submitting || (!canEnableDefaultUsable && !defaultUsable)}
              onChange={(checked) => {
                setDefaultUsable(checked);
                setConfirmed(false);
              }}
            />
            <strong>{C.channelDefaultUsableLabel}</strong>
          </label>
          <p className="jy-caption" style={{ margin: 0 }}>
            {!canEnableDefaultUsable && !defaultUsable
              ? C.editChannelMetaNoRatioHint
              : defaultUsable
                ? C.channelDefaultUsableOnHint
                : C.channelDefaultUsableOffHint}
          </p>
        </div>

        {blockedEnableNoRatio && (
          <Alert type="warning" showIcon title={C.editChannelMetaNoRatioHint} />
        )}

        {turningOff && (
          <Alert
            type="warning"
            showIcon
            title={C.editChannelMetaHideWarnTitle}
            description={
              <ul className="jy-gp-impact-list" style={{ marginTop: 4 }}>
                <li>{C.editChannelMetaHideWarnBase}</li>
                {group.inAutoGroups && <li>{C.editChannelMetaHideAutoWarn}</li>}
                {(group.specialUsableRuleCount ?? 0) > 0 && (
                  <li>{C.editChannelMetaHideSpecialWarn(group.specialUsableRuleCount!)}</li>
                )}
              </ul>
            }
          />
        )}

        {!prevUsable && !defaultUsable && (
          <Alert type="info" showIcon title={C.editChannelMetaLocalOnlyHint} />
        )}

        <div className="jy-gp-field">
          <label className="jy-gp-field-label" htmlFor="jy-gp-edit-cg-desc">
            {C.createChannelDescLabel}
          </label>
          <Input
            id="jy-gp-edit-cg-desc"
            placeholder={C.createChannelDescPlaceholder}
            value={descriptionText}
            disabled={submitting}
            onChange={(e) => {
              setDescriptionText(e.target.value);
              setConfirmed(false);
            }}
          />
          {[...trimmedDesc].length > MAX_CHANNEL_GROUP_DESC_LEN - 30 && (
            <span className="jy-caption jy-num">{[...trimmedDesc].length}/{MAX_CHANNEL_GROUP_DESC_LEN}</span>
          )}
          {!defaultUsable && prevUsable && !trimmedDesc && prevUpstreamDesc && (
            <span className="jy-caption">留空时会自动保留原说明「{prevUpstreamDesc}」暂存在控制台。</span>
          )}
        </div>

        {descErr && <StatusText level="crit">{descErr}</StatusText>}

        {upstreamWillChange && (
          <>
            <div className="jy-gp-modal-note">
              <label htmlFor="jy-gp-edit-cg-note">{C.editChannelMetaNoteLabel}</label>
              <Input
                id="jy-gp-edit-cg-note"
                maxLength={128}
                placeholder={C.editChannelMetaNotePlaceholder}
                value={note}
                disabled={submitting}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>

            <Checkbox
              checked={confirmed}
              disabled={submitting || !!descErr}
              onChange={(e) => setConfirmed(e.target.checked)}
            >
              <span>{C.editChannelMetaConfirmCheck}</span>
            </Checkbox>
          </>
        )}

        <div className="jy-gp-panel-footer">
          <Button onClick={onClose} disabled={submitting}>取消</Button>
          <Button
            type="primary"
            loading={submitting}
            disabled={!hasChange || !!descErr || blockedEnableNoRatio || (needConfirm && !confirmed)}
            onClick={() => void submit()}
          >
            {submitting
              ? C.createChannelSubmittingBtn
              : upstreamWillChange
                ? C.editChannelMetaSubmitBtn
                : C.editChannelMetaSaveLocalBtn}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
