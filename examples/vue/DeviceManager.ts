import { defineComponent, h, onMounted, onUnmounted, shallowRef, watch, type PropType } from 'vue';
import { PROTOCOL_VERSION, type JsonObject, type Runtime, type RuntimeClient, type NodeHandle } from '@agent-ui-runtime/core';
import { createDeviceStore, defaultFilters, deviceSchema, filtersSchema, idSchema, filterDevices, type Device, type Filters } from '../web/src/devices.js';

export const DeviceManager = defineComponent({
  props: {
    runtime: { type: Object as PropType<Runtime>, required: true },
    client: { type: Object as PropType<RuntimeClient>, required: true },
    store: { type: Object as PropType<ReturnType<typeof createDeviceStore>>, required: true },
  },
  setup(props) {
    const observed = shallowRef(props.store.read());
    const filters = shallowRef<Filters>({ ...defaultFilters });
    const draft = shallowRef<Filters>({ ...defaultFilters });
    const visible = shallowRef(observed.value.devices);
    const loading = shallowRef(false);
    const detail = shallowRef<Device | null>(null);
    const notice = shallowRef('');
    let node: NodeHandle | undefined;
    let generation = 0;
    let disposed = false;

    function snapshot(): JsonObject {
      return { filters: filters.value, devices: visible.value, total: observed.value.devices.length, loading: loading.value, businessVersion: observed.value.version };
    }
    async function search(next: Filters) {
      const current = ++generation;
      filters.value = { ...next };
      draft.value = { ...next };
      loading.value = true;
      try {
        const result = await props.store.query(next);
        if (!disposed && current === generation) visible.value = result;
        return result;
      } finally {
        if (!disposed && current === generation) loading.value = false;
      }
    }
    function readDetail(id: string) {
      const result = props.store.detail(id);
      detail.value = result;
      return result;
    }
    function remove(id: string, key: string) {
      const result = props.store.remove(id, observed.value.version, key);
      generation++;
      observed.value = props.store.read();
      visible.value = filterDevices(observed.value.devices, filters.value);
      loading.value = false;
      detail.value = null;
      return result;
    }
    onMounted(() => {
      node = props.runtime.registerNode({
        id: 'devices', role: 'collection', description: 'Vue 设备列表；查询与详情复用业务入口，删除需要宿主确认。', state: snapshot(),
        actions: [
          { id: 'search', description: '设置筛选并查询设备；名称区分大小写，离线时长严格大于阈值。', inputSchema: filtersSchema, resultSchema: { type: 'array', items: deviceSchema }, sideEffect: false, handler: params => search(params as unknown as Filters) },
          { id: 'detail', description: '按 ID 查看设备公开详情。', inputSchema: idSchema, resultSchema: deviceSchema, sideEffect: false, handler: params => readDetail((params as { id: string }).id) },
          { id: 'delete', description: '确认后仅删除指定测试设备。', inputSchema: idSchema, resultSchema: { type: 'object', properties: { deletedId: { type: 'string' } }, required: ['deletedId'], additionalProperties: false }, sideEffect: true, requiresApproval: true, handler: (params, context) => remove((params as { id: string }).id, JSON.stringify([context.session.id, context.idempotencyKey!])) },
        ],
      });
    });
    // Publish after Vue has patched the DOM; the business result can arrive before this observation.
    watch(snapshot, state => node?.update({ state }), { flush: 'post' });
    onUnmounted(() => { disposed = true; generation++; node?.unregister(); });

    function request() {
      return { protocolVersion: PROTOCOL_VERSION, instanceId: props.runtime.instanceId, requestId: crypto.randomUUID() };
    }
    async function invoke(actionId: string, params: JsonObject) {
      if (!node) return;
      const response = props.client.execute({
        ...request(), nodeId: 'devices', nodeInstanceId: node.instanceId, actionId, params,
        ...(actionId === 'delete' ? { expectedRevision: props.runtime.revision, idempotencyKey: crypto.randomUUID() } : {}),
      });
      if (!response.ok) { notice.value = response.error.code; return; }
      let operation = response.data.operation;
      notice.value = operation.status;
      while (!disposed && ['running', 'pending_approval'].includes(operation.status)) {
        await new Promise(resolve => setTimeout(resolve, 10));
        if (disposed) return;
        const current = props.client.getOperation({ ...request(), operationId: operation.id });
        if (!current.ok) { notice.value = current.error.code; return; }
        operation = current.data.operation;
      }
      if (!disposed) notice.value = operation.error?.code ?? operation.status;
    }
    function setDraft(patch: Partial<Filters>) { draft.value = { ...draft.value, ...patch }; }
    return () => h('main', [
      h('h1', 'Vue 设备管理'),
      h('p', '同一 Runtime Core 与设备业务 · 离线时间参考 2026-11-16 08:00（北京时间）'),
      h('form', { onSubmit: (event: Event) => { event.preventDefault(); void invoke('search', draft.value); } }, [
        h('label', ['名称包含', h('input', { value: draft.value.nameContains, onInput: (event: Event) => setDraft({ nameContains: (event.target as HTMLInputElement).value }) })]),
        h('label', ['状态', h('select', { value: draft.value.status, onChange: (event: Event) => setDraft({ status: (event.target as HTMLSelectElement).value as Filters['status'] }) }, [h('option', { value: 'all' }, '全部'), h('option', { value: 'offline' }, '离线'), h('option', { value: 'online' }, '在线')])]),
        h('label', ['离线超过（小时）', h('input', { type: 'number', min: 0, value: draft.value.offlineHoursGreaterThan, onInput: (event: Event) => setDraft({ offlineHoursGreaterThan: Number((event.target as HTMLInputElement).value) }) })]),
        h('button', { type: 'submit' }, '查询设备'),
      ]),
      h('p', { role: 'status' }, loading.value ? '正在查询…' : notice.value || `${visible.value.length} / ${observed.value.devices.length} 台设备`),
      h('table', [
        h('thead', h('tr', [h('th', '名称 / ID'), h('th', '状态'), h('th', '最后在线时间'), h('th', '操作')])),
        h('tbody', visible.value.map(device => h('tr', { key: device.id }, [
          h('td', [h('strong', device.name), h('small', device.id)]), h('td', device.status === 'offline' ? '离线' : '在线'), h('td', h('time', { datetime: device.lastSeenAt }, device.lastSeenAt)),
          h('td', [h('button', { 'aria-label': `查看 ${device.id} 详情`, onClick: () => { void invoke('detail', { id: device.id }); } }, '详情'), h('button', { 'aria-label': `删除 ${device.id}`, onClick: () => { void invoke('delete', { id: device.id }); } }, '删除')]),
        ]))),
      ]),
      visible.value.length ? null : h('p', '没有匹配的设备。'),
      detail.value ? h('aside', { 'aria-label': '设备详情' }, [h('h2', detail.value.name), h('pre', JSON.stringify(detail.value, null, 2)), h('button', { onClick: () => { detail.value = null; } }, '关闭详情')]) : null,
      h('footer', `Runtime 实例：${props.runtime.instanceId}`),
    ]);
  },
});
