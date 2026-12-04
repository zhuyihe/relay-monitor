"use client";
// 自营业务：自营站点的用户收入、上游成本、毛利与净利，按概览 / 模型与渠道分标签（用户搬到了「用户运营」页）。
// 数据来自 /api/own/analytics（同范围 60 秒内复用成功结果，约 30 秒自动刷新一次）；
// 每日收入图只画收入（ui-design-spec §5.3），取的就是这个接口的逐日收入，不再另读慢的 /api/analytics 逐日上游成本；
// 时间窗口都按服务端的业务时区划日，不传浏览器时区；
// 按明细细算另走 /api/own/audit，开销大，只在点按钮时请求。
import "../../styles/pages/my.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "antd";
import { api } from "../../../lib/client";
import { visibleInterval } from "../../../lib/visible-interval.js";
import { NAV_LABELS } from "../../../lib/brand";
import { OWN_STATION_UNSET_STEP, OWN_STATION_UNSET_TITLE, RANGE_TEXT } from "../../../lib/format";
import { workflowAction } from "../../../lib/workflow-actions";
import { ErrorState, Onboarding, PanelSkeleton, RefreshFailedBanner } from "../../components/data-state";
import { Icon } from "../../components/icons";
import { Panel } from "../../components/panel";
import { EQ_TEXT, ProfitEquation } from "../../components/profit-equation";
import { RangePicker } from "../../components/range-picker";
import { TabPanel, Tabs } from "../../components/seg";
import { useShellPage } from "../../components/shell-context";
import { StationDrawer } from "../stations/station-drawer";
import type { StationDrawerHandle } from "../stations/station-drawer";
import { useUrlParams, useUrlState } from "../../components/use-url-state";
import { ModelsTab } from "./models-tab";
import { FC_TITLE, OVERVIEW_TITLES, OverviewTab } from "./overview-tab";
import { PricingTab } from "./pricing-tab";
import { PRICING_COPY } from "./pricing-copy";
import { describeError } from "../../../lib/error-copy";
import { MY_TEXT, RANGES, RANGE_OPTIONS, TABS, TAB_TEXT, deriveOwn } from "./shared";
import type { MyTab, OwnRange } from "./shared";

const TAB_DEFS: { key: MyTab; label: string }[] = TABS.map((key) => ({ key, label: TAB_TEXT[key] }));

// 没设置自营站点时的「去设置」：名字和去处取动作表（lib/workflow-actions.js）
const SETUP = workflowAction("setup_own_station");

// 只在这一页出现的说法（design/ui-copy-spec.md §11）；第一步就是共用的「怎么设置」
const COPY = {
  setupDesc: "自营业务会汇总自营站点的收入：减去上游成本得出毛利，再减去固定成本得出净利。",
  setupSteps: [
    OWN_STATION_UNSET_STEP,
    { title: "填写超级管理员的访问令牌", desc: "平时只读取用户、渠道和用量记录，不改动自营站点；仅在你主动使用分组定价时才写回倍率。" },
    { title: "回到这里查看利润", desc: "设置好后刷新本页，之后每 30 秒自动更新。" },
  ],
  setupFigure: "设置完成后，这里会算出毛利和净利，并列出消费最多的用户和模型。",
  unreadable: "读不到自营站点的数据",
  tabsLabel: "自营业务视图",
  ownSettings: "自营站点设置",
};

