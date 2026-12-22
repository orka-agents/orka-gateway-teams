import type { GraphIdentity } from './auth/graph-identity.js';
import { createCheckedRoom } from './checked-room.js';
import { createGraphRoomAudience } from './graph-room-audience.js';
import { createGraphRoomReader } from './graph-room-reader.js';
import { StartupFailure, startIngressRuntime, type IngressRuntime, type IngressRuntimeDependencies } from './ingress/main.js';
import type { RuntimeServeConfig } from './ingress/runtime-config.js';

export interface CheckedHostOptions {
  readonly conversationId: string;
  readonly userIds: readonly string[];
  readonly appIds: readonly string[];
  readonly identity: GraphIdentity;
}

export async function startCheckedHost(
  config: RuntimeServeConfig, options: CheckedHostOptions,
  dependencies: Omit<IngressRuntimeDependencies, 'checkedRoom'> = {}, signal?: AbortSignal,
): Promise<IngressRuntime> {
  const { identity } = options;
  let release = async (): Promise<void> => { if (isGraphIdentity(identity)) await identity.close(); };
  try {
    const { conversationId, userIds, appIds } = options;
    const tenantId = config.scope.tenantId;
    const reader = createGraphRoomReader({ conversationId, identity });
    release = () => reader.close();
    const readAudience = createGraphRoomAudience({ tenantId, conversationId, getJson: reader.getJson });
    const checkedRoom = createCheckedRoom({ tenantId, conversationId, userIds, appIds, readAudience });
    const runtime = await startIngressRuntime(config, { ...dependencies, checkedRoom }, signal);
    const done = runtime.done.finally(() => reader.close());
    void done.catch(() => {});
    return {
      ...runtime, done,
      async stop() {
        try { await runtime.stop(); } finally { await reader.close(); }
      },
    };
  } catch (error) {
    const [released] = await Promise.allSettled([release()]);
    if (released.status === 'rejected' && error instanceof StartupFailure) error.cleanupFailed = true;
    throw error;
  }
}

function isGraphIdentity(value: GraphIdentity): boolean {
  return typeof value?.assertUsable === 'function' && typeof value.token === 'function' && typeof value.close === 'function';
}
