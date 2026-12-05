"use client";
// 定价管理 → 按客户视角：按用户名/显示名/用户组按需检索，右栏一屏跨渠道分组查看并批量调整该客户组的专属价。
import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Input, Popover, Select, Tooltip } from "antd";
import { api } from "../../../lib/client";
import { EMPTY } from "../../../lib/format";
import { Icon } from "../../components/icons";
import { StatusSym, StatusText } from "../../components/status";
import { PRICING_COPY as C } from "./pricing-copy";
import {
  applyUserGroupBatchDelta,
  applyUserGroupCostFloor,
  applyUserGroupFloor,
  buildUserGroupDraftPlan,
  formatInputNumber,
  formatPriceCny,
  formatRatioText,
  formatSignedPrice,
  initUserGroupDraft,
  parsePositiveNumber,
  ratioFromPriceCny,
  roundPrice,
} from "./pricing-format";
import type {
  ChannelGroupPricing,
  CustomerSearchHit,
  GroupPricingData,
  UserGroupDraft,
  UserGroupDraftPlan,
  UserGroupPricingView,
} from "./pricing-format";

type UserFilter = "all" | "overrides" | "belowCost";
const QUICK_STEPS = [-0.1, -0.05, 0.05, 0.1, 0.2] as const;
const stepLabel = (s: number) => (s > 0 ? `+${s}` : `${s}`);

