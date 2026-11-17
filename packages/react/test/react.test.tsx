// @vitest-environment jsdom
import { StrictMode, Suspense, startTransition, useState } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRuntime, type ActionDefinition, type JsonObject, type Response, type Runtime,
} from '@agent-ui-runtime/core';
import { RuntimeProvider, useNode, useRuntime } from '../src/index.js';

afterEach(cleanup);

function fixture(options: Partial<Parameters<typeof createRuntime>[0]> = {}) {
  const runtime = createRuntime({
    instanceId: 'react-runtime', app: { id: 'react-test', name: 'React test' },
    policy: () => ({
      root: { fields: ['value', 'first', 'second'], actions: ['read'] },
      child: { fields: ['value'], actions: ['read'] },
    }),
    ...options,
  });
  const client = runtime.connect({ id: 'session', subject: 'reader', expiresAt: Date.now() + 60_000 });
  let sequence = 0;
  const request = <T extends object>(fields: T) => ({
    protocolVersion: '0.1' as const, instanceId: runtime.instanceId, requestId: `react-${++sequence}`, ...fields,
  });
  const discover = () => data(client.describe(request({})));
  const query = () => data(client.query(request({})));
  const read = () => {
    const node = discover().nodes.find(node => node.id === 'root')!;
    return data(client.execute(request({
      nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'read', params: null,
      expectedRevision: runtime.revision, idempotencyKey: `read-${sequence}`,
    }))).operation;
  };
  const operation = (id: string) => data(client.getOperation(request({ operationId: id }))).operation;
  return { runtime, client, request, discover, query, read, operation };
}

function data<T>(response: Response<T>): T {
  if (!response.ok) throw new Error(response.error.code);
  return response.data;
}
const settle = () => act(async () => { for (let tick = 0; tick < 10; tick++) await Promise.resolve(); });

type NodeProps = {
  value?: string;
  state?: JsonObject;
  handler?: ActionDefinition['handler'];
  description?: string;
  requiresApproval?: boolean;
  suspend?: boolean;
  rendered?: (revision: number) => void;
};
const forever = new Promise<never>(() => {});

function ObservedNode({
  value = 'initial', state = { value }, handler = () => value,
  description = 'Read the current value', requiresApproval = false, suspend = false, rendered,
}: NodeProps) {
  const runtime = useRuntime();
  useNode({
    id: 'root', role: 'region', description: 'Observed React state', state,
    actions: [{
      id: 'read', description, inputSchema: { type: 'null' }, resultSchema: { type: 'string' },
      sideEffect: requiresApproval, requiresApproval, handler,
    }],
  });
  rendered?.(runtime.revision);
  if (suspend) throw forever;
  return <output>{value}</output>;
}

function tree(runtime: Runtime, props: NodeProps = {}) {
  return <RuntimeProvider runtime={runtime}><ObservedNode {...props} /></RuntimeProvider>;
}

