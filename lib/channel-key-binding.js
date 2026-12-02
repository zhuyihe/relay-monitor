const failure = (code, message) => Object.assign(new Error(message), { code });
const keyOf = (ref) => `${ref.stationId}:${Number(ref.tokenId)}`;

export function channelKeyRef(channel) {
  const slot = channel?.slots?.length === 1 ? channel.slots[0] : null;
  return !channel?.keyless && slot?.state === "identified" && slot.matches?.length === 1 ? slot.matches[0] : null;
}

// 有命中但不能唯一归属的渠道会让整把 Key 的成本范围不完整。
export function ambiguousKeyChannels(channels) {
  const matches = new Map();
  for (const channel of channels) {
    if (channel.keyless || channelKeyRef(channel)) continue;
    for (const slot of channel.slots || []) for (const ref of slot.matches || []) {
      const key = keyOf(ref);
      if (!matches.has(key)) matches.set(key, new Set());
      matches.get(key).add(Number(channel.channelId));
    }
  }
  return matches;
}

export function assertChannelKeyScope(identified, ref, channelIds) {
  if (!identified.ok || identified.stale || !identified.channels) {
    throw failure("SOURCE_BINDING_UNCONFIRMED", "渠道当前使用的 Key 还没读到，请稍后再试");
  }
  const selected = new Set(channelIds.map(Number));
  for (const id of selected) {
    const actual = channelKeyRef(identified.channels.find((channel) => Number(channel.channelId) === id));
    if (!actual || keyOf(actual) !== keyOf(ref)) {
      throw failure("SOURCE_BINDING_UNCONFIRMED", "所选 Key 与渠道当前使用的不一致，请重新读取后选择");
    }
  }
  if (ambiguousKeyChannels(identified.channels).has(keyOf(ref))) {
    throw failure("KEY_SHARED_WITH_MULTI_KEY", "这把 Key 也出现于无法唯一归属的渠道，当前不能确认整把 Key 的成本范围");
  }
  const group = identified.channels.filter((channel) => {
    const actual = channelKeyRef(channel);
    return actual && keyOf(actual) === keyOf(ref);
  }).map((channel) => Number(channel.channelId));
  if (group.some((id) => !selected.has(id))) {
    throw failure("COST_COVERAGE_UNKNOWN", "这把 Key 还供其他渠道使用，请将这些渠道一起绑定");
  }
}

// 只改变当前关系：沿渠道和实际 Key 找出受影响的整组，支持拆组、合组和换上游。
// 未识别的渠道不猜；没有任何在算渠道的新 Key 不会被自动开启。
export function planChannelKeyBindings(rules, identified, channelIds, optouts = new Set()) {
  const refs = new Map((identified.channels || []).map((channel) => [Number(channel.channelId), channelKeyRef(channel)]));
  const selected = new Set(channelIds.map(Number));
  const affected = new Set();
  let previous;
  do {
    previous = selected.size;
    for (const rule of rules) if (rule.channels.some((channel) => selected.has(Number(channel.channelId)))) {
      affected.add(rule);
      for (const channel of rule.channels) selected.add(Number(channel.channelId));
    }
    const keys = new Set([...selected].map((id) => refs.get(id)).filter(Boolean).map(keyOf));
    // 两个渠道互换 Key 时，目标 Key 的原组也须在同一次交接中释放。
    for (const rule of rules) if (keys.has(keyOf({ stationId: rule.upstreamStationId, tokenId: rule.tokenId }))) {
      affected.add(rule);
      for (const channel of rule.channels) selected.add(Number(channel.channelId));
    }
    for (const [id, ref] of refs) if (ref && keys.has(keyOf(ref))) selected.add(id);
  } while (previous !== selected.size);
  const groups = new Map();
  for (const id of selected) {
    const ref = refs.get(id);
    if (!ref) throw failure("SOURCE_BINDING_UNCONFIRMED", "有渠道当前使用的 Key 尚未确认，请重新读取后再试");
    const key = keyOf(ref);
    if (!groups.has(key)) groups.set(key, { ref, channelIds: [] });
    groups.get(key).channelIds.push(id);
  }
  const proposed = [...groups.values()].map((group) => ({ ...group, channelIds: group.channelIds.sort((a, b) => a - b) }));
  for (const group of proposed) {
    assertChannelKeyScope(identified, group.ref, group.channelIds);
    if (group.channelIds.some((id) => optouts.has(id))) {
      throw failure("COST_COVERAGE_UNKNOWN", "共用这把 Key 的渠道已被手动停止，需要明确重新开启整组");
    }
  }
  const unchanged = affected.size === proposed.length && proposed.every((group) => [...affected].some((rule) =>
    keyOf({ stationId: rule.upstreamStationId, tokenId: rule.tokenId }) === keyOf(group.ref)
    && JSON.stringify(rule.channels.map((channel) => Number(channel.channelId)).sort((a, b) => a - b)) === JSON.stringify(group.channelIds)));
  return { affected: [...affected], groups: proposed, changed: !unchanged };
}
