/** @type {import('next').NextConfig} */
const nextConfig = {
  // Docker 部署用 standalone 产物（node server.js 单进程，含后台刷新循环）
  output: "standalone",
  // 原生/CJS 服务端依赖不打包进 serverless bundle；Cap 的 WASM 文件需保留原始目录结构
  serverExternalPackages: ["mysql2", "@cap.js/wasm"],
  // 运行时数据（站点凭证/会话密钥）绝不进构建产物：
  // 文件追踪会因代码引用 ./data 路径把整个目录拷进 standalone，必须显式排除
  outputFileTracingExcludes: { "*": ["./data/**", "data/**"] },
  // antd 及图表依赖的 ESM 转译
  transpilePackages: [
    "antd",
    "@ant-design/icons",
    "@ant-design/plots",
    "rc-util",
    "rc-pagination",
    "rc-picker",
  ],
};

export default nextConfig;
