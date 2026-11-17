import type { RuntimeClient, Session } from '@agent-ui-runtime/core';

export type AsyncRuntimeClient = {
  [Method in keyof RuntimeClient]: (...args: Parameters<RuntimeClient[Method]>) => Promise<ReturnType<RuntimeClient[Method]>>;
};

export type BridgeErrorCode = 'DISCONNECTED' | 'TIMEOUT' | 'AUTH_FAILED' | 'APP_UNAVAILABLE'
  | 'STALE_INSTANCE' | 'RATE_LIMITED' | 'RESOURCE_LIMIT' | 'INVALID_MESSAGE' | 'SESSION_REVOKED';

const messages: Record<BridgeErrorCode, string> = {
  DISCONNECTED: 'Bridge disconnected; an in-flight operation may have completed. Reconnect and inspect its result before retrying.',
  TIMEOUT: 'Bridge timed out; an in-flight operation may have completed. Inspect its result before retrying.',
  AUTH_FAILED: 'Bridge authentication failed.',
  APP_UNAVAILABLE: 'The application is not connected.',
  STALE_INSTANCE: 'The application instance changed. Reconnect and read a new snapshot.',
  RATE_LIMITED: 'Bridge request rate exceeded.',
  RESOURCE_LIMIT: 'Bridge resource limit exceeded.',
  INVALID_MESSAGE: 'Invalid bridge message.',
  SESSION_REVOKED: 'The bridge session expired or was revoked.',
};

export class BridgeError extends Error {
  constructor(readonly code: BridgeErrorCode) {
    super(messages[code]);
    this.name = 'BridgeError';
  }
}

export const methods = ['describe', 'query', 'execute', 'getOperation', 'changes'] as const;
export const maxPayloadBytes = 128 * 1024;

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

export function isSession(value: unknown): value is Session {
  return record(value) && exact(value, ['id', 'subject', 'expiresAt'])
    && identifier(value.id) && identifier(value.subject)
    && typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt);
}

export function errorCode(value: unknown): BridgeErrorCode {
  return typeof value === 'string' && Object.hasOwn(messages, value) ? value as BridgeErrorCode : 'INVALID_MESSAGE';
}

export function checkUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' || parsed.username
    || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('The example bridge requires a loopback ws://127.0.0.1 URL without credentials or query parameters.');
  }
}
