# Node 工具集桌面端

## 目标和范围

- 在仓库根目录创建 `app-client` Electron 项目，支持 macOS 和 Windows。
- 在 `client` 执行一次 React 构建，服务端静态目录和桌面端同时获得相同的 HTML、JS、CSS 和静态资源。
- 桌面端直接加载构建产物，使用本机 Node 服务，并在 App 用户数据目录保存配置。App 内的 MCP 使用本机地址。

## 开始时的状态

- `app` 分支已有第一阶段 HTTP 执行规则和测试的工作区改动。本次在这些改动上继续。
- 核对了工作流入口、通用规则、功能流程和项目规则。仓库内无适用的 AGENTS 文件。

## 验证步骤

- [x] 检查 Web 和 App 两份前端构建产物一致。
- [x] 检查本机服务和 Electron 窗口能加载前端、调用 API。
- [x] 完成 macOS Apple Silicon 打包入口与完整项目测试。

## 关键决策

- Vite 在 Web 构建生成后同步该目录，App 直接加载相同产物并使用本机同源 API。
- Electron 窗口和 Fastify 分进程运行，桌面服务仅监听回环地址。窗口请求有启动时生成的凭据，外部 MCP 继续用单独的 MCP 密钥。
- macOS 本地包使用临时签名。Windows 构建已配置 NSIS，尚未在 Windows 上实机验证。

## 验证记录

| 项目 | 实际结果 |
| --- | --- |
| `pnpm build` 和构建目录递归比较 | 通过，两份文件逐一一致。Vite 提示部分分包超过 500 kB |
| `pnpm test` | 1303 通过，0 失败，2 项依赖真实 MySQL 实例被跳过 |
| macOS Apple Silicon 打包后的 App | 用隔离数据目录启动，验证 React 页面、Vault API、本机 HTTP 请求和独立 MCP 鉴权 |