describe('React lifecycle adapter', () => {
  it('requires an explicit runtime provider', () => {
    expect(() => renderHook(useRuntime)).toThrow('RuntimeProvider');
  });

  it('publishes only committed state and skips equal JSON projections', () => {
    const s = fixture();
    const observedRenders: number[] = [];
    const view = render(tree(s.runtime, { value: 'first', rendered: revision => observedRenders.push(revision) }));
    expect(observedRenders[0]).toBe(0);
    expect(s.query().nodes[0]!.state).toEqual({ value: 'first' });
    const initial = s.runtime.revision;
    view.rerender(tree(s.runtime, { value: 'first' }));
    expect(s.runtime.revision).toBe(initial);
    view.rerender(tree(s.runtime, { value: 'second', rendered: revision => observedRenders.push(revision) }));
    expect(observedRenders.at(-1)).toBe(initial);
    expect(screen.getByText('second')).toBeTruthy();
    expect(s.query().nodes[0]!.state).toEqual({ value: 'second' });
    expect(s.runtime.revision).toBe(initial + 1);
    view.rerender(tree(s.runtime, { state: { first: 1, second: 2 } }));
    const beforeReorder = s.runtime.revision;
    view.rerender(tree(s.runtime, { state: { second: 2, first: 1 } }));
    expect(s.runtime.revision).toBe(beforeReorder);
  });

  it('uses the latest committed handler without changing an unchanged action instance', async () => {
    let approve!: (approved: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const s = fixture({ confirm });
    const first = vi.fn(() => 'old handler');
    const latest = vi.fn(() => 'latest handler');
    const view = render(tree(s.runtime, { requiresApproval: true, handler: first }));
    const before = s.runtime.revision;
    const started = s.read();
    await settle();
    view.rerender(tree(s.runtime, { requiresApproval: true, handler: latest }));
    expect(s.runtime.revision).toBe(before);
    approve(true);
    await settle();
    expect(s.operation(started.id)).toMatchObject({ status: 'succeeded', result: 'latest handler' });
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('invalidates pending execution when public action semantics change', async () => {
    let approve!: (approved: boolean) => void;
    const s = fixture({ confirm: () => new Promise(resolve => { approve = resolve; }) });
    const handler = vi.fn(() => 'should not run');
    const view = render(tree(s.runtime, { requiresApproval: true, handler }));
    const started = s.read();
    await settle();
    view.rerender(tree(s.runtime, { requiresApproval: true, handler, description: 'Changed action meaning' }));
    approve(true);
    await settle();
    expect(s.operation(started.id)).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not expose state or callbacks from an abandoned concurrent render', async () => {
    const s = fixture();
    let change!: (props: NodeProps) => void;
    const rendered = vi.fn();
    function Controller() {
      const [props, setProps] = useState<NodeProps>({ value: 'committed' });
      change = setProps;
      return <Suspense fallback={<p>Loading</p>}><ObservedNode {...props} rendered={rendered} /></Suspense>;
    }
    render(<RuntimeProvider runtime={s.runtime}><Controller /></RuntimeProvider>);
    const before = s.runtime.revision;
    await act(async () => {
      startTransition(() => change({ value: 'abandoned', suspend: true }));
    });
    expect(rendered.mock.calls.length).toBeGreaterThan(1);
    expect(screen.getByText('committed')).toBeTruthy();
    expect(s.query().nodes[0]!.state).toEqual({ value: 'committed' });
    expect(s.runtime.revision).toBe(before);
    const started = s.read();
    await settle();
    expect(s.operation(started.id).result).toBe('committed');
    act(() => change({ value: 'final' }));
    expect(s.query().nodes[0]!.state).toEqual({ value: 'final' });
  });

  it('registers gated parent/child nodes in Strict Mode and releases the full subtree', () => {
    const s = fixture();
    function Child() {
      useNode({ id: 'child', parentId: 'root', role: 'region', description: 'Child', state: { value: 'child' } });
      return <p>Child</p>;
    }
    function Parent() {
      const ready = useNode({ id: 'root', role: 'page', description: 'Parent', state: { value: 'parent' } });
      return ready ? <Child /> : null;
    }
    const view = render(<StrictMode><RuntimeProvider runtime={s.runtime}><Parent /></RuntimeProvider></StrictMode>);
    expect(s.query().nodes.map(node => node.id)).toEqual(['root', 'child']);
    expect(s.query().nodes[1]!.parentId).toBe('root');
    const instanceId = s.discover().nodes[0]!.instanceId;
    view.unmount();
    expect(s.query().nodes).toEqual([]);
    render(<StrictMode><RuntimeProvider runtime={s.runtime}><Parent /></RuntimeProvider></StrictMode>);
    expect(s.discover().nodes[0]!.instanceId).not.toBe(instanceId);
    expect(s.query().nodes.map(node => node.id)).toEqual(['root', 'child']);
  });

  it('moves registrations when the provider changes runtime and rejects old node requests', async () => {
    const first = fixture();
    const second = fixture({ instanceId: 'other-runtime' });
    const handler = vi.fn(() => 'current');
    const view = render(tree(first.runtime, { handler }));
    const oldNode = first.discover().nodes[0]!;
    view.rerender(tree(second.runtime, { handler }));
    expect(first.query().nodes).toEqual([]);
    expect(second.query().nodes[0]!.id).toBe('root');
    expect(first.client.execute(first.request({ nodeId: oldNode.id, nodeInstanceId: oldNode.instanceId, actionId: 'read', params: null })))
      .toMatchObject({ ok: false, error: { code: 'STALE_INSTANCE' } });
    await settle();
    expect(handler).not.toHaveBeenCalled();
    view.unmount();
    expect(second.query().nodes).toEqual([]);
  });

  it('does not collapse invalid JSON into a valid previously published value', () => {
    const s = fixture();
    const view = render(tree(s.runtime, { state: { value: null } }));
    expect(() => view.rerender(tree(s.runtime, { state: { value: NaN } }))).toThrow('Expected JSON data.');
  });
});
