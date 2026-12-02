import assert from "node:assert/strict";
import test from "node:test";
import { observedKeyName, needsKeyIdBilling } from "./reconciliation-keys.js";

test("Key 名称只是目录信息：同一身份改名保留名称证据，费用仍按 ID 读取", () => {
  const rule = { tokenId: 9, tokenName: "old", canonicalKey: "same-account-key-9" };
  const token = { id: 9, name: "new" };
  const history = observedKeyName(rule, token, rule.canonicalKey, 1000);
  assert.deepEqual(history[rule.canonicalKey].names, ["old", "new"]);
  assert.equal(needsKeyIdBilling({ ...rule, keyNameHistory: history }, token, rule.canonicalKey), true);
  assert.equal(rule.tokenName, "old", "只读目录对比不改写调用方数据");
});

test("账号或 Key 编号不同，不能把同名目录记录当作改名证据", () => {
  const rule = { tokenId: 9, tokenName: "old", canonicalKey: "original-key" };
  assert.equal(observedKeyName(rule, { id: 9, name: "new" }, "other-account-key"), null);
  assert.equal(observedKeyName(rule, { id: 10, name: "new" }, "original-key"), null);
});

test("改回原名也不能退回按名称统计，旧名被别的 Key 使用不会混账", () => {
  const rule = { tokenId: 9, tokenName: "new", canonicalKey: "key-9", keyNameHistory: { "key-9": { names: ["old", "new"] } } };
  const token = { id: 9, name: "old" };
  assert.equal(needsKeyIdBilling(rule, token, rule.canonicalKey), true);
  assert.deepEqual(observedKeyName(rule, token, rule.canonicalKey, 2000)[rule.canonicalKey].names, ["old", "new"]);
});
