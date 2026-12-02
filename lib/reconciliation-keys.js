// 名称只是可变的目录信息。改名观察必须已经用面板、账号、token_id 的 canonicalKey 核验过。
// 按 canonicalKey 留下标记：即使改回原名、或绑定后来换过 Key，也不会误回到按名称统计。
export function observedKeyName(rule, token, canonicalKey, observedAt = Date.now()) {
  if (!canonicalKey || canonicalKey !== rule.canonicalKey || Number(token?.id) !== Number(rule.tokenId)
    || typeof token?.name !== "string" || token.name === rule.tokenName) return null;
  const history = rule.keyNameHistory || {};
  const previous = history[canonicalKey];
  return { ...history, [canonicalKey]: { names: [...new Set([...(previous?.names || []), rule.tokenName, token.name])].slice(-32),
    currentName: token.name, observedAt } };
}

export function needsKeyIdBilling(rule, token, canonicalKey) {
  return token?.historicalMissing === true || token?.historicalById === true || !!(canonicalKey && rule?.keyNameHistory?.[canonicalKey])
    || token?.recordedName != null && token.recordedName !== token.name
    || Number(token?.id) === Number(rule?.tokenId) && token?.name !== rule?.tokenName;
}
