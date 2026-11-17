# Electron 本地宿主

同一 React `DeviceManager` 和 Core 运行在 Renderer。Main 持有虚构设备数据与桥的 `app.json`，通过已认证 WebSocket 接收原始请求；Renderer 无法读取凭据或访问完整 IPC/Node.js。

从仓库目录运行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm electron:build
pnpm bridge
```

桥终端只打印临时凭据文件路径。另一个交互终端用该次 `app.json` 的绝对路径启动：

```sh
AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json pnpm electron
```

Main 使用 `http://127.0.0.1:5173` Origin 连接现有 loopback 桥，但凭据和 WebSocket 均不进入 Renderer。页面显示宿主已连接后，MCP 客户端使用该次 `operator.json`；`reader.json` 可查询与查看详情，不能删除。MCP 配置见 [Web 指南](../web/README.md)。

Agent 删除需要与 Main 保存的原始已认证意图一致。Core 先返回 `pending_approval`，再由 Main 完成审核。默认 `ask-user` 显示原生对话框并聚焦拒绝；`full-access` 在同一原生授权校验后自动批准，不显示 Agent 审核对话框。Main 从自己的设备数据生成目标文案，不接受 Renderer 的确认布尔值。批准后复核 Session、document binding、native businessVersion、期限和参数，再原子删除；同一批准/幂等键不会重复副作用。页面手动删除仍由 Main 独立弹框。

审核模式由 Main 启动环境配置，省略时为 `ask-user`，其他值使启动失败：

```sh
AGENT_UI_APPROVAL_MODE=full-access \
  AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json pnpm electron
```

设置 `AGENT_UI_APPROVAL_MODE=ask-user` 恢复询问用户。该配置仅控制已获动作授权的 Agent 是否需要提示，Reader 仍不能删除；Renderer 与 Agent 请求没有模式设置字段。此桌面示例保留 Core 的确认往返来绑定原生操作，模式由可信 Main 决定，不能在 Renderer 将 Core 改为 `full-access` 来替代 Main 授权。模式在启动时固定，修改后需重新启动宿主。

桌面示例的 Core 和 Main 批准期限上限均为五分钟，SDK 默认值不变。Main 从收到原始 Agent 删除请求起计时，采用 Renderer 期限中更早的时间，Renderer 不能延长原生上限；手动删除也限五分钟。审批窗口不延长会话有效期，窗口绑定、权限和业务版本仍在批准后及删除前复核。

如果该会话的 `getOperation` 或执行重放报告已绑定删除操作为 `failed` 或 `unknown`，Main 撤销其未消费批准，旧 context 不能通过直接 IPC 再删除。已完成的原生删除结果仍保留用于同键结果核对，不会重新执行副作用。

窗口开启 `contextIsolation` 与 sandbox，关闭 Node integration。Preload 只暴露 snapshot、connect、response、confirm、remove 和 human-remove，Main 每次独立校验固定 `webContents`、主 Frame 与已构建的可信 file URL。导航、新窗口、跨 Frame 调用不能扩大权限。重载、关闭或桥断线撤销旧会话与未消费批准，重新绑定新 Runtime。设备数据在 Main 中保留到原生进程退出。

Core 使用 Ajv 在运行时将协议和应用 JSON Schema 编译为动态函数，因此 Renderer 的 `script-src` 包含必需的 `'unsafe-eval'`。脚本文件仍只允许 `'self'`，没有开放内联脚本、远程脚本或 Renderer 网络连接；原生授权仍由 Main 独立复核。要求禁用动态函数的宿主目前不能直接使用这条接入路径，需要先将 Schema 校验改为预编译方式。

```sh
pnpm exec vitest run examples/electron/authority.test.ts
pnpm typecheck
pnpm electron:build
pnpm test:electron-approval
```

单测覆盖伪造身份/确认、Reader、响应相关性、同键参数替换、并发一次确认、批准/拒绝、原生版本冲突、撤销后重连、重载、过期和人工删除。

`test:electron-approval` 启动临时认证桥和实际 Electron 完全访问模式，检查 Renderer/Main 原始请求绑定、免弹框单次删除、原请求重放、Reader 拒绝和 Agent 自报模式拒绝。

这个示例仅有当前进程的虚构数据与内存幂等，退出后重置；不可恢复业务仍须可信服务持久审计、幂等和原子授权。未验证的其他操作系统不能标为已支持。
