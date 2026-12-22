import { MAX_ROOM_IDENTITIES, observeRoomAudience } from './checked-room.js';
import type { ReadRoomAudience, RoomAudience, RoomAudienceRequest, RoomObservation } from './checked-room.js';
import { identity } from './delivery/identity.js';
import { ConfigurationError } from './ingress/config.js';
import { uuid } from './policy/config.js';
import { auditFields, signalAborted, subscribeAuditAbort } from './storage/table/audit.js';

export interface GraphJsonRequest {
  readonly url: string;
  readonly signal: AbortSignal;
}

export type GetGraphJson = (request: GraphJsonRequest) => Promise<unknown>;

export interface GraphRoomAudienceOptions {
  readonly tenantId: string;
  readonly conversationId: string;
  readonly getJson: GetGraphJson;
}

const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0';
const METADATA_PREFIX = `${GRAPH_ROOT}/$metadata#`;
const MAX_RECORD_ID_LENGTH = 1024;
const GROUP_CHAT_ID = /^19:(?!meeting_)[a-z0-9_-]{1,200}@thread\.v2$/iu;
const PARTIAL_FIELD = /(?:^error|@(?:odata\.)?(?:nextLink|deltaLink|removed|error))$/iu;
const ERROR_FIELD = /^(?:error|@(?:odata\.)?error)$/iu;
const UNSUPPORTED_MEMBER_TYPE = /^#microsoft\.graph\.(?!aadUserConversationMember$)[a-z][A-Za-z]*ConversationMember$/u;
const UNSUPPORTED_INSTALLATION_TYPE = /^#microsoft\.graph\.[a-z][A-Za-z]*TeamsAppInstallation$/u;
const OPTION_FIELDS =['tenantId', 'conversationId', 'getJson'] as const;
const REQUEST_FIELDS = ['tenantId', 'conversationId', 'signal', 'deadline'] as const;
const PAGE_FIELDS = ['@odata.context', '@odata.count', '@microsoft.graph.tips', 'value'] as const;

export function createGraphRoomAudience(options: GraphRoomAudienceOptions): ReadRoomAudience {
  const { tenantId, conversationId, getJson } = snapshotOptions(options);
  const tenant = uuid(tenantId);
  const chatUrl = `${GRAPH_ROOT}/chats/${encodeURIComponent(conversationId)}`;
  const responses = new WeakSet<object>();

  function snapshotRequest(input: RoomAudienceRequest) {
    const request = auditFields(input, REQUEST_FIELDS);
    const { signal, deadline } = request;
    if (uuid(request.tenantId) !== tenant || request.conversationId !== conversationId ||
        !(signal instanceof AbortSignal) || typeof deadline !== 'number' || !Number.isFinite(deadline)) throw failure();
    return { signal, deadline };
  }

  function unseen(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || responses.has(value)) throw failure();
    responses.add(value);
    return value;
  }

  function parseChat(value: unknown): true {
    const chat = openFields(value);
    if (!graphContext(chat) || !optionalType(chat, '#microsoft.graph.chat') || chat.id !== conversationId ||
        uuid(chat.tenantId) !== tenant || chat.chatType !== 'group' ||
        (chat.onlineMeetingInfo !== undefined && chat.onlineMeetingInfo !== null)) throw failure();
    return true;
  }

  function parseMember(member: Record<string, unknown>): string {
    const { roles } = member;
    if (member['@odata.type'] !== '#microsoft.graph.aadUserConversationMember' || uuid(member.tenantId) !== tenant ||
        !Array.isArray(roles) || roles.length > 1 || (roles.length === 1 && roles[0] !== 'owner')) throw failure();
    return uuid(member.userId);
  }

  function isForeign(value: unknown): boolean {
    return proven(() => uuid(value) !== tenant);
  }

  function refutesChat(value: unknown): boolean {
    const chat = openFields(value);
    return graphContext(chat) && chat.id === conversationId && isForeign(chat.tenantId);
  }

  function isUnsupportedMember(member: Record<string, unknown>): boolean {
    const { roles } = member;
    return (Array.isArray(roles) && roles.includes('guest')) ||
      matchesType(member, UNSUPPORTED_MEMBER_TYPE) || isForeign(member.tenantId);
  }

  return async request => {
    let unsubscribe: (() => void) | undefined;
    try {
      const { signal, deadline } = snapshotRequest(request);
      const usable = () => !signalAborted(signal) && performance.now() < deadline;
      if (!usable()) throw failure();
      const controller = new AbortController();
      unsubscribe = subscribeAuditAbort(signal, () => controller.abort());
      const load = async <T>(url: string, refutes: (value: unknown) => boolean, parse: (value: unknown) => T,
        observe?: (parsed: T) => RoomObservation): Promise<T> => {
        try {
          if (controller.signal.aborted) throw failure();
          const value = unseen(await getJson(Object.freeze({ url, signal: controller.signal })));
          if (proven(() => refutes(value))) {
            observeRoomAudience(signal, { unsupported: true });
            throw failure();
          }
          const parsed = parse(value);
          if (observe) observeRoomAudience(signal, observe(parsed));
          return parsed;
        } catch {
          controller.abort();
          throw failure();
        }
      };
      const [chat, users, apps] = await Promise.allSettled([
        load(chatUrl, refutesChat, parseChat),
        load(`${chatUrl}/members`, value => refutesPage(value, isUnsupportedMember),
          value => parsePage(value, parseMember), userIds => ({ userIds })),
        load(`${chatUrl}/installedApps?$expand=teamsApp`, value => isEmptyPage(value) || refutesPage(value, isUnsupportedInstallation),
          value => parsePage(value, parseInstallation), appIds => ({ appIds })),
      ]);
      if (chat.status !== 'fulfilled' || users.status !== 'fulfilled' || apps.status !== 'fulfilled' ||
          controller.signal.aborted || !usable()) throw failure();
      const audience: RoomAudience = {
        complete: true, tenantId, conversationId, conversationType: 'groupChat', userIds: users.value, appIds: apps.value,
      };
      return Object.freeze(audience);
    } catch { throw failure(); }
    finally { unsubscribe?.(); }
  };
}

