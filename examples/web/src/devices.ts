import fixture from '../../fixtures/devices.json' with { type: 'json' };
import type { ActionContext } from '@agent-ui-runtime/core';

export type Device = (typeof fixture.devices)[number];
export type Filters = { nameContains: string; status: 'offline' | 'online' | 'all'; offlineHoursGreaterThan: number };
export type DeviceSnapshot = { devices: Device[]; version: number };
export interface DeviceStore {
  read: () => DeviceSnapshot;
  query: (filters: Filters) => Promise<Device[]>;
  detail: (id: string) => Device;
  remove: (id: string, expectedVersion: number, key: string, context?: ActionContext) => { deletedId: string } | Promise<{ deletedId: string }>;
}
export const defaultFilters: Filters = { nameContains: '', status: 'all', offlineHoursGreaterThan: 0 };
export const deviceSchema = {
  type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, status: { enum: ['online', 'offline'] }, lastSeenAt: { type: 'string' } },
  required: ['id', 'name', 'status', 'lastSeenAt'], additionalProperties: false,
};
export const filtersSchema = {
  type: 'object', properties: { nameContains: { type: 'string' }, status: { enum: ['online', 'offline', 'all'] }, offlineHoursGreaterThan: { type: 'number', minimum: 0 } },
  required: ['nameContains', 'status', 'offlineHoursGreaterThan'], additionalProperties: false,
};
export const idSchema = {
  type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false,
};

export function filterDevices(devices: Device[], filters: Filters): Device[] {
  return devices.filter(device => device.name.includes(filters.nameContains)
    && (filters.status === 'all' || device.status === filters.status)
    && (filters.offlineHoursGreaterThan === 0 || (device.status === 'offline'
      && Date.parse(fixture.referenceTime) - Date.parse(device.lastSeenAt) > filters.offlineHoursGreaterThan * 3_600_000)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// Local fixture storage only; production services must persist authorization and idempotency.
export function createDeviceStore() {
  let devices = structuredClone(fixture.devices);
  let version = 0;
  const deleted = new Map<string, { id: string; version: number }>();
  return {
    read: () => ({ devices: structuredClone(devices), version }),
    async query(filters: Filters) { return filterDevices(structuredClone(devices), filters); },
    detail(id: string) {
      const device = devices.find(device => device.id === id);
      if (!device) throw new Error('Device not found.');
      return { ...device };
    },
    remove(id: string, expectedVersion: number, key: string) {
      const previous = deleted.get(key);
      if (previous) {
        if (previous.id !== id || previous.version !== expectedVersion) throw new Error('Idempotency conflict.');
        return { deletedId: id };
      }
      if (version !== expectedVersion) throw new Error('Device version changed.');
      if (!devices.some(device => device.id === id)) throw new Error('Device not found.');
      devices = devices.filter(device => device.id !== id);
      version++;
      deleted.set(key, { id, version: expectedVersion });
      return { deletedId: id };
    },
  };
}
