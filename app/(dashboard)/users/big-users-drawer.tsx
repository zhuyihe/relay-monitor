"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Drawer, Grid, Input, Popconfirm, Spin } from "antd";
import { api } from "../../../lib/client";
import { Icon } from "../../components/icons";
import { Seg } from "../../components/seg";
import { COPY } from "./copy";
import { money } from "./users-format";
import type { BigUsersResponse, InactiveSavedBigUser, UsersPage, UsersRow } from "./users-format";

type Props = {
  open: boolean;
  rate: number;
  onClose: () => void;
  onSaved: () => void;
};

type FilterTab = "all" | "selected";
type KnownUser = {
  id: number;
  username: string;
  group?: string;
  disabled?: boolean;
  week?: number;
  balanceUsd?: number | null;
};

const SEARCH_DELAY_MS = 250;

function inactiveReasonLabel(reason: InactiveSavedBigUser["reason"]): string {
  if (reason === "disabled") return COPY.bigManage.reasonDisabled;
  if (reason === "admin") return COPY.bigManage.reasonAdmin;
  return COPY.bigManage.reasonMissing;
}

export function BigUsersDrawer({ open, rate, onClose, onSaved }: Props) {
  const { message } = App.useApp();
  const isMobile = Grid.useBreakpoint().md === false;

  const [bigInfo, setBigInfo] = useState<BigUsersResponse | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [rows, setRows] = useState<UsersRow[]>([]);
  const [weekReady, setWeekReady] = useState(false);
  const [pageNo, setPageNo] = useState(1);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [filterTab, setFilterTab] = useState<FilterTab>("all");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  // 记住已读过的用户基础信息，切到「已选」时即使对方在后面的分页里也能展示名字。
  const knownRef = useRef<Map<number, KnownUser>>(new Map());
  const sessionSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const stationIdRef = useRef<string | null>(null);
  const loadingListRef = useRef(false);

  const rememberUsers = useCallback((list: KnownUser[]) => {
    for (const item of list) {
      const prev = knownRef.current.get(item.id);
      knownRef.current.set(item.id, { ...prev, ...item });
    }
  }, []);

  const fetchCandidates = useCallback(async (q: string, targetPage: number, append: boolean) => {
    if (append && loadingListRef.current) return;
    const session = sessionSeqRef.current;
    const seq = ++listSeqRef.current;
    if (append) setLoadingMore(true);
    else {
      loadingListRef.current = true;
      setLoadingList(true);
      setSearchError(false);
    }
    try {
      const params = new URLSearchParams({ scope: "all", sort: "week", dir: "desc", page: String(targetPage) });
      if (q.trim()) params.set("q", q.trim());
      const res = (await api(`/api/users?${params.toString()}`)) as UsersPage;
      if (session !== sessionSeqRef.current || seq !== listSeqRef.current) return;
      if (stationIdRef.current && res.ownStationId && res.ownStationId !== stationIdRef.current) {
        message.warning(COPY.bigManage.stationChanged);
        setSearchError(true);
        return;
      }
      const fetched = res.list?.rows || [];
      rememberUsers(fetched.map((row) => ({
        id: row.id,
        username: row.username,
        group: row.group,
        disabled: row.disabled,
        week: row.week,
        balanceUsd: row.balanceUsd,
      })));
      setWeekReady(!!res.ready?.week);
      setPageNo(res.list?.page || targetPage);
      setPages(res.list?.pages || 1);
      setSearchError(false);
      setRows((prev) => {
        if (!append) return fetched;
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...fetched.filter((item) => !seen.has(item.id))];
      });
    } catch {
      if (session === sessionSeqRef.current && seq === listSeqRef.current) {
        if (!append) setSearchError(true);
        else message.error(COPY.bigManage.searchFailed);
      }
    } finally {
      if (session === sessionSeqRef.current && seq === listSeqRef.current) {
        loadingListRef.current = false;
        setLoadingList(false);
        setLoadingMore(false);
      }
    }
  }, [rememberUsers, message]);

  const loadInitial = useCallback(async () => {
    if (!open) return;
    const session = ++sessionSeqRef.current;
    listSeqRef.current += 1;
    loadingListRef.current = false;
    knownRef.current.clear();
    stationIdRef.current = null;
    setLoading(true);
    setLoadingList(false);
    setLoadingMore(false);
    setLoadFailed(false);
    setSearchError(false);
    try {
      const [bigRes, listRes] = await Promise.all([
        api("/api/users/big") as Promise<BigUsersResponse>,
        api("/api/users?scope=all&sort=week&dir=desc&page=1") as Promise<UsersPage>,
      ]);
      if (session !== sessionSeqRef.current) return;
      if (listRes.ownStationId && listRes.ownStationId !== bigRes.stationId) {
        setLoadFailed(true);
        message.warning(COPY.bigManage.stationChanged);
        return;
      }
      stationIdRef.current = bigRes.stationId;
      setBigInfo(bigRes);
      const initial = bigRes.mode === "manual"
        ? new Set(bigRes.userIds)
        : new Set((bigRes.big || []).map((user) => user.id));
      setSelectedIds(initial);

      const fetched = listRes.list?.rows || [];
      rememberUsers([
        ...(bigRes.big || []).map((user) => ({ id: user.id, username: user.username })),
        ...(bigRes.inactiveSaved || []).map((user) => ({
          id: user.id,
          username: user.username || COPY.bigManage.userFallback(user.id),
          disabled: user.reason === "disabled",
        })),
        ...fetched.map((row) => ({
          id: row.id,
          username: row.username,
          group: row.group,
          disabled: row.disabled,
          week: row.week,
          balanceUsd: row.balanceUsd,
        })),
      ]);
      setWeekReady(!!listRes.ready?.week);
      setRows(fetched);
      setPageNo(listRes.list?.page || 1);
      setPages(listRes.list?.pages || 1);
    } catch {
      if (session === sessionSeqRef.current) setLoadFailed(true);
    } finally {
      if (session === sessionSeqRef.current) setLoading(false);
    }
  }, [open, rememberUsers, message]);

  useEffect(() => {
    if (!open) {
      sessionSeqRef.current += 1;
      return;
    }
    setFilterTab("all");
    setSearchInput("");
    setSearchQuery("");
    loadInitial();
  }, [open, loadInitial]);

  useEffect(() => {
    if (!open || filterTab !== "all") return;
    if (searchInput === searchQuery) return;
    const timer = setTimeout(() => {
      setSearchQuery(searchInput);
      fetchCandidates(searchInput, 1, false);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open, filterTab, searchInput, searchQuery, fetchCandidates]);

  const inactiveMap = useMemo(() => {
    const map = new Map<number, InactiveSavedBigUser>();
    for (const item of bigInfo?.inactiveSaved || []) map.set(item.id, item);
    return map;
  }, [bigInfo]);

  const remainingInactive = useMemo(
    () => (bigInfo?.inactiveSaved || []).filter((item) => selectedIds.has(item.id)),
    [bigInfo, selectedIds],
  );

  const toggleOne = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const clearInactive = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of remainingInactive) next.delete(item.id);
      return next;
    });
  };

  const selectedRows = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    return [...selectedIds]
      .filter((id) => !inactiveMap.has(id))
      .map((id) => knownRef.current.get(id) || { id, username: COPY.bigManage.userFallback(id) })
      .filter((item) => !q || item.username.toLowerCase().includes(q) || String(item.id) === q)
      .sort((a, b) => (b.week ?? -1) - (a.week ?? -1) || a.id - b.id);
  }, [selectedIds, inactiveMap, searchInput, rows, bigInfo]);

  const submitSelection = async (mode: "manual" | "auto", userIds?: number[]) => {
    if (!bigInfo || saving) return;
    setSaving(true);
    try {
      const payload = mode === "manual"
        ? { stationId: bigInfo.stationId, revision: bigInfo.revision, mode, userIds: userIds ?? [] }
        : { stationId: bigInfo.stationId, revision: bigInfo.revision, mode };
      const saved = (await api("/api/users/big", { method: "PUT", body: payload })) as BigUsersResponse;
      if (mode === "auto") {
        message.success(COPY.bigManage.savedAuto);
      } else if (saved.big.length > 0) {
        message.success(COPY.bigManage.savedManual(saved.big.length));
      } else if ((saved.inactiveSaved?.length ?? 0) > 0) {
        message.success(COPY.bigManage.savedManualNoActive(saved.inactiveSaved!.length));
      } else {
        message.success(COPY.bigManage.savedManualEmpty);
      }
      onSaved();
      onClose();
    } catch (e: any) {
      if (e?.code === "REVISION_CONFLICT") {
        message.warning(COPY.bigManage.conflict);
        loadInitial();
      } else if (e?.code === "STATION_CHANGED") {
        message.warning(COPY.bigManage.stationChanged);
        loadInitial();
      } else if (e?.code === "DIRECTORY_NOT_READY") {
        message.error(COPY.bigManage.directoryNotReady);
      } else {
        message.error(COPY.bigManage.saveFailed);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveManual = () => {
    const ids = [...selectedIds].sort((a, b) => a - b);
    return submitSelection("manual", ids);
  };

  const activeSelectedCount = Math.max(0, selectedIds.size - remainingInactive.length);
  const visibleRows: KnownUser[] = filterTab === "selected" ? selectedRows : rows;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      placement={isMobile ? "bottom" : "right"}
      size={isMobile ? "86vh" : 520}
      title={
        <div>
          <div>{COPY.bigManage.title}</div>
          <p className="jy-users-manage-desc">
            {bigInfo?.mode === "manual" ? COPY.bigManage.manualDesc : COPY.bigManage.autoDesc}
          </p>
        </div>
      }
      footer={
        <div className="jy-users-manage-foot">
          <div className="jy-users-manage-foot-left">
            <span className="jy-caption">
              {remainingInactive.length > 0
                ? COPY.bigManage.selectedCountWithInactive(activeSelectedCount, remainingInactive.length)
                : COPY.bigManage.selectedCount(activeSelectedCount)}
            </span>
            {bigInfo?.mode === "manual" && (
              <Popconfirm
                title={COPY.bigManage.restoreAutoTitle}
                description={COPY.bigManage.restoreAutoDesc}
                okText={COPY.bigManage.restoreAutoOk}
                cancelText={COPY.bigManage.cancel}
                onConfirm={() => submitSelection("auto")}
              >
                <Button size="small" type="link" disabled={saving || loading}>
                  {COPY.bigManage.restoreAuto}
                </Button>
              </Popconfirm>
            )}
          </div>
          <div className="jy-users-manage-foot-right">
            <Button onClick={onClose} disabled={saving}>{COPY.bigManage.cancel}</Button>
            <Button type="primary" loading={saving} disabled={loading || loadFailed || !bigInfo} onClick={handleSaveManual}>
              {COPY.bigManage.save}
            </Button>
          </div>
        </div>
      }
    >
      {loading ? (
        <div style={{ padding: 48, textAlign: "center" }}><Spin /></div>
      ) : loadFailed ? (
        <div className="jy-state jy-state--center" style={{ padding: 32 }}>
          <p className="jy-caption">{COPY.bigManage.loadFailed}</p>
          <div className="actions"><Button onClick={loadInitial}>{COPY.bigManage.retry}</Button></div>
        </div>
      ) : (
        <div className="jy-users-manage-body">
          {remainingInactive.length > 0 && (
            <div className="jy-users-manage-inactive" role="status">
              <div className="jy-users-manage-inactive-head">
                <span>{COPY.bigManage.inactiveTitle(remainingInactive.length)}</span>
                <Button size="small" type="link" onClick={clearInactive}>{COPY.bigManage.inactiveClear}</Button>
              </div>
              <div className="jy-users-manage-inactive-list">
                {remainingInactive.map((item) => (
                  <span key={item.id} className="jy-users-manage-chip">
                    <span>{item.username || COPY.bigManage.userFallback(item.id)}</span>
                    <span className="jy-tag jy-tag--muted">{inactiveReasonLabel(item.reason)}</span>
                    <button
                      type="button"
                      className="jy-link jy-users-linkbtn"
                      onClick={() => toggleOne(item.id, false)}
                    >
                      {COPY.bigManage.inactiveRemove}
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="jy-users-manage-tools">
            <Input
              allowClear
              prefix={<Icon name="search" />}
              placeholder={COPY.bigManage.searchPlaceholder}
              aria-label={COPY.bigManage.searchPlaceholder}
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </div>

          <div className="jy-users-manage-bar">
            <Seg<FilterTab>
              size="sm"
              label={COPY.bigManage.title}
              value={filterTab}
              onChange={(nextTab) => {
                setFilterTab(nextTab);
                if (nextTab === "all" && searchInput !== searchQuery) {
                  setSearchQuery(searchInput);
                  fetchCandidates(searchInput, 1, false);
                }
              }}
              options={[
                { value: "all", label: COPY.bigManage.filterAll },
                { value: "selected", label: COPY.bigManage.filterSelected, count: activeSelectedCount },
              ]}
            />
          </div>

          {activeSelectedCount === 0 && (
            <p className="jy-users-manage-desc">{COPY.bigManage.emptySelected}</p>
          )}

          {filterTab === "all" && loadingList ? (
            <div style={{ padding: 32, textAlign: "center" }}><Spin /></div>
          ) : filterTab === "all" && searchError ? (
            <div className="jy-state jy-state--center" style={{ padding: 24 }}>
              <p className="jy-caption">{COPY.bigManage.searchFailed}</p>
              <div className="actions">
                <Button size="small" onClick={() => fetchCandidates(searchInput, 1, false)}>{COPY.bigManage.retry}</Button>
              </div>
            </div>
          ) : visibleRows.length === 0 ? (
            <p className="jy-users-empty jy-muted">
              {searchInput.trim() ? COPY.bigManage.emptySearch : filterTab === "selected" ? COPY.bigManage.emptySelected : COPY.bigManage.emptyDirectory}
            </p>
          ) : (
            <ul className="jy-users-manage-list">
              {visibleRows.map((item) => {
                const checked = selectedIds.has(item.id);
                return (
                  <li key={item.id}>
                    <label className="jy-users-manage-row">
                      <span className="main">
                        <Checkbox
                          checked={checked}
                          disabled={!!item.disabled && !checked}
                          onChange={(event) => toggleOne(item.id, event.target.checked)}
                        />
                        <span className="info">
                          <span className="uname">
                            <span title={item.username}>{item.username}</span>
                            {item.disabled && <span className="jy-tag jy-tag--muted">{COPY.disabled}</span>}
                            {item.group && <span className="jy-caption">{item.group}</span>}
                          </span>
                        </span>
                      </span>
                      <span className="meta">
                        {weekReady && item.week != null ? `${COPY.bigManage.weekLabel} ${money(item.week, rate)}` : `${COPY.bigManage.balanceLabel} ${money(item.balanceUsd, rate)}`}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}

          {filterTab === "all" && pageNo < pages && !searchError && (
            <div className="jy-users-manage-more">
              <Button size="small" loading={loadingMore} disabled={loadingList || loadingMore} onClick={() => fetchCandidates(searchQuery, pageNo + 1, true)}>
                {COPY.bigManage.loadMore}
              </Button>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
