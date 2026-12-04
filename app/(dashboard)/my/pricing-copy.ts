// 分组定价页全部中文文案（集中管理，严格避开 ui-copy-guard 禁用词和多余英文）。

export const PRICING_COPY = Object.freeze({
  tabLabel: "定价管理",
  viewGroup: "按渠道分组",
  viewCustomer: "按客户",
  ownSettingsBtn: "自营站点设置",
  sellRateConfigured: (rate: string) => `1 美元额度 = ${rate}`,
  pendingNoticeTitle: "上一笔改价尚未完全确认",
  pendingNoticeDesc: "请先打开改价记录查看主站实际状态，再决定继续调整或恢复。",
  historyBtn: "改价记录",
  viewUsageLink: "查看分组消费",

  // 左侧分组栏 / 客户栏
  searchPlaceholder: "搜索分组、描述或客户组",
  customerSearchPlaceholder: "搜索用户名、显示名或用户组",
  filterAll: "全部",
  filterOverrides: "有专属价",
  filterBelowCost: "低于成本",
  emptyGroups: "没有符合条件的渠道分组。",
  emptyUserGroups: "没有符合条件的客户用户组。",
  noGroupsOnSite: "主站还没有配置渠道分组价格。",
  noUserGroupsOnSite: "当前还没有可展示的客户用户组。",
  overrideCountText: (n: number) => (n > 0 ? `${n} 个客户组` : "仅公开价"),
  channelOverrideCountText: (n: number) => (n > 0 ? `${n} 个渠道专属价` : "暂无专属价"),
  matchedCustomersTitle: "匹配的客户账号",
  sharedGroupWarn: (n: number) => `多人共享组（共 ${n} 人），改价会影响组内全部成员`,
  customerTableEmpty: "该用户组下还没有渠道专属价，所有渠道均按公开价计费。",
  addChannelOverridePlaceholder: "+ 为该客户新增渠道专属价",
  liftEachCostBtn: "一键拉齐成本",
  colChannelGroup: "渠道分组",
  colPublicPrice: "公开价",
  customerIdleBarHint: (selected: number, total: number) =>
    total > 0
      ? `已选 ${selected}/${total} 个渠道分组 · 点快捷加减、拉齐成本或改价后即可预览更新`
      : "从上方下拉框添加渠道专属价后，预览确认写入主站",

  // 右侧工作台
  publicPriceLabel: "公开价",
  publicRatioHint: (ratio: string) => `倍率 ${ratio}`,
  floorPriceLabel: "保底价（元 / 美元）",
  floorPlaceholder: (suggested: string | null) => (suggested ? `如 ${suggested}` : "如 1.75"),
  followPublicLabel: "差额跟调",
  followPublicTip: "改公开价时，已勾选客户按原差额同步加减",
  batchDeltaPlaceholder: "如 +0.2 或 -0.1",
  batchDeltaApply: "批量加减",
  batchDeltaIncludePublic: "同时调公开价",
  liftCostBtn: (cost: string) => `拉齐成本 ${cost}`,
  customFloorBtn: "自定义保底",
  liftFloorBtn: "应用拉齐",
  liftFloorNone: "已勾选价格均不低于该保底价",
  liftFloorDone: (n: number) => `已将 ${n} 项价格拉齐到保底价`,
  resetDraftBtn: "还原改动",

  // 参考成本区
  costTitle: "参考成本",
  costRange: (min: string, max: string) => (min === max ? `${min}` : `${min} ~ ${max}`),
  costCoverage: (known: number, total: number) => `已算 ${known}/${total} 条渠道`,
  costFixedOnly: (n: number) => `${n} 条固定采购渠道`,
  costEmpty: "暂无参考成本",
  costSourcesToggle: "来源",
  costCaveat: "参考成本由上游分组倍率与采购系数折算，用于提醒防倒挂；实际盈亏请看每日利润。",

  // 专属价表
  tableTitle: "客户专属价",
  tableEmpty: "这个渠道分组下还没有客户专属价，所有客户均按公开价计费。",
  colSelect: "选择",
  colUserGroup: "客户用户组",
  colBefore: "改价前",
  colAfter: "改价后（元 / 美元）",
  colMargin: "相对成本",
  colAction: "操作",
  activeUsersText: (active: number, total: number) =>
    total > 0 ? `${active} 位活跃 · 共 ${total} 位` : "暂未匹配到用户",
  diffPublicBelow: (diff: string) => `低 ${diff}`,
  diffPublicAbove: (diff: string) => `高 ${diff}`,
  diffPublicSame: "同公开价",
  belowCostTag: "低于参考成本",
  flooredTag: "已拉齐",
  willRemoveTag: "恢复公开价",
  newOverrideTag: "新增",
  restorePublicBtn: "恢复公开价",
  cancelRestoreBtn: "取消恢复",
  removeNewBtn: "移除",
  addOverridePlaceholder: "+ 新增客户专属价",

  // 底部提交条
  idleBarHint: (selected: number, total: number) =>
    total > 0
      ? `已选 ${selected}/${total} 个客户组 · 修改公开价或点快捷加减即可联动调价`
      : "修改上方公开价或新增客户专属价后，预览确认写入主站",
  pendingBarSummary: (pub: number, ov: number) => {
    const parts: string[] = [];
    if (pub > 0) parts.push("公开价 1 项");
    if (ov > 0) parts.push(`专属价 ${ov} 项`);
    return `待更新：${parts.join("，")}`;
  },
  pendingBarBelowCost: (n: number) => `其中 ${n} 项仍低于已知参考成本`,
  pendingBarFloored: (n: number) => `${n} 项已按保底拉齐`,
  reviewAndApplyBtn: "预览并更新主站",

  // 确认弹窗
  modalTitle: "确认更新渠道分组价格",
  modalSub: (group: string) => `本次只修改「${group}」的以下价格，主站其他分组保持原样。`,
  modalCustomerTitle: "确认更新客户专属价",
  modalCustomerSub: (userGroup: string) => `本次只修改客户组「${userGroup}」的以下渠道专属价，主站公开价和其他客户保持原样。`,
  modalNoteLabel: "调价备注（选填）",
  modalNotePlaceholder: "例如：上游涨价同步上调",
  modalBelowCostWarn: (n: number) => `注意：调整后仍有 ${n} 项低于该分组已知的最高参考成本，请确认是否继续。`,
  modalConfirmBtn: "确认更新主站",
  modalCancelBtn: "返回修改",
  modalApplying: "正在写入主站并比对结果",
  modalSuccess: "主站价格已更新，比对一致",
  staleTitle: "主站价格刚发生变动",
  staleDesc: "在你编辑期间，主站上的分组价格已被修改。为避免冲掉最新配置，本次已暂停写入，请刷新后重新确认。",
  staleRefreshBtn: "刷新最新价格",
  writeDeniedTitle: "当前访问令牌缺少修改主站设置的权限",
  writeDeniedDesc: "请给自营站点超级管理员的访问令牌补上修改设置的权限后再试；普通监控不要求这项权限。",
  partialTitle: "只改了部分价格",
  partialDesc: "写入中途中断，下表显示已比对到的主站实际结果。你可以稍后重试，或在改价记录里恢复已改动项。",

  // 历史抽屉与回滚
  historyTitle: "改价记录",
  historyFilterCurrent: "当前分组",
  historyFilterAll: "全部记录",
  historyEmpty: "还没有从控制台发起过改价记录。",
  historyLoadMore: "加载更早记录",
  historyRollbackBtn: "恢复到改价前",
  historyKindApply: "调价",
  historyKindRollback: "恢复",
  statusLabel: {
    pending: "写入中",
    applied: "已更新",
    partial: "只改了部分价格",
    unchanged: "未修改",
    unverified: "还不能确认主站价格",
    failed: "未完成",
  } as Record<string, string>,
  rollbackTitle: "确认恢复到改价前",
  rollbackSub: "只撤销这条记录实际改过的价格，其他人随后修改的其他分组会保留不动。",
  rollbackConflictTitle: "部分价格已被后续修改，暂不能直接恢复",
  rollbackConflictDesc: "以下价格当前已不是当时改完的值，为避免误伤后续调价，本次已拦下。请刷新后手动调整。",
  rollbackConfirmBtn: "确认恢复",
  rollbackSuccess: "主站价格已恢复，比对一致",

  // 加载与异常
  readDeniedTitle: "读不到主站分组价格",
  readDeniedDesc: "请确认自营站点账号为超级管理员，且访问令牌带有读取设置的权限。",
  malformedTitle: "主站分组价格格式有异常",
  malformedDesc: "为避免改坏主站配置，已暂停从这里修改，请先到 New API 后台检查分组倍率配置。",
  loadFailed: "读不到渠道分组定价数据",
  retryBtn: "重新读取",
});
