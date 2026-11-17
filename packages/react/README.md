# React 接入

`RuntimeProvider` 接收宿主创建的 Runtime；`useRuntime()` 读取它；`useNode(definition)` 注册业务节点并返回是否已完成当前实例注册。节点状态和动作回调只在 React 提交后的 layout effect 中发布。请使用不可变 React 状态。

需审核的动作由可信宿主在 `createRuntime` 设置 `approvalMode: 'ask-user'`（默认询问用户）或 `'full-access'`（自动放行已授权动作）。Provider/Hook 无需新增参数，权限与版本检查仍由 Core 执行。切换模式时重建 Runtime 并重新绑定会话。Electron/Tauri 使用可信原生进程的模式设置，保留现有确认往返。

```tsx
function Devices({ devices, deleteDevice }) {
  useNode({
    id: 'devices', role: 'collection', description: '公开设备',
    state: { devices },
    actions: [{
      id: 'delete', description: '删除指定设备', sideEffect: true,
      requiresApproval: true,
      inputSchema: { type: 'string' }, resultSchema: { type: 'null' },
      handler: async id => { await deleteDevice(id); return null; },
    }],
  });
  return <DeviceList devices={devices} />;
}

<RuntimeProvider runtime={runtime}><Devices {...props} /></RuntimeProvider>
```

处理函数返回表示业务执行结果；后续 React 提交才更新公开状态和 revision。每次渲染都可传入最新回调，不需要只为 Runtime 包装 `useCallback`。相同 JSON 状态与动作声明不增加 revision；动作 Schema、可用性或描述变化会更新 Core 声明，使等待中的旧动作按 Core 契约冲突。JSON 内容比较使用 Core 的严格验证，不会把 NaN、getter 或 undefined 静默转换为可公开数据。

React 的子组件 effect 先于父组件执行。依赖父节点的组件须在父 `useNode` 返回 true 后挂载，或使用宿主预先注册的父节点：

```tsx
function DevicePage() {
  const ready = useNode({ id: 'page', role: 'page', description: '设备页面', state: {} });
  return ready ? <DeviceRegion /> : null;
}
function DeviceRegion() {
  useNode({ id: 'region', parentId: 'page', role: 'region', description: '设备区域', state: {} });
  return <section>设备</section>;
}
```

切换 `id`、`parentId`、`role` 或 Runtime 会注销旧实例并注册新实例；父节点卸载按 Core 规则注销子树。不要由宿主另行注销仍被 Hook 管理的节点；应卸载对应组件。Strict Mode 的开发重挂会创建新实例，旧实例请求失效。Provider 自身不创建或销毁宿主会话，认证、授权与可信确认仍由宿主负责。

当前适配器面向客户端 React 19.2，未验证服务端渲染。没有 DOM 扫描、渲染器或组件库。

试用版本为 0.1.0，使用 ESM；React peer 依赖固定为 19.2.0。认证连接与异常恢复见 [Web / MCP 示例](../../examples/web/README.md)。包目前为私有试用产物，公开再分发许可尚未选定（`UNLICENSED`）。
