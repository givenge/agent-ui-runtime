# Tauri 宿主示例

这个示例运行同一个 React `DeviceManager`、Core 协议和设备任务。Rust 持有设备数据、业务版本、桥应用凭据、窗口/实例绑定和一次原生批准；Renderer 只获得公开快照及固定 IPC 接口。

需要 Rust 与 Tauri 对应平台的原生工具链。先在仓库目录安装并构建包：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm tauri:web:build
```

另开终端运行 `pnpm bridge`。只把该进程打印的 `app.json` 路径交给 Rust；它位于 `0700` 系统临时目录，文件权限是 `0600`。令牌不会进入 Vite 目录、Renderer、URL 或日志。Agent 使用本次运行的 `operator.json` 或 `reader.json` 启动 `pnpm mcp /实际路径/operator.json`，见 [Web/MCP 接入](../web/README.md)。

开发模式分别运行页面和原生程序：

```sh
pnpm tauri:web
```

```sh
AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json pnpm tauri
```

Tauri CLI 必须在 `examples/tauri` 工作目录中运行；根 `pnpm tauri` 脚本已处理这个路径。开发页面只允许 `http://127.0.0.1:5176`，不能改用其他 Origin。

macOS 若使用已安装的 Command Line Tools，可为命令指定工具链：

```sh
DEVELOPER_DIR=/Library/Developer/CommandLineTools \
  AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json pnpm tauri
```

构建嵌入前端的实际 macOS 二进制，无需保持 Vite 运行：

```sh
pnpm tauri:web:build
DEVELOPER_DIR=/Library/Developer/CommandLineTools \
  cargo build --manifest-path examples/tauri/src-tauri/Cargo.toml --features custom-protocol
AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json \
  examples/tauri/src-tauri/target/debug/agent-ui-runtime-tauri
```

`pnpm tauri:build` 运行 Tauri CLI 的发行构建，不创建安装包。Rust依赖与 Cargo.lock 固定，当前使用 Tauri 2.12.5、Dialog 2.8.4、构建工具 2.7.4；JS API/CLI 使用同一 v2 系列。

## 信任边界

capability 只授予 `main` 窗口事件订阅和 `snapshot/connect/respond/confirm/remove/remove_human` 六个命令。每次调用仍从 Tauri 注入的窗口上下文核对固定标签和本地 URL；不接受 Renderer 自报窗口 ID，不暴露 Shell、文件系统、通用 invoke 或前端 Dialog 权限。

Rust 仅在收到已认证桥的 `devices/delete` 原始请求时记录删除意图，绑定完整会话、当前窗口文档 generation、Runtime 实例、节点实例、参数、原始 revision、幂等键和 Rust 业务版本。Core 返回待确认操作后，原生 `respond` 先核对请求关联并绑定操作标签；标签本身不能产生授权。默认 `ask-user` 显示 Rust 真实设备及原始请求目标的原生对话框；`full-access` 在同一授权校验后自动批准，不显示 Agent 审核对话框。参数替换、未知会话、只读会话、伪造 `confirmed`、过期、窗口重载和业务版本冲突都不能删除。

审核模式由 Rust 启动环境配置，省略时为 `ask-user`，其他值使启动失败：

```sh
DEVELOPER_DIR=/Library/Developer/CommandLineTools \
  AGENT_UI_APPROVAL_MODE=full-access \
  AGENT_UI_BRIDGE_FILE=/实际临时目录/app.json pnpm tauri
```

设置 `AGENT_UI_APPROVAL_MODE=ask-user` 恢复询问用户。这只决定已获动作授权的 Agent 是否需要审核提示；人工页面删除继续经过原生确认。模式不通过 Renderer、命令参数或 Agent 正文设置，并在重载时保留，修改后需重新启动宿主。此桌面示例保留 Core 确认往返以绑定原生操作，模式最终由可信 Rust 决定；Renderer 的 Core 模式不授予原生权限。

原生审批从收到认证请求起最多有效五分钟，并取会话有效期与 Renderer 请求的更早截止时间；Renderer 无法延长原生上限。批准只消费一次；重复删除返回既有结果。确认后执行前再次检查认证会话、窗口、截止时间和原子业务版本。Core 报告已绑定操作失败/不确定时，未消费的原生批准立即撤销。手动删除走同一 Rust 删除入口，并单独经过原生确认。

页面开始重载、窗口关闭或桥断开都会清除会话和未消费批准，旧 IPC 请求不能用于新页面。重新载入后创建新 Runtime 并读取 Rust 快照；Rust 数据与已完成业务幂等记录保留在当前原生进程中。

桥只连接 `ws://127.0.0.1:<port>/`，握手和认证有期限，WebSocket 帧/消息限制为 128 KiB，原生待请求、记录和发送队列都有上限。CSP 中的 `unsafe-eval` 是 Core 当前 Ajv Schema 编译的必要条件，不授予原生命令或网络权限。

## 测试

```sh
DEVELOPER_DIR=/Library/Developer/CommandLineTools \
  cargo test --manifest-path examples/tauri/src-tauri/Cargo.toml
pnpm typecheck
pnpm tauri:web:build
```

Rust 守卫测试覆盖认证请求与响应关联、未经原生批准不执行、伪造参数/身份/操作标签拒绝、批准一次消费、重复请求仅一次删除、过期/会话撤销/文档重载/业务版本变化、终态失败撤销批准、固定 URL 限制，以及 Renderer 无法延长五分钟上限。

`pnpm test:tauri-approval` 运行实际 WKWebView/Rust 完全访问模式，需先构建前端与原生发行二进制。它检查免询问单次删除、增量读取、重放、Reader 拒绝、业务版本及临时进程/凭据清理。

数据为七台虚构设备，仅在当前 Rust 进程内保存；重启会重置，不提供生产持久幂等或审计。当前仅面向 macOS；其他操作系统须另行完成原生测试。
