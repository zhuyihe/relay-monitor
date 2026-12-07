"use client";
// 自营业务：自营站点的用户收入、上游成本、毛利与净利，按概览 / 模型与渠道分标签（用户搬到了「用户运营」页）。
// 数据来自 /api/own/analytics（同范围 60 秒内复用成功结果，约 30 秒自动刷新一次）；
// 每日收入图只画收入（ui-design-spec §5.3），取的就是这个接口的逐日收入，不再另读慢的 /api/analytics 逐日上游成本；
// 时间窗口都按服务端的业务时区划日，不传浏览器时区；
// 按明细细算另走 /api/own/audit，开销大，只在点按钮时请求。
import "../../styles/pages/my.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { App, Button } from "antd";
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
import { fetchOwnStationState, ownStationRestoreLabel } from "../stations/own-station-state";
import type { OwnStationState } from "../stations/own-station-state";
import { useUrlParams, useUrlState } from "../../components/use-url-state";
import { ModelsTab } from "./models-tab";
import { FC_TITLE, OVERVIEW_TITLES, OverviewTab } from "./overview-tab";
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
  ownStationsReadFailed: "读不到自营站点配置，请稍后重试",
  ownArchivedTitle: "自营站点已归档",
  ownArchivedDesc: "恢复原自营站点并更新令牌即可保留全部渠道绑定、渠道健康监测、定价历史与日志数据，无需重新配置。",
  ownRestoreBtn: (name: string) => `恢复「${name}」并更新令牌`,
  ownConflictTitle: "同时存在多个在用的自营站点",
  ownConflictDesc: "请先到「上游资源」归档多余的自营站点，只保留原来那一个。",
  goStations: "前往上游资源",
};

