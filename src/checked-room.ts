import { identity } from './delivery/identity.js';
import { ConfigurationError } from './ingress/config.js';
import { auditFields, signalAborted, subscribeAuditAbort } from './storage/table/audit.js';

export const ROOM_CHECK_TIMEOUT_MS = 4000;
export const MAX_ROOM_IDENTITIES = 100;
export const MAX_ROOM_READS = 32;

export type RoomDecision = 'allow' | 'deny' | 'retry';

export interface CheckedRoom {
  readonly tenantId: string;
  readonly conversationId: string;
  allowsSender(id: string): boolean;
  check(senderId: string, signal?: AbortSignal): Promise<RoomDecision>;
}

export interface RoomAudienceRequest {
  readonly tenantId: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

export interface RoomAudience {
  readonly complete: true;
  readonly tenantId: string;
  readonly conversationId: string;
  readonly conversationType: 'groupChat';
  readonly userIds: readonly string[];
  readonly appIds: readonly string[];
}

export type ReadRoomAudience = (request: RoomAudienceRequest) => Promise<RoomAudience>;

export interface RoomObservation {
  readonly unsupported?: true;
  readonly userIds?: readonly string[];
  readonly appIds?: readonly string[];
}

export interface CheckedRoomOptions {
  readonly tenantId: string;
  readonly conversationId: string;
  readonly userIds: readonly string[];
  readonly appIds: readonly string[];
  readonly readAudience: ReadRoomAudience;
}

const OPTION_FIELDS = ['tenantId', 'conversationId', 'userIds', 'appIds', 'readAudience'] as const;
const AUDIENCE_FIELDS = ['complete', 'tenantId', 'conversationId', 'conversationType', 'userIds', 'appIds'] as const;
const rooms = new WeakSet<object>();
const observers = new WeakMap<AbortSignal, (seen: RoomObservation) => void>();

export function observeRoomAudience(signal: AbortSignal, seen: RoomObservation): void {
  observers.get(signal)?.(seen);
}

export function isCheckedRoom(value: unknown): value is CheckedRoom {
  return typeof value === 'object' && value !== null && rooms.has(value);
}

export function createCheckedRoom(options: CheckedRoomOptions): CheckedRoom {
  const { tenantId, conversationId, users, apps, readAudience } = snapshotOptions(options);
  const tenant = guid(tenantId);
  let reads = 0;
  const release = () => { reads--; };

  function allowsSender(id: string): boolean {
    try { return users.has(guid(id)); } catch { return false; }
  }

  function matches(value: unknown): boolean {
    try {
      const audience = auditFields(value, AUDIENCE_FIELDS);
      return audience.complete === true && audience.conversationType === 'groupChat' &&
        guid(audience.tenantId) === tenant && audience.conversationId === conversationId &&
        sameMembers(identities(audience.userIds, guid), users) && sameMembers(identities(audience.appIds, identity), apps);
    } catch { return false; }
  }

  function contradicts(seen: RoomObservation): boolean {
    return seen.unsupported === true ||
      (seen.userIds !== undefined && !sameMembers(identities(seen.userIds, guid), users)) ||
      (seen.appIds !== undefined && !sameMembers(identities(seen.appIds, identity), apps));
  }

  async function check(senderId: string, signal?: AbortSignal): Promise<RoomDecision> {
    if (!allowsSender(senderId)) return 'deny';
    if (reads >= MAX_ROOM_READS) return 'retry';
    const evidence = { denied: false };
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    const deadline = performance.now() + ROOM_CHECK_TIMEOUT_MS;
    const timer = setTimeout(interrupt, ROOM_CHECK_TIMEOUT_MS);
    let unsubscribe: (() => void) | undefined;
    try {
      if (signal !== undefined) {
        if (signalAborted(signal)) return 'retry';
        unsubscribe = subscribeAuditAbort(signal, interrupt);
      }
      const interrupted = new Promise<undefined>(resolve => {
        controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
      observers.set(controller.signal, seen => {
        if (!contradicts(seen)) return;
        evidence.denied = true;
        controller.abort();
      });
      reads++;
      const read = (async () => readAudience(Object.freeze({ tenantId, conversationId, signal: controller.signal, deadline })))();
      void read.then(release, release);
      const result = await Promise.race([read.then(audience => ({ audience })), interrupted]);
      if (evidence.denied) return 'deny';
      if (result === undefined || controller.signal.aborted || !(performance.now() < deadline)) return 'retry';
      return matches(result.audience) ? 'allow' : 'deny';
    } catch { return evidence.denied ? 'deny' : 'retry'; }
    finally {
      clearTimeout(timer);
      unsubscribe?.();
      controller.abort();
    }
  }

  const room: CheckedRoom = Object.freeze({ tenantId, conversationId, allowsSender, check });
  rooms.add(room);
  return room;
}

function snapshotOptions(input: unknown) {
  try {
    const options = auditFields(input, OPTION_FIELDS);
    const conversationId = identity(options.conversationId);
    if (conversationId.includes(';messageid') || typeof options.readAudience !== 'function') throw new ConfigurationError();
    guid(options.tenantId);
    return {
      tenantId: options.tenantId as string,
      conversationId,
      users: identities(options.userIds, guid),
      apps: identities(options.appIds, identity),
      readAudience: options.readAudience as ReadRoomAudience,
    };
  } catch { throw new ConfigurationError(); }
}

function identities(value: unknown, parse: (item: unknown) => string): ReadonlySet<string> {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ROOM_IDENTITIES ||
      Reflect.ownKeys(value).length !== value.length + 1) throw new ConfigurationError();
  const found = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item || !('value' in item)) throw new ConfigurationError();
    const id = parse(item.value);
    if (found.has(id)) throw new ConfigurationError();
    found.add(id);
  }
  return found;
}

function sameMembers(actual: ReadonlySet<string>, expected: ReadonlySet<string>): boolean {
  return actual.size === expected.size && [...actual].every(id => expected.has(id));
}

function guid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) throw new ConfigurationError();
  return value.toLowerCase();
}