export function PricingCustomerPane({
  data,
  views,
  channelMap,
  selectedName,
  draft,
  onSelectUserGroup,
  onDraftChange,
  onOpenApply,
  onAssignCustomer,
}: {
  data: GroupPricingData;
  views: UserGroupPricingView[];
  channelMap: Map<string, ChannelGroupPricing>;
  selectedName: string;
  draft: UserGroupDraft | null;
  onSelectUserGroup: (view: UserGroupPricingView) => void;
  onDraftChange: (next: UserGroupDraft) => void;
  onOpenApply: (view: UserGroupPricingView, plan: UserGroupDraftPlan) => void;
  onAssignCustomer?: (customer: CustomerSearchHit) => void;
}) {
  const { message } = App.useApp();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<UserFilter>("all");
  const [hits, setHits] = useState<CustomerSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [pickedCustomer, setPickedCustomer] = useState<CustomerSearchHit | null>(null);
  const [floorOpen, setFloorOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const searchSeq = useRef(0);

  const sellRate = data.own.sellRate || 1;

  // 输入关键词时按需查本地目录接口（220ms 防抖，不轮询、不请求主站）。
  useEffect(() => {
    const q = search.trim();
    if (!q) {
      searchSeq.current += 1;
      setHits([]);
      setSearching(false);
      return;
    }
    const mine = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      const qs = new URLSearchParams({ q, limit: "20" });
      api(`/api/group-pricing/customers?${qs.toString()}`)
        .then((res) => {
          if (mine !== searchSeq.current) return;
          setHits(Array.isArray(res?.customers) ? res.customers : []);
        })
        .catch(() => {
          if (mine !== searchSeq.current) return;
          setHits([]);
        })
        .finally(() => {
          if (mine === searchSeq.current) setSearching(false);
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [search]);

  const hitGroups = useMemo(() => new Set(hits.map((h) => h.group).filter(Boolean)), [hits]);

  const filteredViews = useMemo(() => {
    const q = search.trim().toLowerCase();
    return views.filter((v) => {
      if (filter === "overrides" && v.overrideCount === 0) return false;
      if (filter === "belowCost" && v.belowCostCount === 0) return false;
      if (q) {
        const matchName = v.name.toLowerCase().includes(q);
        const matchSample = v.sampleUsers.some((u) => u.toLowerCase().includes(q));
        const matchHit = hitGroups.has(v.name);
        if (!matchName && !matchSample && !matchHit) return false;
      }
      return true;
    });
  }, [views, filter, search, hitGroups]);

  const selectedView = useMemo(
    () => views.find((v) => v.name === selectedName) || null,
    [views, selectedName],
  );

  const plan = useMemo<UserGroupDraftPlan>(() => {
    if (!selectedView || !draft) {
      return { items: [], errors: [], belowCostCount: 0, flooredCount: 0, changes: [], floorCny: null };
    }
    return buildUserGroupDraftPlan(selectedView, draft, sellRate, channelMap);
  }, [selectedView, draft, sellRate, channelMap]);

  const channelKeys = useMemo(() => {
    if (!selectedView || !draft) return [];
    return [...selectedView.overrides.map((o) => o.channelGroup), ...draft.addedOrder];
  }, [selectedView, draft]);

  const selectedCount = useMemo(() => {
    if (!draft) return 0;
    return channelKeys.filter((k) => draft.overrides[k]?.selected).length;
  }, [draft, channelKeys]);

  const allSelected = channelKeys.length > 0 && selectedCount === channelKeys.length;
  const someSelected = selectedCount > 0;

  const availableChannels = useMemo(() => {
    if (!draft) return [];
    return data.channelGroups
      .filter((cg) => !draft.overrides[cg.name])
      .map((cg) => ({
        value: cg.name,
        label: cg.description ? `${cg.name}（${cg.description}）` : cg.name,
      }));
  }, [data.channelGroups, draft]);

  const filterCounts = {
    all: views.length,
    overrides: views.filter((v) => v.overrideCount > 0).length,
    belowCost: views.filter((v) => v.belowCostCount > 0).length,
  };

  const handleSelectCustomerHit = (hit: CustomerSearchHit) => {
    const target = views.find((v) => v.name === hit.group);
    if (!target) {
      message.info(`客户「${hit.username}」所在分组「${hit.group || "未分组"}」暂无可展示的定价记录`);
      return;
    }
    setPickedCustomer(hit);
    onSelectUserGroup(target);
  };

  const applyStep = (delta: number) => {
    if (!draft) return;
    onDraftChange(applyUserGroupBatchDelta(draft, delta, sellRate));
    setBatchText("");
    setBatchOpen(false);
  };

  const onApplyCustomBatch = () => {
    const raw = batchText.trim();
    const delta = Number(raw);
    if (!raw || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) {
      message.warning("请输入非零的加减金额，例如 +0.2 或 -0.1");
      return;
    }
    applyStep(delta);
  };

  const onLiftEachCost = () => {
    if (!draft) return;
    const { draft: next, lifted } = applyUserGroupCostFloor(draft, channelMap, sellRate);
    onDraftChange(next);
    if (lifted === 0) message.info("已勾选价格均不低于各自参考成本");
    else message.success(`已将 ${lifted} 项价格拉齐到各自参考成本`);
  };

  const onApplyFloor = (floor: number) => {
    if (!draft) return;
    if (!Number.isFinite(floor) || floor <= 0) {
      message.warning("请先填写大于 0 的保底价");
      return;
    }
    const { draft: next, lifted } = applyUserGroupFloor(draft, floor, sellRate);
    onDraftChange(next);
    setFloorOpen(false);
    if (lifted === 0) message.info(C.liftFloorNone);
    else message.success(C.liftFloorDone(lifted));
  };

  const onQuickAddChannel = (channelGroup: string | null) => {
    if (!channelGroup || !draft || draft.overrides[channelGroup]) return;
    const cg = channelMap.get(channelGroup);
    const defaultPrice = formatInputNumber(cg?.publicPriceCny ?? 1) || "1";
    onDraftChange({
      ...draft,
      overrides: {
        ...draft.overrides,
        [channelGroup]: {
          channelGroup,
          selected: true,
          action: "set",
          priceText: defaultPrice,
          isNew: true,
          floored: false,
        },
      },
      addedOrder: [...draft.addedOrder, channelGroup],
    });
  };

  const draftDirty =
    selectedView && draft
      ? plan.items.length > 0 || plan.errors.length > 0 || draft.addedOrder.length > 0
      : false;

  const floorPopoverContent = draft ? (
    <div className="jy-gp-popover-form">
      <label className="jy-caption" htmlFor="jy-gp-user-floor">{C.floorPriceLabel}</label>
      <div className="jy-gp-popover-row">
        <Input
          id="jy-gp-user-floor"
          size="small"
          className="jy-gp-pop-input jy-num"
          inputMode="decimal"
          prefix="¥"
          placeholder="如 1.6"
          value={draft.floorPriceText}
          onChange={(e) => onDraftChange({ ...draft, floorPriceText: e.target.value })}
          onPressEnter={() => {
            const val = parsePositiveNumber(draft.floorPriceText);
            if (val != null) onApplyFloor(val);
          }}
        />
        <Button
          size="small"
          type="primary"
          onClick={() => {
            const val = parsePositiveNumber(draft.floorPriceText);
            if (val == null) message.warning("请先填写大于 0 的保底价");
            else onApplyFloor(val);
          }}
        >
          {C.liftFloorBtn}
        </Button>
      </div>
    </div>
  ) : null;

  const batchPopoverContent = draft ? (
    <div className="jy-gp-popover-form">
      <div className="jy-gp-popover-chips">
        {QUICK_STEPS.map((s) => (
          <button key={s} type="button" className="jy-gp-step-btn jy-num" onClick={() => applyStep(s)}>
            {stepLabel(s)}
          </button>
        ))}
      </div>
      <div className="jy-gp-popover-row">
        <Input
          size="small"
          className="jy-gp-pop-input jy-num"
          inputMode="decimal"
          placeholder={C.batchDeltaPlaceholder}
          value={batchText}
          onChange={(e) => setBatchText(e.target.value)}
          onPressEnter={onApplyCustomBatch}
        />
        <Button size="small" type="primary" onClick={onApplyCustomBatch}>应用</Button>
      </div>
    </div>
  ) : null;

  return (
    <div className="jy-gp-workspace">
      {/* 左栏：按客户名/显示名/用户组检索 */}
      <aside className="jy-gp-rail" aria-label="客户用户组列表">
        <div className="jy-gp-rail-head">
          <Input
            size="small"
            prefix={<Icon name="search" />}
            type="search"
            allowClear
            placeholder={C.customerSearchPlaceholder}
            aria-label={C.customerSearchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="jy-seg jy-gp-rail-seg" role="tablist" aria-label="客户组筛选">
            <button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              className={filter === "all" ? "is-active" : undefined}
              onClick={() => setFilter("all")}
            >
              {C.filterAll}
              <span className="jy-gp-seg-count jy-num">{filterCounts.all}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "overrides"}
              className={filter === "overrides" ? "is-active" : undefined}
              onClick={() => setFilter("overrides")}
            >
              {C.filterOverrides}
              <span className="jy-gp-seg-count jy-num">{filterCounts.overrides}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "belowCost"}
              className={filter === "belowCost" ? "is-active" : undefined}
              onClick={() => setFilter("belowCost")}
            >
              {C.filterBelowCost}
              {filterCounts.belowCost > 0 && (
                <span className="jy-gp-seg-count is-crit jy-num">{filterCounts.belowCost}</span>
              )}
            </button>
          </div>
        </div>

        <div className="jy-gp-rail-list" role="listbox" aria-label="选择客户用户组">
          {search.trim() && (hits.length > 0 || searching) && (
            <div className="jy-gp-customer-hits">
              <div className="jy-gp-hits-label">
                {C.matchedCustomersTitle}
                {searching && <span className="jy-caption">搜索中</span>}
              </div>
              {hits.map((hit) => (
                <button
                  key={hit.id}
                  type="button"
                  className={`jy-gp-hit-btn${pickedCustomer?.id === hit.id && selectedName === hit.group ? " is-active" : ""}`}
                  onClick={() => handleSelectCustomerHit(hit)}
                >
                  <span className="jy-gp-hit-user" title={hit.displayName ? `${hit.username}（${hit.displayName}）` : hit.username}>
                    {hit.username}
                    {hit.displayName && hit.displayName !== hit.username && (
                      <small>{hit.displayName}</small>
                    )}
                  </span>
                  <span className="jy-gp-hit-group">→ {hit.group || "未分组"}</span>
                </button>
              ))}
            </div>
          )}

          {filteredViews.length === 0 ? (
            <p className="jy-gp-empty">{C.emptyUserGroups}</p>
          ) : (
            filteredViews.map((v) => {
              const active = v.name === selectedName;
              return (
                <button
                  key={v.name}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`jy-gp-group-btn${active ? " is-active" : ""}`}
                  onClick={() => {
                    setPickedCustomer(null);
                    onSelectUserGroup(v);
                  }}
                >
                  <div className="jy-gp-group-row1">
                    <span className="jy-gp-group-name" title={v.name}>{v.name}</span>
                    <span className="jy-gp-group-meta">
                      {v.belowCostCount > 0 && <StatusSym level="crit" />}
                      <span className="jy-caption jy-num">{C.channelOverrideCountText(v.overrideCount)}</span>
                    </span>
                  </div>
                  <div className="jy-gp-group-row2">
                    <span className="jy-caption jy-num">{C.activeUsersText(v.activeUsers, v.totalUsers)}</span>
                    {v.sampleUsers.length > 0 && (
                      <span className="jy-gp-sample-inline" title={v.sampleUsers.join("、")}>
                        {v.sampleUsers[0]}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* 右栏：选中客户用户组在全部渠道分组下的专属价 */}
      {selectedView && draft && (
        <section className="jy-gp-editor" aria-label={`${selectedView.name} 客户专属价调整`}>
          <header className="jy-gp-editor-head">
            <div className="jy-gp-head-stack">
              <div className="jy-gp-head-main">
                <h2>{selectedView.name}</h2>
                <span className="jy-gp-head-meta jy-num">
                  <span>{C.channelOverrideCountText(selectedView.overrideCount)}</span>
                  <span className="jy-gp-dot">·</span>
                  <Tooltip title={selectedView.sampleUsers.length ? `示例成员：${selectedView.sampleUsers.join("、")}` : undefined}>
                    <span>{C.activeUsersText(selectedView.activeUsers, selectedView.totalUsers)}</span>
                  </Tooltip>
                  {pickedCustomer && pickedCustomer.group === selectedView.name && (
                    <>
                      <span className="jy-gp-dot">·</span>
                      <span>定位自：{pickedCustomer.username}</span>
                      {onAssignCustomer && (
                        <button
                          type="button"
                          className="jy-my-linkbtn jy-link jy-gp-inline-link"
                          onClick={() => onAssignCustomer(pickedCustomer)}
                        >
                          {C.assignPickedUserBtn}
                        </button>
                      )}
                    </>
                  )}
                  {data.own.sellRateConfigured && (
                    <>
                      <span className="jy-gp-dot">·</span>
                      <span>{C.sellRateConfigured(formatPriceCny(data.own.sellRate))}</span>
                    </>
                  )}
                </span>
              </div>
              {selectedView.totalUsers > 1 && (
                <p className="jy-gp-shared-note">
                  <StatusText level="warn">{C.sharedGroupWarn(selectedView.totalUsers)}</StatusText>
                </p>
              )}
            </div>
          </header>

          {/* 单行快捷调价栏 */}
          <div className="jy-gp-ribbon">
            <div className="jy-gp-ribbon-row jy-gp-ribbon-row--tools">
              <span className="jy-gp-ribbon-label">已选渠道快捷加减</span>
              <div className="jy-gp-step-group" role="group" aria-label="客户专属价快捷加减">
                {QUICK_STEPS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="jy-gp-step-btn jy-num"
                    disabled={selectedCount === 0}
                    onClick={() => applyStep(s)}
                  >
                    {stepLabel(s)}
                  </button>
                ))}
              </div>
              <Button size="small" disabled={selectedCount === 0} onClick={onLiftEachCost}>
                {C.liftEachCostBtn}
              </Button>
              <Popover
                open={floorOpen}
                onOpenChange={setFloorOpen}
                content={floorPopoverContent}
                trigger="click"
                placement="bottomLeft"
              >
                <Button size="small" disabled={selectedCount === 0}>
                  {draft.floorPriceText ? `保底 ¥${draft.floorPriceText}` : C.customFloorBtn}
                </Button>
              </Popover>
              <Popover
                open={batchOpen}
                onOpenChange={setBatchOpen}
                content={batchPopoverContent}
                trigger="click"
                placement="bottomLeft"
              >
                <Button size="small" disabled={selectedCount === 0}>{C.batchDeltaApply}</Button>
              </Popover>
              <div className="jy-gp-ribbon-spacer" />
              <Select
                size="small"
                showSearch
                allowClear
                placeholder={C.addChannelOverridePlaceholder}
                value={null}
                onChange={(val) => onQuickAddChannel(val ?? null)}
                options={availableChannels}
                className="jy-gp-add-select"
                disabled={availableChannels.length === 0}
              />
            </div>
          </div>

          {/* 中间表体：唯一内部滚动区 */}
          <div className="jy-gp-table-section">
            {channelKeys.length === 0 ? (
              <p className="jy-gp-empty">{C.customerTableEmpty}</p>
            ) : (
              <div className="jy-gp-table-wrap">
                <table className="jy-gp-table jy-num">
                  <thead>
                    <tr>
                      <th className="jy-gp-col-check">
                        <Checkbox
                          aria-label="全选渠道分组"
                          checked={allSelected}
                          indeterminate={!allSelected && someSelected}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            const next = { ...draft.overrides };
                            for (const k of Object.keys(next)) next[k] = { ...next[k], selected: checked };
                            onDraftChange({ ...draft, overrides: next });
                          }}
                        />
                      </th>
                      <th>{C.colChannelGroup}</th>
                      <th className="r">{C.colPublicPrice}</th>
                      <th className="r">{C.colBefore}</th>
                      <th className="r">{C.colAfter}</th>
                      <th className="r">{C.colMargin}</th>
                      <th className="r">{C.colAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ...selectedView.overrides.map((o) => ({ existing: o, name: o.channelGroup })),
                      ...draft.addedOrder.map((name) => ({ existing: null, name })),
                    ].map(({ existing, name }) => {
                      const row = draft.overrides[name];
                      if (!row) return null;
                      const cg = channelMap.get(name) ?? null;
                      const desc = cg?.description ?? existing?.description ?? null;
                      const publicPrice = cg?.publicPriceCny ?? existing?.publicPriceCny ?? null;
                      const costMax = cg?.cost.maxCny ?? existing?.costMaxCny ?? null;
                      const parsedPrice = row.action === "remove" ? publicPrice : parsePositiveNumber(row.priceText);
                      const computedRatio = row.action === "remove" ? null : (parsedPrice != null ? ratioFromPriceCny(parsedPrice, sellRate) : null);
                      const delta = existing && parsedPrice != null ? parsedPrice - existing.priceCny : null;
                      const changed = row.selected && (
                        row.action === "remove"
                        || !existing
                        || (computedRatio != null && Math.abs(computedRatio - existing.ratio) > 1e-9)
                      );
                      const margin = costMax != null && parsedPrice != null ? roundPrice(parsedPrice - costMax) : null;
                      const belowCost = margin != null && margin < -1e-6;

                      return (
                        <tr key={name} className={changed ? "is-edited" : !row.selected ? "is-skipped" : undefined}>
                          <td className="jy-gp-col-check">
                            <Checkbox
                              aria-label={`勾选 ${name}`}
                              checked={row.selected}
                              onChange={(e) =>
                                onDraftChange({
                                  ...draft,
                                  overrides: { ...draft.overrides, [name]: { ...row, selected: e.target.checked } },
                                })
                              }
                            />
                          </td>
                          <td>
                            <Tooltip title={desc || undefined}>
                              <div className="jy-gp-cg-cell">
                                <span className="jy-gp-ug-name">{name}</span>
                                {desc && <span className="jy-gp-cg-desc">{desc}</span>}
                              </div>
                            </Tooltip>
                          </td>
                          <td className="r">
                            <span className="jy-muted">{formatPriceCny(publicPrice)}</span>
                          </td>
                          <td className="r">
                            {existing ? (
                              <Tooltip title={`主站倍率 ${formatRatioText(existing.ratio)}`}>
                                <span className="jy-gp-before-inline">
                                  <span>{formatPriceCny(existing.priceCny)}</span>
                                  {existing.diffFromPublicCny != null && (
                                    <span className="jy-gp-before-diff">
                                      {Math.abs(existing.diffFromPublicCny) < 1e-6
                                        ? C.diffPublicSame
                                        : existing.diffFromPublicCny < 0
                                          ? C.diffPublicBelow(formatPriceCny(Math.abs(existing.diffFromPublicCny)))
                                          : C.diffPublicAbove(formatPriceCny(existing.diffFromPublicCny))}
                                    </span>
                                  )}
                                </span>
                              </Tooltip>
                            ) : (
                              <span className="jy-caption">原走公开价</span>
                            )}
                          </td>
                          <td className="r">
                            {row.action === "remove" ? (
                              <span className="jy-gp-after-inline">
                                <span>{formatPriceCny(publicPrice)}</span>
                                <StatusText level="info">{C.willRemoveTag}</StatusText>
                              </span>
                            ) : (
                              <div className="jy-gp-after-inline">
                                <Input
                                  size="small"
                                  prefix="¥"
                                  inputMode="decimal"
                                  className="jy-gp-cell-input jy-num"
                                  aria-label={`${name} 改价后价格`}
                                  disabled={!row.selected}
                                  value={row.priceText}
                                  onChange={(e) =>
                                    onDraftChange({
                                      ...draft,
                                      overrides: {
                                        ...draft.overrides,
                                        [name]: { ...row, priceText: e.target.value, floored: false },
                                      },
                                    })
                                  }
                                />
                                <span className="jy-gp-inline-delta">
                                  {row.isNew ? (
                                    <StatusText level="info">{C.newOverrideTag}</StatusText>
                                  ) : row.floored ? (
                                    <StatusText level="warn">{C.flooredTag}</StatusText>
                                  ) : computedRatio == null ? (
                                    <StatusText level="crit">无效</StatusText>
                                  ) : delta != null && Math.abs(delta) > 1e-6 ? (
                                    <span className={delta > 0 ? "jy-gp-up" : "jy-gp-down"}>
                                      {formatSignedPrice(delta)}
                                    </span>
                                  ) : (
                                    <span className="jy-muted">{formatRatioText(computedRatio)}</span>
                                  )}
                                </span>
                              </div>
                            )}
                          </td>
                          <td className="r">
                            {margin == null ? (
                              <span className="jy-muted">{EMPTY}</span>
                            ) : belowCost ? (
                              <Tooltip title={`该渠道参考成本 ${formatPriceCny(costMax)}`}>
                                <span className="jy-gp-margin jy-gp-margin--crit">
                                  <StatusSym level="crit" />
                                  {formatSignedPrice(margin)}
                                </span>
                              </Tooltip>
                            ) : Math.abs(margin) <= 1e-6 ? (
                              <span className="jy-gp-margin jy-gp-margin--flat">平本</span>
                            ) : (
                              <Tooltip title={`该渠道参考成本 ${formatPriceCny(costMax)}`}>
                                <span className="jy-gp-margin jy-gp-margin--good">
                                  {formatSignedPrice(margin)}
                                </span>
                              </Tooltip>
                            )}
                          </td>
                          <td className="r">
                            {existing ? (
                              <button
                                type="button"
                                className="jy-my-linkbtn jy-link"
                                onClick={() =>
                                  onDraftChange({
                                    ...draft,
                                    overrides: {
                                      ...draft.overrides,
                                      [name]: {
                                        ...row,
                                        selected: true,
                                        action: row.action === "remove" ? "set" : "remove",
                                        floored: false,
                                      },
                                    },
                                  })
                                }
                              >
                                {row.action === "remove" ? C.cancelRestoreBtn : C.restorePublicBtn}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="jy-my-linkbtn jy-link"
                                onClick={() => {
                                  const nextOv = { ...draft.overrides };
                                  delete nextOv[name];
                                  onDraftChange({
                                    ...draft,
                                    overrides: nextOv,
                                    addedOrder: draft.addedOrder.filter((n) => n !== name),
                                  });
                                }}
                              >
                                {C.removeNewBtn}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 底部固定操作栏 */}
          <div className={`jy-gp-action-bar${draftDirty ? " is-dirty" : ""}`} role="region" aria-label="待提交客户专属价汇总">
            <div className="jy-gp-action-info">
              {plan.errors.length > 0 ? (
                <StatusText level="crit">{plan.errors[0]}</StatusText>
              ) : draftDirty ? (
                <>
                  <strong>{C.pendingBarSummary(0, plan.changes.length)}</strong>
                  {plan.flooredCount > 0 && <span className="jy-caption">{C.pendingBarFloored(plan.flooredCount)}</span>}
                  {plan.belowCostCount > 0 && <StatusText level="crit">{C.pendingBarBelowCost(plan.belowCostCount)}</StatusText>}
                </>
              ) : (
                <span className="jy-caption">{C.customerIdleBarHint(selectedCount, channelKeys.length)}</span>
              )}
            </div>
            <div className="jy-gp-action-btns">
              {draftDirty && (
                <Button size="small" onClick={() => onDraftChange(initUserGroupDraft(selectedView))}>
                  {C.resetDraftBtn}
                </Button>
              )}
              <Button
                type="primary"
                size="small"
                disabled={!draftDirty || plan.items.length === 0 || plan.errors.length > 0}
                onClick={() => onOpenApply(selectedView, plan)}
              >
                {C.reviewAndApplyBtn}
              </Button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
