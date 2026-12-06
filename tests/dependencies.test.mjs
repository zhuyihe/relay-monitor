import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import nextConfig from "../next.config.mjs";

test("移除未使用的 Ant Design Pro 依赖和转译配置，保留用量图表依赖", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const proPackages = ["pro-components", "pro-layout", "pro-table", "pro-form", "pro-card"].map((name) => `@ant-design/${name}`);
  for (const name of proPackages) {
    assert.equal(Object.hasOwn(manifest.dependencies, name), false);
    assert.equal(Object.keys(lock.packages).some((path) => path.endsWith(`node_modules/${name}`)), false);
    assert.equal(nextConfig.transpilePackages.includes(name), false);
  }
  assert.ok(manifest.dependencies["@ant-design/plots"]);
  assert.ok(nextConfig.transpilePackages.includes("@ant-design/plots"));
});