export default function MyStationPage() {
  // 默认近 7 天：「今天」在早上几乎是空的，首屏看不出走势
  const [urlParams, setUrlParams] = useUrlParams();
  const [range, setRange] = useUrlState<OwnRange>("range", "7d", RANGES);
  const [tab, setTab] = useUrlState<MyTab>("tab", "overview", TABS);
  const pricingGroup = urlParams.get("group");
  const isPricing = tab === "pricing";
  const pricingRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const pricingHistoryRef = useRef<(() => void) | null>(null);
  const [pricingMeta, setPricingMeta] = useState<{ asOf: number | null; tz?: string }>({ asOf: null });

  // data 是最近一次成功的结果（可能是上一个范围的，换范围时先留着变淡显示）
  const [data, setData] = useState<any>(null);
  // 最近一次读取失败（哪个范围、什么错）
  const [err, setErr] = useState<{ range: string; error: Error } | null>(null);
  const [unconfigured, setUnconfigured] = useState(false);
  const [asOf, setAsOf] = useState<number | null>(null);
  // 自营站点只在这一页设置：同一个抽屉，own 模式（名字、地址、令牌、用户 ID、售价、读取服务）
  const drawerRef = useRef<StationDrawerHandle>(null);
  const [stationTypes, setStationTypes] = useState<any[]>([]);
  useEffect(() => { api("/api/meta").then((m) => setStationTypes(m?.types || [])).catch(() => {}); }, []);
  const openOwnStation = async (trigger?: HTMLElement | null) => {
    let own: any = null;
    try { own = ((await api("/api/stations"))?.stations || []).find((station: any) => station.isOwn) || null; } catch { /* 读不到就当新设置 */ }
    drawerRef.current?.open(own, trigger, { own: true });
  };

  // 按明细细算（开销大，只在点按钮时才逐条看用量记录）
  const [audit, setAudit] = useState<any>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<Error | null>(null);
  const [auditRows, setAuditRows] = useState(4000);
  const [auditOpen, setAuditOpen] = useState(false);

  // 客户端缓存：同范围 60 秒内直接复用；收入确认不了的结果不复用，下次照常重取（接口也不缓存它）
  const cacheRef = useRef<Record<string, { at: number; data: any }>>({});
  const rangeRef = useRef<string>(range);
  rangeRef.current = range;

  const load = useCallback(async (force: boolean, r: string = rangeRef.current, rethrow = false, refresh = false) => {
    const cached = cacheRef.current[r];
    if (!force && cached && !cached.data?.profit?.incomeUnconfirmed && Date.now() - cached.at < 60000) {
      setData(cached.data);
      setErr(null);
      setUnconfigured(false);
      setAsOf(Date.parse(cached.data.generatedAt) || null);
      return;
    }
    try {
      const res = await api(`/api/own/analytics?range=${r}`, refresh ? { method: "POST" } : undefined);
      cacheRef.current[r] = { at: Date.now(), data: res };
      // 响应回来时范围已切走则丢弃
      if (rangeRef.current !== r) return;
      setData(res);
      setErr(null);
      setUnconfigured(false);
      setAsOf(Date.parse(res.generatedAt) || null);
    } catch (e: any) {
      if (rangeRef.current !== r) return;
      // 没设置自营站点是引导场景，不当错误处理（接口带 OWN_STATION_UNSET，lib/error-copy.js）
      if (describeError(e).category === "unset") {
        setUnconfigured(true);
        setErr(null);
        return;
      }
      setErr({ range: r, error: e });
      // 顶栏刷新要拿到失败，由外壳提示
      if (rethrow) throw e;
    }
  }, []);

  // 范围变化立即拉取；约 60 秒自动刷新一次，切回标签页立即刷一次；分组定价页签独立加载，不触发分析轮询
  useEffect(() => {
    if (isPricing) return;
    load(false, range);
    return visibleInterval(() => load(true), 60000);
  }, [range, load, isPricing]);

  // 范围一换，上一次细算的结果就不是这段时间的了
  useEffect(() => {
    setAudit(null);
    setAuditError(null);
  }, [range]);

  const runAudit = async () => {
    const r = rangeRef.current;
    setAuditing(true);
    setAuditError(null);
    try {
      const res = await api(`/api/own/audit?range=${r}&maxRows=${auditRows}`);
      if (rangeRef.current === r) setAudit(res);
    } catch (e: any) {
      if (rangeRef.current === r) {
        setAuditError(e);
        setAudit(null);
      }
    } finally {
      setAuditing(false);
    }
  };

  const reload = useCallback(() => {
    if (isPricing && pricingRefreshRef.current) return pricingRefreshRef.current().catch(() => {});
    return load(true);
  }, [isPricing, load]);
  const onRefresh = useCallback(() => {
    if (isPricing && pricingRefreshRef.current) return pricingRefreshRef.current();
    return load(true, rangeRef.current, true, true);
  }, [isPricing, load]);
  const onPricingFreshness = useCallback((nextAsOf: number | null, tz?: string) => setPricingMeta({ asOf: nextAsOf, tz }), []);
  const registerPricingRefresh = useCallback((fn: (() => Promise<void>) | null) => { pricingRefreshRef.current = fn; }, []);
  const registerPricingHistory = useCallback((fn: (() => void) | null) => { pricingHistoryRef.current = fn; }, []);
  const onSelectPricingGroup = useCallback((group: string) => setUrlParams({ group: group || null }), [setUrlParams]);
  const onPricingUnconfigured = useCallback(() => setUnconfigured(true), []);

  // 外壳会把范围控件渲染两次，元素要稳定；没设置自营站点或处于分组定价时不给时间范围
  const rangePicker = useMemo(
    () => (unconfigured || isPricing ? undefined : <RangePicker value={range} options={RANGE_OPTIONS} tz={data?.tz} range={data?.range === range && data.startMs != null ? data : undefined} onChange={(x) => setRange(x as OwnRange)} />),
    [unconfigured, isPricing, range, setRange, data],
  );
  useShellPage({ onRefresh, asOf: isPricing ? pricingMeta.asOf : asOf, range: rangePicker, tz: isPricing ? pricingMeta.tz : data?.tz });

  const view = useMemo(() => (data ? deriveOwn(data) : null), [data]);

  if (unconfigured) {
    return (
      <div className="jy-page jy-my">
        <Onboarding
          title={OWN_STATION_UNSET_TITLE}
          desc={COPY.setupDesc}
          steps={COPY.setupSteps}
          action={
            <Button type="primary" size="large" onClick={(event) => void openOwnStation(event.currentTarget)}>
              {SETUP.label}
            </Button>
          }
          figureNote={COPY.setupFigure}
        />
        <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
      </div>
    );
  }

  const tabsBar = (
    <Tabs<MyTab>
      tabs={TAB_DEFS}
      active={tab}
      onChange={setTab}
      idPrefix="my"
      label={COPY.tabsLabel}
      extra={
        <div className="jy-gp-tabs-extra">
          {isPricing && (
            <Button onClick={() => pricingHistoryRef.current?.()}>{PRICING_COPY.historyBtn}</Button>
          )}
          {/* 已经设置好：按钮写它去的那一页的名字，不写「去设置」（规范 §3.5 只用于还没设置） */}
          <Button icon={<Icon name="gear" />} onClick={(event) => void openOwnStation(event.currentTarget)}>
            {COPY.ownSettings}
          </Button>
        </div>
      }
    />
  );

  // 分组定价独立加载，不依赖自营分析接口成功
  if (isPricing) {
    return (
      <div className="jy-page jy-my">
        {tabsBar}
        <TabPanel idPrefix="my" tabKey="pricing" active>
          <PricingTab
            initialGroup={pricingGroup}
            onSelectGroupParam={onSelectPricingGroup}
            onOpenOwnSettings={(trigger) => void openOwnStation(trigger)}
            onUnconfigured={onPricingUnconfigured}
            onFreshness={onPricingFreshness}
            registerRefresh={registerPricingRefresh}
            registerOpenHistory={registerPricingHistory}
          />
        </TabPanel>
        <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
      </div>
    );
  }

  const currentErr = err && err.range === range ? err : null;
  // 没有数据，或手里只有别的范围的旧数据而当前范围失败了：整页报错
  if (!view || (currentErr && data.range !== range)) {
    if (currentErr) {
      return (
        <div className="jy-page jy-my">
          {tabsBar}
          <Panel label={NAV_LABELS.my}>
            <ErrorState center what={COPY.unreadable} error={currentErr.error} onRetry={() => load(true)} />
          </Panel>
          <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
        </div>
      );
    }
    const blank = { value: null };
    return (
      <div className="jy-page jy-my" aria-busy="true">
        {tabsBar}
        {/* 和概览同一个版式（指标行、等式、两行 8 + 4），数据回来时不跳 */}
        <PanelSkeleton title={OVERVIEW_TITLES.metrics} lines={1} />
        <ProfitEquation title={EQ_TEXT.business(RANGE_TEXT[range])} revenue={blank} upstream={blank} fixed={blank} loading />
        <div className="jy-grid-8-4">
          <PanelSkeleton title={OVERVIEW_TITLES.income} height={220} />
          <PanelSkeleton title={MY_TEXT.topUsers} lines={5} />
        </div>
        <div className="jy-grid-8-4">
          <PanelSkeleton title={FC_TITLE} lines={5} />
          <PanelSkeleton title={OVERVIEW_TITLES.topModels} lines={5} className="jy-my-top-models" />
        </div>
        <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
      </div>
    );
  }

  const stale = data.range !== range;
  // 标签内容的说明文字跟着手里数据的范围走，避免旧数据配新标题
  const shown = (RANGES as readonly string[]).includes(data.range) ? (data.range as OwnRange) : range;
  const audits = {
    audit,
    auditing,
    auditError,
    auditRows,
    setAuditRows,
    run: runAudit,
    open: auditOpen,
    setOpen: setAuditOpen,
    rate: view.rate,
  };

  return (
    <div className="jy-page jy-my">
      {currentErr && (
        // 自动刷新失败不清空页面，保留上次的数据
        <RefreshFailedBanner asOf={asOf} tz={data.tz} error={currentErr.error} onRetry={() => load(true)} />
      )}
      {tabsBar}
      {/* 外层包一层：隐藏的标签面板不参与页面的间距 */}
      <div className={stale ? "jy-my-busy" : undefined} aria-busy={stale || undefined}>
        <TabPanel idPrefix="my" tabKey="overview" active={tab === "overview"}>
          <OverviewTab v={view} range={shown} asOf={asOf} onRange={setRange} onTab={setTab} reload={reload} />
        </TabPanel>
        <TabPanel idPrefix="my" tabKey="models" active={tab === "models"}>
          <ModelsTab v={view} range={shown} reload={reload} audit={audits} />
        </TabPanel>
      </div>
      <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
    </div>
  );
}
