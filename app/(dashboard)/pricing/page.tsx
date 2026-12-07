"use client";
// 自营业务 → 定价管理（独立一级页面）：支持按渠道分组与按客户双视角调价，零 tab 嵌套，不触发自营分析轮询。
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { App, Button } from "antd";
import { api } from "../../../lib/client";
import { NAV_LABELS } from "../../../lib/brand";
import { OWN_STATION_UNSET_STEP, OWN_STATION_UNSET_TITLE } from "../../../lib/format";
import { workflowAction } from "../../../lib/workflow-actions";
import { ErrorState, Onboarding, PanelSkeleton } from "../../components/data-state";
import { Panel } from "../../components/panel";
import { useShellPage } from "../../components/shell-context";
import { useUrlParams } from "../../components/use-url-state";
import { StationDrawer } from "../stations/station-drawer";
import type { StationDrawerHandle } from "../stations/station-drawer";
import { fetchOwnStationState, ownStationRestoreLabel } from "../stations/own-station-state";
import type { OwnStationState } from "../stations/own-station-state";
import { PricingTab } from "../my/pricing-tab";

const SETUP = workflowAction("setup_own_station");

const COPY = {
  setupDesc: "设置好自营站点后，可在这里按渠道分组联动调价，或按客户查看并批量调整专属价。",
  setupSteps: [
    OWN_STATION_UNSET_STEP,
    { title: "填写超级管理员的访问令牌", desc: "平时只读取分组倍率与渠道，仅在你确认更新时才写回主站。" },
    { title: "回到这里管理定价", desc: "支持改公开价时保持客户差额跟调、按参考成本保底拉齐与逐项恢复。" },
  ],
  setupFigure: "设置完成后，可按渠道分组或按客户双视角查看与调整主站定价。",
  ownStationsReadFailed: "读不到自营站点配置，请稍后重试",
  ownArchivedTitle: "自营站点已归档",
  ownArchivedDesc: "恢复原自营站点并更新令牌即可保留全部渠道分组、定价历史与客户记录，无需重新配置。",
  ownRestoreBtn: (name: string) => `恢复「${name}」并更新令牌`,
  ownConflictTitle: "同时存在多个在用的自营站点",
  ownConflictDesc: "请先到「上游资源」归档多余的自营站点，只保留原来那一个。",
  goStations: "前往上游资源",
};

export default function PricingPage() {
  const { message } = App.useApp();
  const router = useRouter();
  const [urlParams, setUrlParams] = useUrlParams();
  const initialView = urlParams.get("view") === "customer" ? "customer" : "group";
  const initialGroup = urlParams.get("group");
  const initialUserGroup = urlParams.get("userGroup");

  const [unconfigured, setUnconfigured] = useState(false);
  const [ownState, setOwnState] = useState<OwnStationState | null>(null);
  const [ownStateError, setOwnStateError] = useState<Error | null>(null);
  const [meta, setMeta] = useState<{ asOf: number | null; tz?: string }>({ asOf: null });
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const drawerRef = useRef<StationDrawerHandle>(null);
  const [stationTypes, setStationTypes] = useState<any[]>([]);

  useEffect(() => {
    api("/api/meta").then((m) => setStationTypes(m?.types || [])).catch(() => {});
  }, []);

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

  const openOwnStation = useCallback(async (trigger?: HTMLElement | null) => {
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
      drawerRef.current?.open(state.station, trigger, { own: true, focus: "accessToken" });
      return;
    }
    if (state.status === "archived") {
      if (state.stations.length === 1) {
        drawerRef.current?.open(state.stations[0], trigger, { own: true, restore: true, focus: "accessToken" });
      } else {
        setUnconfigured(true);
      }
      return;
    }
    drawerRef.current?.open(null, trigger, { own: true });
  }, [inspectOwnStation, message, router]);

  const autoReloadedRef = useRef(false);
  const reload = useCallback((manual = false) => {
    if (manual) autoReloadedRef.current = false;
    setUnconfigured(false);
    setOwnState(null);
    setOwnStateError(null);
    return refreshRef.current?.().catch(() => {});
  }, []);

  // 未配置分支里若识别出已有在用自营站点，单次自动切回 PricingTab 重新挂载取数
  useEffect(() => {
    if (unconfigured && ownState?.status === "active" && !autoReloadedRef.current) {
      autoReloadedRef.current = true;
      void reload(false);
    }
  }, [unconfigured, ownState, reload]);

  const onRefresh = useCallback(async () => {
    if (refreshRef.current) return refreshRef.current();
    const state = await inspectOwnStation();
    if (state?.status === "active") {
      autoReloadedRef.current = false;
      setUnconfigured(false);
      setOwnState(null);
      setOwnStateError(null);
    }
  }, [inspectOwnStation]);

  const onFreshness = useCallback((asOf: number | null, tz?: string) => {
    autoReloadedRef.current = false;
    setMeta({ asOf, tz });
  }, []);
  const registerRefresh = useCallback((fn: (() => Promise<void>) | null) => { refreshRef.current = fn; }, []);
  const onUnconfigured = useCallback(() => {
    setUnconfigured(true);
    void inspectOwnStation();
  }, [inspectOwnStation]);
  const onUrlPatch = useCallback(
    (patch: Record<string, string | null | undefined>) => setUrlParams(patch),
    [setUrlParams],
  );

  useShellPage({ onRefresh, asOf: meta.asOf, tz: meta.tz, layout: unconfigured ? "scroll" : "viewport" });

  let content: ReactNode;
  if (unconfigured) {
    if (ownStateError) {
      content = (
        <Panel label={NAV_LABELS.pricing}>
          <ErrorState center what={COPY.ownStationsReadFailed} error={ownStateError} onRetry={() => void reload(true)} />
        </Panel>
      );
    } else if (!ownState || (ownState.status === "active" && !autoReloadedRef.current)) {
      content = <PanelSkeleton lines={4} />;
    } else if (ownState.status === "active") {
      content = (
        <Panel label={NAV_LABELS.pricing}>
          <ErrorState center what={COPY.ownStationsReadFailed} onRetry={() => void reload(true)} />
        </Panel>
      );
    } else if (ownState.status === "archived") {
      const multi = ownState.stations.length > 1;
      content = (
        <Panel label={NAV_LABELS.pricing}>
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
        <Panel label={NAV_LABELS.pricing}>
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
  } else {
    content = (
      <PricingTab
        initialView={initialView}
        initialGroup={initialGroup}
        initialUserGroup={initialUserGroup}
        onUrlPatch={onUrlPatch}
        onOpenOwnSettings={(trigger) => void openOwnStation(trigger)}
        onUnconfigured={onUnconfigured}
        onFreshness={onFreshness}
        registerRefresh={registerRefresh}
      />
    );
  }

  return (
    <div className="jy-page jy-pricing-page">
      {content}
      <StationDrawer ref={drawerRef} types={stationTypes} onSaved={() => reload(true)} />
    </div>
  );
}
