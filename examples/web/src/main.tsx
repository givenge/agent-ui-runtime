import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createRuntime, type ConfirmationRequest, type Session } from '@agent-ui-runtime/core';
import { RuntimeProvider } from '@agent-ui-runtime/react';
import { connectRuntime } from '../bridge/browser.js';
import { createDeviceStore } from './devices.js';
import { DeviceManager } from './DeviceManager.js';
import './style.css';

type Approval = { request: ConfirmationRequest; resolve: (approved: boolean) => void };
type Binding = Awaited<ReturnType<typeof connectRuntime>>;

function App() {
  const [store] = useState(createDeviceStore);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [connection, setConnection] = useState('未连接');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [url, setUrl] = useState('ws://127.0.0.1:8787');
  const [token, setToken] = useState('');
  const binding = useRef<Binding | null>(null);
  const [runtime] = useState(() => createRuntime({
    instanceId: crypto.randomUUID(), app: { id: 'device-manager-web', name: '设备管理', description: '本地虚构设备；离线时长参考 2026-11-16 00:00 UTC。' },
    policy: session => binding.current?.isSessionActive(session) && ['operator', 'reader'].includes(session.subject)
      ? { devices: { fields: ['filters', 'devices', 'total', 'loading', 'businessVersion'], actions: session.subject === 'operator' ? ['search', 'detail', 'delete'] : session.subject === 'reader' ? ['search', 'detail'] : [] } }
      : {},
    confirm: request => new Promise(resolve => setApprovals(queue => [...queue, { request, resolve }])),
  }));
  useEffect(() => () => { void binding.current?.close(); }, []);
  useEffect(() => {
    const expired = approvals.filter(item => item.request.expiresAt <= Date.now() || !binding.current?.isSessionActive(item.request.session));
    if (expired.length) {
      expired.forEach(item => item.resolve(false));
      setApprovals(queue => queue.filter(item => !expired.includes(item)));
      return;
    }
    if (!approvals.length) return;
    const expiry = Math.min(...approvals.map(item => Math.min(item.request.expiresAt, item.request.session.expiresAt)));
    const timer = setTimeout(() => setApprovals(queue => [...queue]), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [approvals, sessions]);
  const approval = approvals[0];
  function decide(approved: boolean) {
    approval?.resolve(approved);
    setApprovals(queue => queue.filter(item => item !== approval));
  }
  async function connect() {
    setConnection('正在连接');
    try {
      await binding.current?.close();
      binding.current = await connectRuntime(runtime, {
        url, token,
        onSessions: setSessions,
        onDisconnect: () => { binding.current = null; setConnection('已断开，请重新连接'); setSessions([]); },
      });
      setToken('');
      setConnection('应用已连接');
    } catch { setConnection('连接失败，请检查地址和应用凭据'); }
  }
  return <RuntimeProvider runtime={runtime}>
    <main>
      <header><p className="eyebrow">Agent UI Runtime / Web 示例</p><h1>设备管理</h1><p>本地测试数据 · 离线时间参考 2026 年 11 月 16 日 08:00（北京时间）</p></header>
      <details className="connection">
        <summary>Agent 连接 <span role="status">{connection} · {sessions.length} 个会话</span></summary>
        <form onSubmit={event => { event.preventDefault(); void connect(); }}>
          <label>桥接地址<input value={url} onChange={event => setUrl(event.target.value)} required /></label>
          <label>应用凭据<input type="password" autoComplete="off" value={token} onChange={event => setToken(event.target.value)} required /></label>
          <button type="submit" disabled={connection === '正在连接'}>连接应用</button>
        </form>
        <p>凭据仅在本页内存使用。每次页面重载后需要重新连接。</p>
      </details>
      <DeviceManager runtime={runtime} store={store} />
      {approval && <ApprovalDialog key={approval.request.operationId} approval={approval} decide={decide} />}
    </main>
  </RuntimeProvider>;
}


function ApprovalDialog({ approval, decide }: { approval: Approval; decide: (approved: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby="approval-title" className="approval" onCancel={event => { event.preventDefault(); decide(false); }}>
    <h2 id="approval-title">确认 Agent 删除请求</h2>
    <p>会话 {approval.request.session.subject} 请求删除设备：</p>
    <strong>{String((approval.request.params as { id: string }).id)}</strong>
    <p>此操作只影响当前页面的测试数据。</p>
    <div className="actions"><button autoFocus onClick={() => decide(false)}>拒绝删除</button><button className="danger" onClick={() => decide(true)}>批准删除</button></div>
  </dialog>;
}


createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