export default function MyStationPage() {
  const { message } = App.useApp();
  const router = useRouter();
  // 默认近 7 天：「今天」在早上几乎是空的，首屏看不出走势
  const [urlParams] = useUrlParams();
  const [range, setRange] = useUrlState<OwnRange>("range", "7d", RANGES);
  const [tab, setTab] = useUrlState<MyTab>("tab", "overview", TABS);
  const legacyPricing = urlParams.get("tab") === "pricing";
  const legacyGroup = urlParams.get("group");

  useEffect(() => {
    if (!legacyPricing) return;
    const qs = new URLSearchParams();
    if (legacyGroup) qs.set("group", legacyGroup);
    const suffix = qs.toString();
    router.replace(suffix ? `/pricing?${suffix}` : "/pricing");
  }, [legacyPricing, legacyGroup, router]);

  // data 是最近一次成功的结果（可能是上一个范围的，换范围时先留着变淡显示）
  const [data, setData] = useState<any>(null);
  // 最近一次读取失败（哪个范围、什么错）
  const [err, setErr] = useState<{ range: string; error: Error } | null>(null);
  const [unconfigured, setUnconfigured] = useState(false);
  const [ownState, setOwnState] = useState<OwnStationState | null>(null);
  const [ownStateError, setOwnStateError] = useState<Error | null>(null);
  const [asOf, setAsOf] = useState<number | null>(null);
  // 自营站点只在这一页设置：同一个抽屉，own 模式（名字、地址、令牌、用户 ID、售价、读取服务）
  const drawerRef = useRef<StationDrawerHandle>(null);
  const [stationTypes, setStationTypes] = useState<any[]>([]);
  useEffect(() => { api("/api/meta").then((m) => setStationTypes(m?.types || [])).catch(() => {}); }, []);
  const inspectOwnStation = useCallback(async () => {
    try {
      const { state } = await fetchOwnStationState(api);
      setOwnState(state);
      setOwnStateError(null);
      return state;
    } catch (e: any) {
      setOwnState(null);
      setOwnStateError(e);
      return null;
    }
  }, []);
  const openOwnStation = async (trigger?: HTMLElement | null) => {
    const state = await inspectOwnStation();
    if (!state) {
      message.error(COPY.ownStationsReadFailed);
      return;
    }
    if (state.status === "conflict") {
      message.warning(COPY.ownConflictDesc);
      router.push("/stations");
      return;
    }
    if (state.status === "active") {
      drawerRef.current?.open(state.station, trigger, { own: true });
      return;
    }
    if (state.status === "archived") {
      if (state.stations.length === 1) {
        drawerRef.current?.open(state.stations[0], trigger, { own: true, restore: true, focus: "accessToken" });
      } else {
        reqSeqRef.current += 1;
        cacheRef.current = {};
        stationIdRef.current = null;
        resetAudit();
        setData(null);
        setErr(null);
        setUnconfigured(true);
      }
      return;
    }
    drawerRef.current?.open(null, trigger, { own: true });
  };

  // 按明细细算（开销大，只在点按钮时才逐条看用量记录）
  const [audit, setAudit] = useState<any>(null);
  const [auditing, setAuditing] = useState(false);
  const [auditError, setAuditError] = useState<Error | null>(null);
  const [auditRows, setAuditRows] = useState(4000);
  const [auditOpen, setAuditOpen] = useState(false);

  // 客户端缓存：同范围 60 秒内直接复用；收入确认不了的结果不复用，下次照常重取（接口也不缓存它）
  const cacheRef = useRef<Record<string, { at: number; data: any }>>({});
  const stationIdRef = useRef<string | null>(null);
  const reqSeqRef = useRef(0);
  const auditSeqRef = useRef(0);
  const rangeRef = useRef<string>(range);
  rangeRef.current = range;

  const resetAudit = useCallback(() => {
    auditSeqRef.current += 1;
    setAuditing(false);
    setAudit(null);
    setAuditError(null);
  }, []);

  const load = useCallback(async (force: boolean, r: string = rangeRef.current, rethrow = false, refresh = false) => {
    const seq = ++reqSeqRef.current;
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
      // 响应回来时范围已切走或有更新请求已发出则丢弃
      if (seq !== reqSeqRef.current || rangeRef.current !== r) return;
      const nextStationId = res?.station?.id ? String(res.station.id) : null;
      if (nextStationId && stationIdRef.current && stationIdRef.current !== nextStationId) {
        cacheRef.current = {};
        resetAudit();
      }
      if (nextStationId) stationIdRef.current = nextStationId;
      cacheRef.current[r] = { at: Date.now(), data: res };
      autoReloadedRef.current = false;
      setData(res);
      setErr(null);
      setUnconfigured(false);
      setAsOf(Date.parse(res.generatedAt) || null);
    } catch (e: any) {
      if (seq !== reqSeqRef.current || rangeRef.current !== r) return;
      // 没设置自营站点或双活冲突是引导/冲突场景，不当普通错误处理；顺手清空旧站范围缓存
      if (e?.code === "OWN_STATION_ALREADY_EXISTS" || describeError(e).category === "unset") {
        cacheRef.current = {};
        stationIdRef.current = null;
        resetAudit();
        setData(null);
        setUnconfigured(true);
        setErr(null);
        void inspectOwnStation();
        return;
      }
      setErr({ range: r, error: e });
      // 顶栏刷新要拿到失败，由外壳提示
      if (rethrow) throw e;
    }
  }, [inspectOwnStation, resetAudit]);

  // 范围变化立即拉取；约 60 秒自动刷新一次，切回标签页立即刷一次；旧链接跳 /pricing 时不触发分析轮询
  useEffect(() => {
    if (legacyPricing) return;
    load(false, range);
    return visibleInterval(() => load(true), 60000);
  }, [range, load, legacyPricing]);

  // 范围一换，上一次细算的结果与在途请求都作废
  useEffect(() => {
    resetAudit();
  }, [range, resetAudit]);

  const autoReloadedRef = useRef(false);
  const reload = useCallback((manual = false) => {
    if (manual) autoReloadedRef.current = false;
    cacheRef.current = {};
    resetAudit();
    setUnconfigured(false);
    setOwnState(null);
    setOwnStateError(null);
    return load(true);
  }, [load, resetAudit]);

  const runAudit = async () => {
    const r = rangeRef.current;
    const seq = ++auditSeqRef.current;
    const startStationId = stationIdRef.current;
    setAuditing(true);
    setAuditError(null);
    try {
      const res = await api(`/api/own/audit?range=${r}&maxRows=${auditRows}`);
      if (seq !== auditSeqRef.current || rangeRef.current !== r) return;
      const resStationId = res?.station?.id ? String(res.station.id) : null;
      if (startStationId && resStationId && resStationId !== startStationId) {
        // 后台已完成换站：拒绝把新站细算写进旧站页面，顺手触发一次重拉对齐当前自营站点
        resetAudit();
        void reload(false);
        return;
      }
      if (stationIdRef.current !== startStationId) return;
      setAudit(res);
    } catch (e: any) {
      if (seq === auditSeqRef.current && rangeRef.current === r && stationIdRef.current === startStationId) {
        setAuditError(e);
        setAudit(null);
      }
    } finally {
      if (seq === auditSeqRef.current) setAuditing(false);
    }
  };
  const onRefresh = useCallback(() => load(true, rangeRef.current, true, true), [load]);

  // 未配置分支里若识别出已有在用自营站点（并发恢复或重试恢复），单次自动重拉切回业务，绝不落到新建引导
  useEffect(() => {
    if (unconfigured && ownState?.status === "active" && !autoReloadedRef.current) {
      autoReloadedRef.current = true;
      void reload(false);
    }
  }, [unconfigured, ownState, reload]);

  // 外壳会把范围控件渲染两次，元素要稳定；没设置自营站点时不给时间范围
  const rangePicker = useMemo(
    () => (unconfigured || legacyPricing ? undefined : <RangePicker value={range} options={RANGE_OPTIONS} tz={data?.tz} range={data?.range === range && data.startMs != null ? data : undefined} onChange={(x) => setRange(x as OwnRange)} />),
    [unconfigured, legacyPricing, range, setRange, data],
  );
  useShellPage({ onRefresh, asOf, range: rangePicker, tz: data?.tz });

  const view = useMemo(() => (data ? deriveOwn(data) : null), [data]);

  if (legacyPricing) return null;

  const tabsBar = (
    <Tabs<MyTab>
      tabs={TAB_DEFS}
      active={tab}
      onChange={setTab}
      idPrefix="my"
      label={COPY.tabsLabel}
      extra={
        // 已经设置好：按钮写它去的那一页的名字，不写「去设置」（规范 §3.5 只用于还没设置）
        <Button icon={<Icon name="gear" />} onClick={(event) => void openOwnStation(event.currentTarget)}>
          {COPY.ownSettings}
        </Button>
      }
    />
  );

  const currentErr = err && err.range === range ? err : null;
  let content: ReactNode;
  if (unconfigured) {
    if (ownStateError) {
      content = (
        <Panel label={NAV_LABELS.my}>
          <ErrorState center what={COPY.ownStationsReadFailed} error={ownStateError} onRetry={() => void reload(true)} />
        </Panel>
      );
    } else if (!ownState || (ownState.status === "active" && !autoReloadedRef.current)) {
      content = <PanelSkeleton lines={4} />;
    } else if (ownState.status === "active") {
      content = (
        <Panel label={NAV_LABELS.my}>
          <ErrorState center what={COPY.unreadable} onRetry={() => void reload(true)} />
        </Panel>
      );
    } else if (ownState.status === "archived") {
      const multi = ownState.stations.length > 1;
      content = (
        <Panel label={NAV_LABELS.my}>
          <div className="jy-state jy-state--center">
            <h3>{COPY.ownArchivedTitle}</h3>
            <p className="jy-caption">{COPY.ownArchivedDesc}</p>
            <div className="actions" style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
              {ownState.stations.map((station) => (
                <Button
                  key={station.id}
                  type="primary"
                  onClick={(event) => drawerRef.current?.open(station, event.currentTarget, { own: true, restore: true, focus: "accessToken" })}
                >
                  {COPY.ownRestoreBtn(ownStationRestoreLabel(station, multi))}
                </Button>
              ))}
              <Link href="/stations">
                <Button>{COPY.goStations}</Button>
              </Link>
            </div>
          </div>
        </Panel>
      );
    } else if (ownState.status === "conflict") {
      content = (
        <Panel label={NAV_LABELS.my}>
          <div className="jy-state jy-state--center">
            <h3>{COPY.ownConflictTitle}</h3>
            <p className="jy-caption">{COPY.ownConflictDesc}</p>
            <div className="actions">
              <Link href="/stations">
                <Button type="primary">{COPY.goStations}</Button>
              </Link>
            </div>
          </div>
        </Panel>
      );
    } else {
      content = (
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
      );
    }
  } else if (!view || (currentErr && data.range !== range)) {
    // 没有数据，或手里只有别的范围的旧数据而当前范围失败了：整页报错
    if (currentErr) {
      content = (
        <>
          {tabsBar}
          <Panel label={NAV_LABELS.my}>
            <ErrorState center what={COPY.unreadable} error={currentErr.error} onRetry={() => load(true)} />
          </Panel>
        </>
      );
    } else {
      const blank = { value: null };
      content = (
        <div aria-busy="true">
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
        </div>
      );
    }
  } else {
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
    content = (
      <>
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
      </>
    );
  }

  // 固定外层树形，让 StationDrawer 永远在同一位置，避免切标签后台刷新时卸载并丢失输入
  return (
    <div className="jy-page jy-my">
      {content}
      <StationDrawer ref={drawerRef} types={stationTypes} onSaved={() => reload(true)} />
    </div>
  );
}
