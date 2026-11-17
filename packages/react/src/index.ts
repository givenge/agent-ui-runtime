import {
  createContext, createElement, useContext, useLayoutEffect, useRef, useState,
  type ReactNode,
} from 'react';
import {
  canonicalJson, type ActionDefinition, type NodeDefinition, type NodeHandle,
  type NodePatch, type PublicAction, type Runtime,
} from '@agent-ui-runtime/core';

const RuntimeContext = createContext<Runtime | null>(null);

export function RuntimeProvider({ runtime, children }: { runtime: Runtime; children?: ReactNode }) {
  return createElement(RuntimeContext.Provider, { value: runtime }, children);
}

export function useRuntime(): Runtime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error('useRuntime and useNode require a RuntimeProvider.');
  return runtime;
}

interface Identity {
  runtime: Runtime;
  id: string;
  parentId: string | undefined;
  role: string;
}

interface Binding {
  handle: NodeHandle;
  handlers: Map<string, ActionDefinition['handler']>;
  state: string;
  metadata: string;
  description: string;
  available: boolean;
}

function actionMetadata(action: ActionDefinition): PublicAction {
  if (typeof action.handler !== 'function') throw new TypeError('An action handler must be a function.');
  return {
    id: action.id, description: action.description,
    inputSchema: action.inputSchema, resultSchema: action.resultSchema, sideEffect: action.sideEffect,
    ...(action.requiresApproval === undefined ? {} : { requiresApproval: action.requiresApproval }),
    ...(action.requiresRevision === undefined ? {} : { requiresRevision: action.requiresRevision }),
    ...(action.available === undefined ? {} : { available: action.available }),
  };
}

function bindActions(actions: PublicAction[], binding: Pick<Binding, 'handlers'>): ActionDefinition[] {
  return actions.map(action => ({
    ...action,
    handler: (params, context) => {
      const handler = binding.handlers.get(action.id);
      if (!handler) throw new Error('The action is no longer mounted.');
      return handler(params, context);
    },
  }));
}

/** Returns true once this node is registered; use it to gate components that reference its parent ID. */
export function useNode(definition: NodeDefinition): boolean {
  const runtime = useRuntime();
  const { id, parentId, role, description } = definition;
  if (typeof description !== 'string') throw new TypeError('A node description must be a string.');
  const available = definition.available ?? true;
  const actions = (definition.actions ?? []).map(actionMetadata);
  const state = canonicalJson(definition.state);
  const metadata = canonicalJson(actions);
  const active = useRef<Binding | null>(null);
  const [registered, setRegistered] = useState<Identity | null>(null);

  useLayoutEffect(() => {
    const handlerState = { handlers: new Map((definition.actions ?? []).map(action => [action.id, action.handler])) };
    const handle = runtime.registerNode({
      id, ...(parentId === undefined ? {} : { parentId }), role, description,
      state: definition.state, available, actions: bindActions(actions, handlerState),
    });
    const binding = Object.assign(handlerState, { handle, state, metadata, description, available });
    active.current = binding;
    setRegistered({ runtime, id, parentId, role });
    return () => {
      handle.unregister();
      binding.handlers.clear();
      if (active.current === binding) active.current = null;
      setRegistered(null);
    };
  }, [runtime, id, parentId, role]);

  useLayoutEffect(() => {
    const binding = active.current;
    if (!binding) return;
    const patch: NodePatch = {};
    if (state !== binding.state) patch.state = definition.state;
    if (description !== binding.description) patch.description = description;
    if (available !== binding.available) patch.available = available;
    if (metadata !== binding.metadata) patch.actions = bindActions(actions, binding);
    if (Object.keys(patch).length) binding.handle.update(patch);
    // Update callbacks only after a committed render; abandoned renders must not become callable.
    binding.handlers = new Map((definition.actions ?? []).map(action => [action.id, action.handler]));
    binding.state = state;
    binding.metadata = metadata;
    binding.description = description;
    binding.available = available;
  });

  return registered?.runtime === runtime && registered.id === id
    && registered.parentId === parentId && registered.role === role;
}
