// 侧栏导航的唯一来源：分组、路由、标签、图标。
// 顶栏标题和 document.title 也从这里取，改名只改 lib/brand.js 的 NAV_LABELS。
import { NAV_LABELS } from "./brand.js";
import { modelsModuleEnabled } from "./features.js";

/** @typedef {{ key: string, path: string, label: string, icon: string }} NavItem */
/** @typedef {{ key: string, label: string, collapsible?: boolean, hideLabel?: boolean, pinBottom?: boolean, items: NavItem[] }} NavGroup */

/** @type {readonly NavGroup[]} */
export const NAV_GROUPS = Object.freeze([
  {
    key: "overview",
    label: "总览",
    collapsible: false,
    hideLabel: true,
    items: [
      { key: "home", path: "/", label: NAV_LABELS.home, icon: "overview" },
    ],
  },
  {
    key: "own",
    label: "自营业务",
    collapsible: true,
    items: [
      { key: "my", path: "/my", label: NAV_LABELS.my, icon: "my" },
      { key: "pricing", path: "/pricing", label: NAV_LABELS.pricing || "定价管理", icon: "pricing" },
      { key: "users", path: "/users", label: NAV_LABELS.users, icon: "user" },
      { key: "reconciliation", path: "/reconciliation", label: NAV_LABELS.reconciliation, icon: "recon" },
    ],
  },
  {
    key: "resources",
    label: "资源与分析",
    collapsible: true,
    items: [
      { key: "stations", path: "/stations", label: NAV_LABELS.stations, icon: "stations" },
      { key: "channelHealth", path: "/channel-health", label: NAV_LABELS.channelHealth, icon: "health" },
      { key: "usage", path: "/usage", label: NAV_LABELS.usage, icon: "usage" },
      ...(modelsModuleEnabled() ? [{ key: "models", path: "/models", label: NAV_LABELS.models, icon: "models" }] : []),
      { key: "analytics", path: "/analytics", label: NAV_LABELS.analytics, icon: "analytics" },
    ],
  },
  {
    key: "manage",
    label: "管理",
    collapsible: false,
    pinBottom: true,
    items: [
      { key: "notifications", path: "/notifications", label: NAV_LABELS.notifications, icon: "bell" },
      { key: "settings", path: "/settings", label: NAV_LABELS.settings, icon: "gear" },
    ],
  },
]);

/** @type {readonly NavItem[]} */
export const NAV_ITEMS = Object.freeze(NAV_GROUPS.flatMap((g) => g.items));

// 当前路径对应的导航项：精确匹配优先，其次按最长前缀（/stations/xxx → 上游资源）
/** @param {string} pathname @returns {NavItem | null} */
export function navItemFor(pathname) {
  const path = pathname || "/";
  const exact = NAV_ITEMS.find((it) => it.path === path);
  if (exact) return exact;
  return (
    NAV_ITEMS.filter((it) => it.path !== "/" && path.startsWith(`${it.path}/`)).sort(
      (a, b) => b.path.length - a.path.length,
    )[0] || null
  );
}

// 当前路径所属侧栏分组，供统一顶栏面包屑与侧栏自动展开复用。
/** @param {string} pathname @returns {NavGroup | null} */
export function navGroupFor(pathname) {
  const item = navItemFor(pathname);
  if (!item) return null;
  return NAV_GROUPS.find((g) => g.items.some((it) => it.key === item.key)) || null;
}
