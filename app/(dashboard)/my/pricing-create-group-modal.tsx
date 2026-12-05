"use client";
// 新建客户专属组两步引导弹窗：第一步创建客户组并绑定渠道专属价，确认写入成功后再进入第二步切组。
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Checkbox, Input, Modal, Select } from "antd";
import { api } from "../../../lib/client";
import type { ApiError } from "../../../lib/client";
import { describeError } from "../../../lib/error-copy";
import { EMPTY } from "../../../lib/format";
import { ErrorDetail } from "../../components/error-detail";
import { Icon } from "../../components/icons";
import { StatusSym, StatusText } from "../../components/status";
import { PricingAssignUserPanel } from "./pricing-assign-user-panel";
import { PRICING_COPY as C } from "./pricing-copy";
import {
  buildCreateCustomerGroupPlan,
  DEFAULT_REGISTER_RATIO,
  formatInputNumber,
  formatPriceCny,
  formatRatioText,
  formatSignedPrice,
  MAX_USER_GROUP_NAME_LEN,
  parsePositiveNumber,
  ratioFromPriceCny,
  roundPrice,
  suggestCustomerGroupName,
} from "./pricing-format";
import type {
  ChannelGroupPricing,
  CreateGroupOverrideRow,
  CustomerSearchHit,
  GroupPricingData,
  GroupPricingRevision,
  UserAssignmentRecord,
} from "./pricing-format";

