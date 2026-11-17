# Web / MCP 本地接入

该示例使用 React 19、官方 MCP TypeScript SDK 和带认证的 loopback WebSocket 桥。页面与 Agent 复用设备业务入口，可信确认在页面原生对话框中完成。这里只操作虚构设备。

## 启动与连接

需要 Node.js 22+、pnpm 12.16.1。首次使用在仓库目录执行：

```sh
pnpm install --frozen-lockfile
pnpm build
```

分别在两个终端启动页面与桥：

```sh
pnpm web
```

```sh
pnpm bridge
```

打开 `http://127.0.0.1:5173`。桥仅监听 `127.0.0.1:8787`，允许的浏览器 Origin 是 `http://127.0.0.1:5173`，不要改用 `localhost`。

桥的终端输出桥接地址，以及本次运行的 `app.json`、`operator.json`、`reader.json` 路径。文件在系统临时目录中，位于 Vite 的页面根目录之外；目录权限为 `0700`，文件权限为 `0600`。凭据随机生成，不写入前端源码、URL 或日志；终端仅打印路径。正常结束桥进程会删除这些文件。

在页面展开“Agent 连接”，填写桥接地址；从 `app.json` 读取 `token`，填入“应用凭据”，点击“连接应用”。连接成功后输入框会清空。页面仅在内存中持有连接与凭据，重载后须重新输入。

页面连接完成后，MCP 客户端使用本次运行的凭据文件启动 stdio 服务：

```sh
pnpm mcp /实际临时目录/operator.json
```

客户端应自己启动该命令并持有 stdin/stdout。下面的配置需要将仓库和凭据路径替换为本机绝对路径，并确保客户端能找到 `pnpm`：

```json
{
  "mcpServers": {
    "agent-ui-runtime": {
      "command": "pnpm",
      "args": [
        "--dir",
        "/absolute/path/agent-ui-runtime",
        "mcp",
        "/absolute/path/operator.json"
      ]
    }
  }
}
```

| 凭据 | 授权范围 |
| --- | --- |
| `app.json` | 只用于页面认证，不能用作 Agent 凭据 |
| `operator.json` | 读取公开状态、查询设备、查看详情、请求删除 |
| `reader.json` | 相同公开状态、查询设备、查看详情；不允许删除 |

两种 Agent 会话都只能读取明确声明的筛选条件、设备列表、总数、加载状态和业务版本。Agent 不能通过参数自授身份、权限或确认。`reader` 的查询会更新页面筛选条件，但不删除业务数据。

## 操作、确认与恢复

MCP 提供 `describe`、`query`、`execute`、`getOperation`、`changes` 五个工具。初始化 instructions 给出协议版本与当前 Runtime 实例 ID；先发现节点和动作，再读取状态。请求中的目标实例须使用发现结果。

删除需要当前 `expectedRevision` 与固定 `idempotencyKey`。`execute` 返回 `pending_approval` 时，在页面检查目标并点击“拒绝删除”或“批准删除”；Agent 没有确认工具。通过 `getOperation` 查询业务结果，再查询状态确认 React 已提交变化。处理函数成功与 UI revision 更新是两个事件。

凭据会话从桥启动起一小时后过期，过期连接会撤销授权。重新启动桥会生成新凭据；重新连接页面并重新启动 MCP 客户端。

Agent 断线后待确认请求被拒绝；重连使用同一有效会话可查询原操作。页面断线须重新连接，页面重载会创建新 Runtime 与初始测试数据；重启 MCP 客户端后重新 `describe`、`query`。旧实例或游标不能继续使用，`RESYNC_REQUIRED` 要求读取新快照。即使同一页面实例重连，也应读取新快照，因为连接的授权游标已改变。

执行回复丢失或超时可能意味着业务已经执行。适配器返回 `TRANSPORT_UNCERTAIN`，不自动重试；保留原操作 ID、幂等键和参数，先查询操作或业务状态。不要用新幂等键盲目再次删除。

## 测试

```sh
pnpm test
pnpm typecheck
pnpm build
pnpm web:build
pnpm exec playwright install chromium
pnpm test:web
```

`test:web` 自行启动 Vite，请先停止占用 `5173` 的页面服务。它使用 Chromium 和独立 Node MCP 进程，覆盖发现、筛选、详情、用户改筛选、拒绝/批准删除、重复请求、断线与重载重新同步。

## 限制

离线时间固定参考 2026-11-16 08:00（北京时间）。数据与幂等记录仅在当前页面内存中，刷新会重置；幂等保留窗口有限，不能覆盖进程重启。前端策略、确认和内存状态只用于演示，生产业务须在后端或可信宿主再次授权，原子检查业务版本并持久记录幂等与审计。当前桥仅用于本地示例；生产网络认证、凭据分发与部署须由应用自行提供。
