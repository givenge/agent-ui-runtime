import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ActionContext, Runtime } from '@agent-ui-runtime/core';
import { useNode } from '@agent-ui-runtime/react';
import { defaultFilters, deviceSchema, filterDevices, filtersSchema, idSchema, type Device, type DeviceStore, type Filters } from './devices.js';

export function DeviceManager({ runtime, store, removeHuman }: {
  runtime: Runtime; store: DeviceStore;
  removeHuman?: (id: string, expectedVersion: number) => Promise<{ deletedId: string } | null>;
}) {
  const [observed, setObserved] = useState(store.read);
  const [filters, setFilters] = useState<Filters>(defaultFilters);
  const [draft, setDraft] = useState<Filters>(defaultFilters);
  const [visible, setVisible] = useState(observed.devices);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<Device | null>(null);
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  const currentFilters = useRef(filters);
  useLayoutEffect(() => { currentFilters.current = filters; });
  useEffect(() => () => { generation.current++; }, []);
  async function search(next: Filters) {
    const request = ++generation.current;
    setFilters(next);
    setDraft(next);
    setLoading(true);
    setNotice('');
    try {
      const result = await store.query(next);
      if (request === generation.current) setVisible(result);
      return result;
    } catch (cause) {
      if (request === generation.current) setNotice('查询失败，请重试。');
      throw cause;
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }
  function observeRemoval(id: string) {
    generation.current++;
    const next = store.read();
    setObserved(next);
    setVisible(filterDevices(next.devices, currentFilters.current));
    setLoading(false);
    setDetail(null);
    setNotice(`已删除 ${id}`);
  }
  async function remove(id: string, key: string, context?: ActionContext) {
    const result = await store.remove(id, observed.version, key, context);
    observeRemoval(id);
    return result;
  }
  async function removeFromUi(id: string) {
    try {
      if (removeHuman) {
        if (await removeHuman(id, observed.version)) observeRemoval(id);
      } else if (window.confirm(`删除测试设备 ${id}？`)) {
        await remove(id, crypto.randomUUID());
      }
    } catch { setNotice('数据有变化，请重新读取后再操作。'); }
  }
  useNode({
    id: 'devices', role: 'collection', description: '设备列表；search 提交筛选并返回结果，detail 按 ID 读取，delete 必须用户确认。',
    state: { filters, devices: visible, total: observed.devices.length, loading, businessVersion: observed.version },
    actions: [
      { id: 'search', description: '设置筛选并查询设备。名称区分大小写，离线时长严格大于阈值；参考时间固定。', inputSchema: filtersSchema, resultSchema: { type: 'array', items: deviceSchema }, sideEffect: false, handler: params => search(params as unknown as Filters) },
      { id: 'detail', description: '查看一个设备的完整公开记录。', inputSchema: idSchema, resultSchema: deviceSchema, sideEffect: false, handler: params => store.detail((params as { id: string }).id) },
      { id: 'delete', description: '仅删除指定 ID 的测试设备；需要可信用户确认。', inputSchema: idSchema, resultSchema: { type: 'object', properties: { deletedId: { type: 'string' } }, required: ['deletedId'], additionalProperties: false }, sideEffect: true, requiresApproval: true, handler: (params, context) => remove((params as { id: string }).id, JSON.stringify([context.session.id, context.idempotencyKey!]), context) },
    ],
  });
  return <section aria-labelledby="devices-title">
    <div className="section-title"><h2 id="devices-title">设备列表</h2><span>{visible.length} / {observed.devices.length} 台设备</span></div>
    <form className="filters" onSubmit={event => { event.preventDefault(); void search(draft).catch(() => {}); }}>
      <label>名称包含<input value={draft.nameContains} onChange={event => setDraft({ ...draft, nameContains: event.target.value })} placeholder="例如 WJ" /></label>
      <label>状态<select value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Filters['status'] })}><option value="all">全部</option><option value="offline">离线</option><option value="online">在线</option></select></label>
      <label>离线超过（小时）<input type="number" min="0" value={draft.offlineHoursGreaterThan} onChange={event => setDraft({ ...draft, offlineHoursGreaterThan: Number(event.target.value) })} /></label>
      <button type="submit">查询设备</button>
    </form>
    <p role="status">{loading ? '正在查询…' : notice || `当前筛选：${filters.nameContains || '所有名称'}，${filters.status}，超过 ${filters.offlineHoursGreaterThan} 小时`}</p>
    <div className="table-scroll"><table><thead><tr><th>名称 / ID</th><th>状态</th><th>最后在线时间</th><th>操作</th></tr></thead><tbody>
      {visible.map(device => <tr key={device.id}><td><strong>{device.name}</strong><small>{device.id}</small></td><td>{device.status === 'offline' ? '离线' : '在线'}</td><td><time dateTime={device.lastSeenAt}>{device.lastSeenAt}</time></td><td><div className="actions"><button onClick={() => setDetail(store.detail(device.id))} aria-label={`查看 ${device.id} 详情`}>详情</button><button className="danger" onClick={() => { void removeFromUi(device.id); }} aria-label={`删除 ${device.id}`}>删除</button></div></td></tr>)}
    </tbody></table></div>
    {!visible.length && <p>没有匹配的设备。</p>}
    {detail && <aside aria-label="设备详情"><h3>{detail.name}</h3><dl><dt>ID</dt><dd>{detail.id}</dd><dt>状态</dt><dd>{detail.status}</dd><dt>最后在线时间</dt><dd>{detail.lastSeenAt}</dd></dl><button onClick={() => setDetail(null)}>关闭详情</button></aside>}
    <footer>Runtime 实例：<code>{runtime.instanceId}</code></footer>
  </section>;
}
