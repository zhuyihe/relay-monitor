"use client";
// 自营业务 → 定价管理（独立一级页面）：支持按渠道分组与按客户双视角调价，零 tab 嵌套，不触发自营分析轮询。
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "antd";
import { api } from "../../../lib/client";
import { OWN_STATION_UNSET_STEP, OWN_STATION_UNSET_TITLE } from "../../../lib/format";
import { workflowAction } from "../../../lib/workflow-actions";
import { Onboarding } from "../../components/data-state";
import { useShellPage } from "../../components/shell-context";
import { useUrlParams } from "../../components/use-url-state";
import { StationDrawer } from "../stations/station-drawer";
import type { StationDrawerHandle } from "../stations/station-drawer";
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
};

export default function PricingPage() {
  const [urlParams, setUrlParams] = useUrlParams();
  const initialView = urlParams.get("view") === "customer" ? "customer" : "group";
  const initialGroup = urlParams.get("group");
  const initialUserGroup = urlParams.get("userGroup");

  const [unconfigured, setUnconfigured] = useState(false);
  const [meta, setMeta] = useState<{ asOf: number | null; tz?: string }>({ asOf: null });
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const drawerRef = useRef<StationDrawerHandle>(null);
  const [stationTypes, setStationTypes] = useState<any[]>([]);

  useEffect(() => {
    api("/api/meta").then((m) => setStationTypes(m?.types || [])).catch(() => {});
  }, []);

  const openOwnStation = useCallback(async (trigger?: HTMLElement | null) => {
    let own: any = null;
    try {
      own = ((await api("/api/stations"))?.stations || []).find((s: any) => s.isOwn) || null;
    } catch { /* 读不到就当新设置 */ }
    drawerRef.current?.open(own, trigger, { own: true });
  }, []);

  const reload = useCallback(() => {
    setUnconfigured(false);
    return refreshRef.current?.().catch(() => {});
  }, []);

  const onRefresh = useCallback(() => {
    if (refreshRef.current) return refreshRef.current();
    return Promise.resolve();
  }, []);

  const onFreshness = useCallback((asOf: number | null, tz?: string) => setMeta({ asOf, tz }), []);
  const registerRefresh = useCallback((fn: (() => Promise<void>) | null) => { refreshRef.current = fn; }, []);
  const onUnconfigured = useCallback(() => setUnconfigured(true), []);
  const onUrlPatch = useCallback(
    (patch: Record<string, string | null | undefined>) => setUrlParams(patch),
    [setUrlParams],
  );

  useShellPage({ onRefresh, asOf: meta.asOf, tz: meta.tz, layout: unconfigured ? "scroll" : "viewport" });

  if (unconfigured) {
    return (
      <div className="jy-page jy-pricing-page">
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

  return (
    <div className="jy-page jy-pricing-page">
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
      <StationDrawer ref={drawerRef} types={stationTypes} onSaved={reload} />
    </div>
  );
}
