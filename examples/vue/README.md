# Vue 示例

这个小例子使用 Vue 3.5.45 的公开 `onMounted`、`onUnmounted` 和 `watch(..., { flush: 'post' })`。节点在挂载后注册，已提交状态在 DOM 更新后发布，卸载撤销实例；动作处理函数读取最新 ref。没有单独 Vue Adapter 包。

复用 `@agent-ui-runtime/core` 与 Web 示例的 fixture store、筛选算法和 Schema，仍使用 `describe`、`query`、`execute`、`getOperation`、`changes` 五个方法。页面与 SDK 都调用相同动作和业务入口；删除经过 Runtime 的可信宿主 `confirm` 回调，页面示例用原生 `window.confirm`。请求不能传入身份、权限或确认。

在仓库目录运行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm vue
```

打开 `http://127.0.0.1:5174`。设置名称 WJ、状态离线、离线超过 24 小时后查询，使用详情和删除按钮验证；拒绝确认不会删除。离线时间固定参考 2026-11-16 08:00（北京时间），数据与幂等只保存在本页内存中，刷新重置。本地宿主创建的会话一小时后过期。

```sh
pnpm exec vitest run examples/vue/vue.test.ts
pnpm typecheck
pnpm vue:build
```

测试用官方 `createApp/mount` 与 jsdom，通过同一 Runtime 客户端覆盖查询结果、提交后状态与增量、最新筛选与回调、卸载重挂、确认拒绝/批准和幂等重放。

这个 Vue 示例未提供 Agent 网络连接或桌面接入。前端确认和内存幂等不能替代生产后端或可信宿主的授权、原子版本检查及持久记录。