function snapshotOptions(input: unknown) {
  try {
    const options = auditFields(input, OPTION_FIELDS);
    const conversationId = identity(options.conversationId);
    uuid(options.tenantId);
    if (!GROUP_CHAT_ID.test(conversationId) || typeof options.getJson !== 'function') throw new ConfigurationError();
    return { tenantId: options.tenantId as string, conversationId, getJson: options.getJson as GetGraphJson };
  } catch { throw new ConfigurationError(); }
}

function parsePage(value: unknown, parse: (item: Record<string, unknown>) => string): readonly string[] {
  const page = auditFields(value, PAGE_FIELDS);
  const items = page.value;
  if (!graphContext(page) || !Array.isArray(items) || items.length < 1 || items.length > MAX_ROOM_IDENTITIES ||
      (page['@odata.count'] !== undefined && page['@odata.count'] !== items.length)) throw failure();
  const records = new Set<string>();
  const found = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const record = openFields(item);
    const recordId = record.id;
    if (typeof recordId !== 'string' || !recordId || recordId.length > MAX_RECORD_ID_LENGTH || records.has(recordId)) throw failure();
    records.add(recordId);
    const id = parse(record);
    if (found.has(id.toLowerCase())) throw failure();
    found.add(id.toLowerCase());
    result.push(id);
  }
  return Object.freeze(result);
}

function parseInstallation(installation: Record<string, unknown>): string {
  const app = openFields(installation.teamsApp);
  if (!optionalType(installation, '#microsoft.graph.teamsAppInstallation') || !optionalType(app, '#microsoft.graph.teamsApp')) throw failure();
  return identity(app.id);
}

function refutesPage(value: unknown, isUnsupported: (item: Record<string, unknown>) => boolean): boolean {
  const page = dataFields(value);
  const items = page.value;
  const next = page['@odata.nextLink'];
  if (!graphContext(page) || !Array.isArray(items) || Object.keys(page).some(key => ERROR_FIELD.test(key))) return false;
  return (typeof next === 'string' && next !== '') || items.length > MAX_ROOM_IDENTITIES ||
    items.some(item => proven(() => isUnsupported(openFields(item))));
}

function isEmptyPage(value: unknown): boolean {
  return proven(() => {
    const page = auditFields(value, PAGE_FIELDS);
    const count = page['@odata.count'];
    return graphContext(page) && Array.isArray(page.value) && page.value.length === 0 && (count === undefined || count === 0);
  });
}

function isUnsupportedInstallation(installation: Record<string, unknown>): boolean {
  return matchesType(installation, UNSUPPORTED_INSTALLATION_TYPE);
}

function proven(test: () => boolean): boolean {
  try { return test(); } catch { return false; }
}

function dataFields(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw failure();
  return auditFields(value, Object.keys(value));
}

function openFields(value: unknown): Record<string, unknown> {
  const fields = dataFields(value);
  if (Object.keys(fields).some(key => PARTIAL_FIELD.test(key))) throw failure();
  return fields;
}

function matchesType(fields: Record<string, unknown>, pattern: RegExp): boolean {
  const type = fields['@odata.type'];
  return typeof type === 'string' && pattern.test(type);
}

function graphContext(fields: Record<string, unknown>): boolean {
  const context = fields['@odata.context'];
  return typeof context === 'string' && context.startsWith(METADATA_PREFIX);
}

function optionalType(fields: Record<string, unknown>, expected: string): boolean {
  return fields['@odata.type'] === undefined || fields['@odata.type'] === expected;
}

function failure(): Error { return new Error('Graph room audience unavailable'); }
