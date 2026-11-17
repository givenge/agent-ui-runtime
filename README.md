# Agent UI Runtime

让 Agent 通过结构化接口发现应用能力、读取公开状态、执行受控操作，并确认操作结果。应用继续使用自己的 UI、组件库、业务逻辑和状态管理；Runtime 提供显式注册的语义节点与操作入口。

核心为独立 TypeScript 库。React 提供生命周期接入，MCP 提供可选协议适配；Vue、Electron 和 Tauri 示例复用同一 Core。所有读写受会话权限约束，敏感业务操作须由后端或可信宿主再次授权。

## 开始使用

需要 Node.js 22+ 与 pnpm 12.16.1，在仓库目录运行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
pnpm demo
```

[直接调用示例](./examples/direct.ts) 展示发现、查询、详情、确认、单对象删除与增量读取。它只操作虚构设备，确认回调自动批准示例删除。

| 包 | 用途 |
| --- | --- |
| [@agent-ui-runtime/core](./packages/core/README.md) | `createRuntime`、语义节点、会话策略、五个结构化方法与协议 Schema |
| [@agent-ui-runtime/react](./packages/react/README.md) | `RuntimeProvider`、`useRuntime`、`useNode` |
| [@agent-ui-runtime/mcp](./packages/mcp/README.md) | 将已认证 Runtime 客户端连接到 MCP |

可信宿主创建 Runtime，注册公开 JSON 状态与动作，并在认证后通过 `runtime.connect` 创建会话。客户端暴露 `describe`、`query`、`execute`、`getOperation`、`changes`；默认无权限，Agent 请求不能自授身份或确认。

## 审核模式

配置审核的操作支持两种模式，由可信宿主在 Runtime 初始化时设置：

- `approvalMode: 'ask-user'`：默认模式，通过宿主 `confirm` 回调询问用户。
- `approvalMode: 'full-access'`：直接执行已授权动作，保留参数、权限、版本与幂等校验。

模式不能通过 Agent 请求修改；变更 Core 模式需重建 Runtime。Electron/Tauri 示例由可信原生进程读取 `AGENT_UI_APPROVAL_MODE=ask-user` 或 `full-access`，启动后固定。人工页面删除仍经过原生确认。

## 示例

| 示例 | 启动命令 | 说明 |
| --- | --- | --- |
| [Web / MCP](./examples/web/README.md) | `pnpm web` 与 `pnpm bridge` | React 页面、认证桥与 MCP 客户端 |
| [Vue](./examples/vue/README.md) | `pnpm vue` | Vue 生命周期接入同一设备业务 |
| [Electron](./examples/electron/README.md) | `pnpm electron` | Main 进程独立授权与原生确认，需先构建 |
| [Tauri](./examples/tauri/README.md) | `pnpm tauri` | Rust 宿主独立授权与原生确认，需原生工具链 |

Web 浏览器测试运行 `pnpm exec playwright install chromium` 后执行 `pnpm test:web`。

## 使用范围

示例设备与幂等记录保存在当前进程或页面内存中，重启会重置。Core 的操作、历史和幂等保留窗口有界；生产业务须在可信服务中原子检查业务版本，并持久记录幂等与审计。业务执行成功与 UI 已观察到结果分别表达；回复丢失时应先核对操作或业务状态。

桌面示例当前仅在 macOS 使用；其他平台仍需原生测试。Core 当前使用 Ajv 动态编译 Schema，桌面 Renderer 的 CSP 因此需要 `unsafe-eval`。

三包版本为 0.1.0，均为私有试用产物，保留 `private: true` 与 `UNLICENSED`，没有公开再分发许可。
