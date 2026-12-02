"use client";
import { useEffect, useState } from "react";
import { App, Button, Drawer, Grid, Input, InputNumber, Select, Switch } from "antd";
import { api } from "../../../lib/client";
import { COPY } from "./copy";
import type { ChannelHealthSettings } from "./types";

type Props = {
  open: boolean;
  settings: ChannelHealthSettings;
  hasProbeToken: boolean;
  secretsEncrypted: boolean;
  onClose: () => void;
  onSaved: (next: { settings: ChannelHealthSettings; hasProbeToken: boolean }) => void;
};

const INTERVAL_OPTIONS = [
  { value: 15, label: "15" },
  { value: 30, label: "30" },
  { value: 60, label: "60" },
];

export function ChannelHealthSettingsDrawer({
  open,
  settings,
  hasProbeToken,
  secretsEncrypted,
  onClose,
  onSaved,
}: Props) {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  const [enabled, setEnabled] = useState(settings.channelHealthEnabled);
  const [intervalMinutes, setIntervalMinutes] = useState(settings.channelHealthIntervalMinutes);
  const [slowSec, setSlowSec] = useState(Math.round(settings.channelHealthSlowMs / 1000));
  const [timeoutSec, setTimeoutSec] = useState(Math.round(settings.channelHealthTimeoutMs / 1000));
  const [probeToken, setProbeToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [probeUserId, setProbeUserId] = useState(settings.channelHealthProbeUserId || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setEnabled(settings.channelHealthEnabled);
    setIntervalMinutes(settings.channelHealthIntervalMinutes);
    setSlowSec(Math.max(1, Math.round(settings.channelHealthSlowMs / 1000)));
    setTimeoutSec(Math.max(1, Math.round(settings.channelHealthTimeoutMs / 1000)));
    setProbeToken("");
    setClearToken(false);
    setProbeUserId(settings.channelHealthProbeUserId || "");
  }, [open, settings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        channelHealthEnabled: enabled,
        channelHealthIntervalMinutes: Math.min(1440, Math.max(10, Math.round(intervalMinutes || 30))),
        channelHealthSlowMs: Math.min(30000, Math.max(1000, Math.round((slowSec || 3) * 1000))),
        channelHealthTimeoutMs: Math.min(30000, Math.max(1000, Math.round((timeoutSec || 8) * 1000))),
        channelHealthProbeUserId: probeUserId.trim() ? probeUserId.trim() : null,
      };
      if (clearToken) payload.channelHealthProbeToken = null;
      else if (probeToken.trim()) payload.channelHealthProbeToken = probeToken.trim();

      const res = await api("/api/settings", { method: "PUT", body: payload });
      message.success(COPY.settings.saved);
      onSaved({
        settings: {
          channelHealthEnabled: !!res.settings?.channelHealthEnabled,
          channelHealthIntervalMinutes: Number(res.settings?.channelHealthIntervalMinutes || 30),
          channelHealthTimeoutMs: Number(res.settings?.channelHealthTimeoutMs || 8000),
          channelHealthSlowMs: Number(res.settings?.channelHealthSlowMs || 3000),
          channelHealthProbeUserId: res.settings?.channelHealthProbeUserId ?? null,
        },
        hasProbeToken: !!res.channelHealthHasProbeToken,
      });
      onClose();
    } catch {
      message.error(COPY.settings.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "82vh" : 440}
      title={
        <div>
          <div>{COPY.settings.title}</div>
          <div className="jy-ch-sub">{COPY.settings.subtitle}</div>
        </div>
      }
      footer={
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button onClick={onClose}>{COPY.settings.cancel}</Button>
          <Button type="primary" loading={saving} onClick={handleSave}>
            {COPY.settings.save}
          </Button>
        </div>
      }
    >
      <div className="jy-ch-field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span>{COPY.settings.enabledLabel}</span>
        <Switch checked={enabled} onChange={setEnabled} />
      </div>

      <div className="jy-ch-field">
        <label className="jy-ch-field-label">{COPY.settings.intervalLabel}</label>
        <Select
          style={{ width: "100%" }}
          value={intervalMinutes}
          options={INTERVAL_OPTIONS}
          onChange={(v) => setIntervalMinutes(Number(v))}
        />
        <div className="jy-ch-field-hint">{COPY.settings.intervalHint}</div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <div className="jy-ch-field">
          <label className="jy-ch-field-label">{COPY.settings.slowLabel}</label>
          <InputNumber min={1} max={30} value={slowSec} onChange={(v) => setSlowSec(Number(v || 3))} style={{ width: "100%" }} />
        </div>
        <div className="jy-ch-field">
          <label className="jy-ch-field-label">{COPY.settings.timeoutLabel}</label>
          <InputNumber min={1} max={30} value={timeoutSec} onChange={(v) => setTimeoutSec(Number(v || 8))} style={{ width: "100%" }} />
        </div>
      </div>

      <div className="jy-ch-drawer-sec" style={{ borderTop: "1px solid var(--jy-rule)", paddingTop: 14 }}>
        <div className="jy-ch-field">
          <label className="jy-ch-field-label">{COPY.settings.tokenSection}</label>
          <div className="jy-ch-field-hint" style={{ marginBottom: 8 }}>
            {COPY.settings.tokenHint}
          </div>
          {!secretsEncrypted ? (
            <div className="jy-ch-field-hint">{COPY.settings.tokenNoSecretKey}</div>
          ) : (
            <>
              <Input.Password
                value={probeToken}
                disabled={clearToken}
                onChange={(e) => setProbeToken(e.target.value)}
                placeholder={hasProbeToken ? COPY.settings.tokenSaved : COPY.settings.tokenPlaceholder}
              />
              {hasProbeToken && (
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 0, marginTop: 4 }}
                  onClick={() => {
                    setClearToken((prev) => !prev);
                    setProbeToken("");
                  }}
                >
                  {COPY.settings.tokenClear}
                </Button>
              )}
            </>
          )}
        </div>

        <div className="jy-ch-field">
          <label className="jy-ch-field-label">{COPY.settings.userIdLabel}</label>
          <Input
            value={probeUserId}
            onChange={(e) => setProbeUserId(e.target.value)}
            placeholder={COPY.settings.userIdPlaceholder}
          />
        </div>
      </div>
    </Drawer>
  );
}
