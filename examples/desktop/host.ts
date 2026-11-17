import type { ActionContext, ConfirmationRequest } from '@agent-ui-runtime/core';
import type { DeviceSnapshot } from '../web/src/devices.js';

export type RemovalResult = { result: { deletedId: string }; snapshot: DeviceSnapshot };
export interface DesktopHost {
  snapshot: () => Promise<DeviceSnapshot>;
  connect: (instanceId: string) => Promise<void>;
  onMessage: (listener: (message: unknown) => void) => () => void;
  send: (message: unknown) => Promise<void>;
  confirm: (request: ConfirmationRequest) => Promise<boolean>;
  remove: (input: { id: string; expectedVersion: number; context: ActionContext }) => Promise<RemovalResult>;
  removeHuman: (input: { id: string; expectedVersion: number }) => Promise<RemovalResult | null>;
}
