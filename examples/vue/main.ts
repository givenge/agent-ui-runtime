import { createApp } from 'vue';
import { createRuntime } from '@agent-ui-runtime/core';
import { createDeviceStore } from '../web/src/devices.js';
import { DeviceManager } from './DeviceManager.js';
import '../web/src/style.css';

// The local host creates this session; request parameters cannot select an identity or approval.
const session = { id: crypto.randomUUID(), subject: 'operator', expiresAt: Date.now() + 60 * 60 * 1000 };
const runtime = createRuntime({
  instanceId: crypto.randomUUID(), app: { id: 'vue-devices', name: 'Vue 设备管理' },
  policy: current => current.id === session.id && current.subject === session.subject && current.expiresAt === session.expiresAt
    ? { devices: { fields: ['filters', 'devices', 'total', 'loading', 'businessVersion'], actions: ['search', 'detail', 'delete'] } } : {},
  confirm: async request => window.confirm(`会话 ${request.session.subject} 请求删除测试设备 ${(request.params as { id: string }).id}，是否批准？`),
});
const client = runtime.connect(session);
createApp(DeviceManager, { runtime, client, store: createDeviceStore() }).mount('#app');