export function PricingCreateGroupModal({
  open,
  data,
  channelMap,
  onClose,
  onCreated,
  onAssigned,
  onStaleRefresh,
}: {
  open: boolean;
  data: GroupPricingData;
  channelMap: Map<string, ChannelGroupPricing>;
  onClose: () => void;
  onCreated: (nextData: GroupPricingData, revision: GroupPricingRevision, userGroup: string) => void;
  onAssigned: (assignment?: UserAssignmentRecord) => void;
  onStaleRefresh: () => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerHits, setCustomerHits] = useState<CustomerSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [pickedCustomer, setPickedCustomer] = useState<CustomerSearchHit | null>(null);
  const [nameTouched, setNameTouched] = useState(false);

  const [userGroupText, setUserGroupText] = useState("");
  const [registerRatioText, setRegisterRatioText] = useState(String(DEFAULT_REGISTER_RATIO));
  const [rows, setRows] = useState<CreateGroupOverrideRow[]>([]);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [step2Busy, setStep2Busy] = useState(false);
  const [staleErr, setStaleErr] = useState<string | null>(null);
  const [partialRevision, setPartialRevision] = useState<GroupPricingRevision | null>(null);
  const [errBox, setErrBox] = useState<{ title: string; desc?: string; raw?: string } | null>(null);

  // 第一步成功后的锚定信息，供第二步严格关联 pricingRevisionId 与提交时锁定的客户
  const [createdInfo, setCreatedInfo] = useState<{
    userGroup: string;
    revisionId: number;
    sellRate: number;
    initialUser: CustomerSearchHit | null;
  } | null>(null);

  const searchSeq = useRef(0);
  const sellRate = data.own.sellRate || 1;

  useEffect(() => {
    if (!open) {
      searchSeq.current += 1;
      return;
    }
    setStep(1);
    setCustomerQuery("");
    setCustomerHits([]);
    setSearching(false);
    setPickedCustomer(null);
    setNameTouched(false);
    setUserGroupText("");
    setRegisterRatioText(String(DEFAULT_REGISTER_RATIO));
    setRows([]);
    setNote("");
    setConfirmed(false);
    setSubmitting(false);
    setStep2Busy(false);
    setStaleErr(null);
    setPartialRevision(null);
    setErrBox(null);
    setCreatedInfo(null);
  }, [open]);

  // 第一步可选客户搜索（按需查本地用户目录，零主站请求）
  useEffect(() => {
    if (!open || step !== 1) return;
    const q = customerQuery.trim();
    if (!q) {
      searchSeq.current += 1;
      setCustomerHits([]);
      setSearching(false);
      return;
    }
    const mine = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      const qs = new URLSearchParams({ q, limit: "8" });
      api(`/api/group-pricing/customers?${qs.toString()}`)
        .then((res) => {
          if (mine !== searchSeq.current) return;
          setCustomerHits(Array.isArray(res?.customers) ? res.customers : []);
        })
        .catch(() => {
          if (mine !== searchSeq.current) return;
          setCustomerHits([]);
        })
        .finally(() => {
          if (mine === searchSeq.current) setSearching(false);
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [open, step, customerQuery]);

  // 前端已知占用的分组名集合（服务端还会补查全角色用户目录与 UserUsableGroups）
  const knownOccupiedNames = useMemo(() => {
    const set = new Set<string>();
    for (const ug of data.userGroups) set.add(ug.name);
    for (const cg of data.channelGroups) {
      set.add(cg.name);
      for (const ov of cg.overrides) set.add(ov.userGroup);
    }
    return set;
  }, [data.userGroups, data.channelGroups]);

  const plan = useMemo(
    () =>
      buildCreateCustomerGroupPlan(
        { userGroupText, registerRatioText, rows },
        sellRate,
        channelMap,
        knownOccupiedNames,
      ),
    [userGroupText, registerRatioText, rows, sellRate, channelMap, knownOccupiedNames],
  );

  const selectedChannels = useMemo(() => new Set(rows.map((r) => r.channelGroup)), [rows]);

  const availableChannels = useMemo(
    () =>
      data.channelGroups
        .filter((cg) => cg.channelCount > 0 && !selectedChannels.has(cg.name))
        .map((cg) => ({
          value: cg.name,
          label: cg.description ? `${cg.name}（${cg.description}）` : cg.name,
        })),
    [data.channelGroups, selectedChannels],
  );

  const addChannelRow = (channelGroup: string | null) => {
    if (!channelGroup || selectedChannels.has(channelGroup)) return;
    const cg = channelMap.get(channelGroup);
    const defaultPrice = formatInputNumber(cg?.publicPriceCny ?? 1) || "1";
    setRows((prev) => [...prev, { channelGroup, priceText: defaultPrice }]);
    setConfirmed(false);
  };

  const handlePickCustomer = (hit: CustomerSearchHit) => {
    setPickedCustomer(hit);
    setCustomerQuery(hit.username);
    if (!nameTouched || !userGroupText.trim()) {
      const suggested = suggestCustomerGroupName(hit.username, knownOccupiedNames);
      if (suggested) setUserGroupText(suggested);
    }
  };

  const submitStep1 = async () => {
    if (submitting || plan.errors.length > 0 || plan.changes.length === 0 || plan.registerRatio == null || !confirmed) {
      return;
    }
    const lockedCustomer = pickedCustomer;
    setSubmitting(true);
    setStaleErr(null);
    setPartialRevision(null);
    setErrBox(null);
    try {
      const res = await api("/api/group-pricing/customer-group", {
        method: "POST",
        body: {
          baseHash: data.baseHash,
          userGroup: plan.userGroup,
          registerRatio: plan.registerRatio,
          changes: plan.changes,
          confirmed: true,
          floorCny: plan.floorCny ?? undefined,
          note: note.trim() || undefined,
        },
      });
      if (res?.ok && res?.status === "applied" && res?.data && res?.revision) {
        onCreated(res.data, res.revision, plan.userGroup);
        setCreatedInfo({
          userGroup: plan.userGroup,
          revisionId: res.revision.id,
          sellRate: res.data.own?.sellRate || sellRate,
          initialUser: lockedCustomer,
        });
        setStep(2);
      } else {
        onStaleRefresh();
        setErrBox({ title: C.partialTitle, desc: C.partialDesc });
      }
    } catch (err: any) {
      const e = err as ApiError;
      if (e.code === "PRICING_GROUP_EXISTS") {
        setErrBox({ title: C.createGroupExistsTitle, desc: C.createGroupExistsDesc, raw: e.message });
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
        setPartialRevision(e.payload.revision);
        onStaleRefresh();
      } else {
        const desc = describeError(e);
        setErrBox({ title: desc.text, raw: e.message || desc.raw });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const busy = submitting || step2Busy;
  const availableTargetGroups = useMemo(
    () => [
      ...(createdInfo ? [createdInfo.userGroup] : []),
      ...data.userGroups.map((u) => u.name),
    ],
    [createdInfo, data.userGroups],
  );

  return (
    <Modal
      open={open}
      onCancel={() => { if (!busy) onClose(); }}
      title={C.createModalTitle}
      width={780}
      destroyOnHidden
      mask={{ closable: !busy }}
      footer={null}
    >
      <div className="jy-gp-modal-body">
        <div className="jy-gp-steps" role="list" aria-label="新建流程步骤">
          <div role="listitem" className={`jy-gp-step${step === 1 ? " is-active" : " is-done"}`}>
            <span className="jy-gp-step-num jy-num">1</span>
            <span>{C.createStep1Label}</span>
          </div>
          <span className="jy-gp-step-sep">→</span>
          <div role="listitem" className={`jy-gp-step${step === 2 ? " is-active" : ""}`}>
            <span className="jy-gp-step-num jy-num">2</span>
            <span>{C.createStep2Label}</span>
          </div>
        </div>

        {step === 1 ? (
          <>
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

            {partialRevision ? (
              <>
                <Alert type="warning" showIcon title={C.partialTitle} description={C.partialDesc} />
                <div className="jy-gp-modal-table-wrap">
                  <table className="jy-gp-preview-table jy-num">
                    <thead>
                      <tr>
                        <th>对象</th>
                        <th className="r">改价后</th>
                        <th className="r">写入倍率</th>
                        <th className="r">状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {partialRevision.changes.map((ch, idx) => (
                        <tr key={idx}>
                          <td>
                            <strong>
                              {ch.target === "user_group_register"
                                ? C.historyRegisterItemLabel(ch.userGroup || plan.userGroup)
                                : ch.channelGroup}
                            </strong>
                          </td>
                          <td className="r">
                            {ch.target === "user_group_register" ? EMPTY : formatPriceCny(ch.afterPriceCny)}
                          </td>
                          <td className="r">{formatRatioText(ch.afterRatio)}</td>
                          <td className="r">
                            <StatusText level={ch.applied === true ? "good" : ch.applied === false ? "crit" : "warn"}>
                              {ch.applied === true ? "已更新" : ch.applied === false ? "未写入" : "待确认"}
                            </StatusText>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="jy-gp-panel-footer">
                  <Button type="primary" onClick={onClose}>知道了</Button>
                </div>
              </>
            ) : (
              <>
                {/* 可选客户搜索：自动建议组名并带入第二步 */}
                <div className="jy-gp-field">
                  <label className="jy-gp-field-label" htmlFor="jy-gp-create-customer-q">
                    {C.createCustomerLookupLabel}
                  </label>
                  <Input
                    id="jy-gp-create-customer-q"
                    prefix={<Icon name="search" />}
                    allowClear
                    placeholder={C.createCustomerLookupPlaceholder}
                    value={customerQuery}
                    disabled={submitting}
                    onChange={(e) => {
                      setCustomerQuery(e.target.value);
                      if (!e.target.value.trim()) setPickedCustomer(null);
                    }}
                  />
                  {customerQuery.trim() && (customerHits.length > 0 || searching) && (
                    <div className="jy-gp-inline-hits">
                      {searching && <span className="jy-caption">搜索中</span>}
                      {customerHits.map((hit) => (
                        <button
                          key={hit.id}
                          type="button"
                          disabled={submitting}
                          className={`jy-gp-hit-btn${pickedCustomer?.id === hit.id ? " is-active" : ""}`}
                          onClick={() => handlePickCustomer(hit)}
                        >
                          <span className="jy-gp-hit-user">
                            {hit.username}
                            {hit.displayName && hit.displayName !== hit.username && <small>{hit.displayName}</small>}
                          </span>
                          <span className="jy-gp-hit-group">当前 {hit.group || "未分组"} · ID {hit.id}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="jy-gp-form-grid">
                  <div className="jy-gp-field">
                    <label className="jy-gp-field-label" htmlFor="jy-gp-new-ug-name">
                      {C.createGroupNameLabel}
                    </label>
                    <Input
                      id="jy-gp-new-ug-name"
                      maxLength={MAX_USER_GROUP_NAME_LEN}
                      placeholder={C.createGroupNamePlaceholder}
                      value={userGroupText}
                      disabled={submitting}
                      onChange={(e) => {
                        setNameTouched(true);
                        setUserGroupText(e.target.value);
                        setConfirmed(false);
                      }}
                    />
                  </div>
                  <div className="jy-gp-field">
                    <label className="jy-gp-field-label" htmlFor="jy-gp-new-ug-ratio">
                      {C.createRegisterRatioLabel}
                    </label>
                    <Input
                      id="jy-gp-new-ug-ratio"
                      className="jy-num"
                      inputMode="decimal"
                      value={registerRatioText}
                      disabled={submitting}
                      onChange={(e) => {
                        setRegisterRatioText(e.target.value);
                        setConfirmed(false);
                      }}
                    />
                  </div>
                </div>
                <p className="jy-caption jy-gp-inline-warn">{C.createRegisterRatioWarn}</p>

                {/* 选择渠道分组并设置专属价 */}
                <div className="jy-gp-create-ch-bar">
                  <Select
                    showSearch
                    allowClear
                    placeholder={C.createAddChannelPlaceholder}
                    value={null}
                    options={availableChannels}
                    disabled={submitting || availableChannels.length === 0}
                    onChange={(val) => addChannelRow(val ?? null)}
                    style={{ width: "100%" }}
                  />
                </div>

                {rows.length === 0 ? (
                  <p className="jy-gp-empty jy-gp-empty--compact">{C.createChannelTableEmpty}</p>
                ) : (
                  <div className="jy-gp-modal-table-wrap">
                    <table className="jy-gp-preview-table jy-num">
                      <thead>
                        <tr>
                          <th>{C.colChannelGroup}</th>
                          <th className="r">{C.colPublicPrice}</th>
                          <th className="r">{C.costTitle}</th>
                          <th className="r">拟定专属价（元/美元）</th>
                          <th className="r">差额 / 利润空间</th>
                          <th className="r">{C.colAction}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row, idx) => {
                          const cg = channelMap.get(row.channelGroup);
                          const parsed = parsePositiveNumber(row.priceText);
                          const ratio = parsed != null ? ratioFromPriceCny(parsed, sellRate) : null;
                          const diffPub =
                            parsed != null && cg?.publicPriceCny != null ? roundPrice(parsed - cg.publicPriceCny) : null;
                          const margin =
                            parsed != null && cg?.cost.maxCny != null ? roundPrice(parsed - cg.cost.maxCny) : null;
                          const belowCost = margin != null && margin < -1e-6;
                          return (
                            <tr key={row.channelGroup}>
                              <td>
                                <div className="jy-gp-cg-cell">
                                  <strong>{row.channelGroup}</strong>
                                  {cg?.description && <span className="jy-gp-cg-desc">{cg.description}</span>}
                                </div>
                              </td>
                              <td className="r jy-muted">{formatPriceCny(cg?.publicPriceCny)}</td>
                              <td className="r jy-muted">
                                {cg?.cost.maxCny != null ? formatPriceCny(cg.cost.maxCny) : "未知"}
                              </td>
                              <td className="r">
                                <div className="jy-gp-after-inline">
                                  <Input
                                    size="small"
                                    prefix="¥"
                                    inputMode="decimal"
                                    className="jy-gp-cell-input jy-num"
                                    aria-label={`${row.channelGroup} 专属价`}
                                    value={row.priceText}
                                    disabled={submitting}
                                    onChange={(e) => {
                                      const next = [...rows];
                                      next[idx] = { ...row, priceText: e.target.value };
                                      setRows(next);
                                      setConfirmed(false);
                                    }}
                                  />
                                  <span className="jy-caption">{ratio != null ? formatRatioText(ratio) : "无效"}</span>
                                </div>
                              </td>
                              <td className="r">
                                <div className="jy-gp-create-diff-col">
                                  <span className="jy-caption">较公开 {formatSignedPrice(diffPub)}</span>
                                  {margin == null ? (
                                    <span className="jy-muted">成本未知</span>
                                  ) : belowCost ? (
                                    <span className="jy-gp-margin jy-gp-margin--crit">
                                      <StatusSym level="crit" />
                                      {formatSignedPrice(margin)}
                                    </span>
                                  ) : (
                                    <span className="jy-gp-margin jy-gp-margin--good">
                                      {formatSignedPrice(margin)}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="r">
                                <button
                                  type="button"
                                  className="jy-my-linkbtn jy-link"
                                  disabled={submitting}
                                  onClick={() => {
                                    setRows((prev) => prev.filter((r) => r.channelGroup !== row.channelGroup));
                                    setConfirmed(false);
                                  }}
                                >
                                  {C.removeNewBtn}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {plan.belowCostCount > 0 && (
                  <Alert type="warning" showIcon title={C.modalBelowCostWarn(plan.belowCostCount)} />
                )}

                {plan.errors.length > 0 && (userGroupText.trim() || rows.length > 0) && (
                  <StatusText level="crit">{plan.errors[0]}</StatusText>
                )}

                <div className="jy-gp-modal-note">
                  <label htmlFor="jy-gp-create-note">{C.modalNoteLabel}</label>
                  <Input
                    id="jy-gp-create-note"
                    maxLength={128}
                    placeholder="例如：为新客户创建专属渠道定价"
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
                  <span>{C.createConfirmCheck}</span>
                </Checkbox>

                <div className="jy-gp-panel-footer">
                  <Button onClick={onClose} disabled={submitting}>取消</Button>
                  <Button
                    type="primary"
                    loading={submitting}
                    disabled={!confirmed || plan.errors.length > 0 || plan.changes.length === 0}
                    onClick={() => void submitStep1()}
                  >
                    {submitting ? C.createSubmittingBtn : C.createSubmitBtn}
                  </Button>
                </div>
              </>
            )}
          </>
        ) : (
          createdInfo && (
            <PricingAssignUserPanel
              mode="post_create"
              sellRate={createdInfo.sellRate}
              availableTargetGroups={availableTargetGroups}
              lockedToGroup={createdInfo.userGroup}
              initialUser={createdInfo.initialUser}
              pricingRevisionId={createdInfo.revisionId}
              onBusyChange={setStep2Busy}
              onAssigned={onAssigned}
              onClose={onClose}
            />
          )
        )}
      </div>
    </Modal>
  );
}
