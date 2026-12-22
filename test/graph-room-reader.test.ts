import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type https from 'node:https';
import test from 'node:test';
import { createGraphIdentity } from '../src/auth/graph-identity.js';
import type { GraphIdentity, PolicyRequestContext } from '../src/auth/graph-identity.js';
import { createCheckedRoom, MAX_ROOM_READS, ROOM_CHECK_TIMEOUT_MS } from '../src/checked-room.js';
import { createGraphRoomAudience } from '../src/graph-room-audience.js';
import type { GraphJsonRequest } from '../src/graph-room-audience.js';
import { createGraphRoomReader, MAX_GRAPH_ROOM_RESPONSE_BYTES } from '../src/graph-room-reader.js';
import type { GraphRoomReaderDependencies, GraphRoomReaderOptions } from '../src/graph-room-reader.js';
import { ConfigurationError } from '../src/ingress/config.js';
import { acaEnvironment, identityFixture } from './support/aca-identity.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const conversationId = '19:synthetic-group@thread.v2';
const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const botApp = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const chatUrl = 'https://graph.microsoft.com/v1.0/chats/19%3Asynthetic-group%40thread.v2';
const membersUrl = `${chatUrl}/members`;
const appsUrl = `${chatUrl}/installedApps?$expand=teamsApp`;
const pinnedUrls = [chatUrl, membersUrl, appsUrl];
const metadata = 'https://graph.microsoft.com/v1.0/$metadata#';

interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
  readonly truncated?: boolean;
}

class MockResponse extends EventEmitter {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  complete = false;
  destroyed = false;

  constructor(reply: Reply) {
    super();
    this.statusCode = reply.status ?? 200;
    this.headers = reply.headers ?? {};
  }

  destroy() {
    this.destroyed = true;
    return this;
  }

  deliver(reply: Reply) {
    const body = Buffer.from(reply.body ?? '{}');
    const middle = Math.floor(body.length / 2);
    for (const chunk of [body.subarray(0, middle), body.subarray(middle)]) {
      if (this.destroyed) return;
      this.emit('data', chunk);
    }
    if (this.destroyed) return;
    if (reply.truncated) this.emit('aborted');
    else {
      this.complete = true;
      this.emit('end');
    }
    this.emit('close');
  }
}

class MockRequest extends EventEmitter {
  readonly socket = new EventEmitter();
  readonly respond: () => Promise<void>;
  readonly holdSocket: boolean;
  sent: unknown[] | undefined;
  connected = false;
  destroyed = false;

  constructor(respond: () => Promise<void>, holdSocket: boolean) {
    super();
    this.respond = respond;
    this.holdSocket = holdSocket;
  }

  end(...sent: unknown[]) {
    this.sent = sent;
    setImmediate(() => {
      if (this.destroyed) return;
      this.connected = true;
      this.emit('socket', this.socket);
      void this.respond().catch((error: unknown) => {
        if (!this.destroyed) this.emit('error', error);
        this.destroy();
      });
    });
    return this;
  }

  destroy() {
    if (this.destroyed) return this;
    this.destroyed = true;
    setImmediate(() => {
      this.emit('close');
      if (this.connected && !this.holdSocket) this.socket.emit('close');
    });
    return this;
  }
}

interface Call { readonly url: string; readonly options: https.RequestOptions; readonly outgoing: MockRequest }

function transport(reply: (url: string) => Reply | Promise<Reply>, holdSocket = false) {
  const calls: Call[] = [];
  const request = ((url: URL, options: https.RequestOptions, callback: (response: MockResponse) => void) => {
    const outgoing: MockRequest = new MockRequest(async () => {
      const value = await reply(url.href);
      if (outgoing.destroyed) return;
      const response = new MockResponse(value);
      callback(response);
      response.deliver(value);
    }, holdSocket);
    calls.push({ url: url.href, options, outgoing });
    return outgoing;
  }) as unknown as typeof https.request;
  return { request, calls };
}

function identityMock(token: (context: PolicyRequestContext) => unknown = () => 'synthetic-graph', stop: () => unknown = () => {}) {
  const contexts: PolicyRequestContext[] = [];
  let closes = 0;
  const identity: GraphIdentity = {
    assertUsable() { if (closes) throw new Error('private-sentinel'); },
    async token(context) {
      contexts.push(context);
      return await token(context) as string;
    },
    async close() {
      closes++;
      await stop();
    },
  };
  return { identity, contexts, closes: () => closes };
}

function fixture(reply: (url: string) => Reply | Promise<Reply> = roomReply, token?: (context: PolicyRequestContext) => unknown,
  holdSocket = false, stop?: () => unknown) {
  const native = transport(reply, holdSocket);
  const source = identityMock(token, stop);
  const reader = createGraphRoomReader({ conversationId, identity: source.identity }, { request: native.request });
  return { ...source, reader, calls: native.calls };
}

function roomReply(url: string): Reply {
  const value = url === chatUrl
    ? { '@odata.context': `${metadata}chats/$entity`, id: conversationId, tenantId, chatType: 'group', onlineMeetingInfo: null }
    : { '@odata.context': `${metadata}Collection(synthetic)`, value: [url === membersUrl
      ? { '@odata.type': '#microsoft.graph.aadUserConversationMember', id: 'synthetic-membership', roles: ['owner'], displayName: 'Zoë 例', userId, tenantId }
      : { id: 'synthetic-installation', teamsApp: { id: botApp } }] };
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) };
}

function read(url = chatUrl, signal = new AbortController().signal): GraphJsonRequest {
  return { url, signal };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

async function turns(count = 5) {
  for (let turn = 0; turn < count; turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
}

function unavailable(error: unknown): true {
  assert.equal(error instanceof Error, true);
  assert.equal((error as Error).message, 'Graph room read unavailable');
  assert.equal((error as Error).cause, undefined);
  return true;
}

test('a checked room admits the audience through three pinned GETs', async () => {
  const f = fixture();
  const readAudience = createGraphRoomAudience({ tenantId, conversationId, getJson: f.reader.getJson });
  const room = createCheckedRoom({ tenantId, conversationId, userIds: [userId], appIds: [botApp], readAudience });
  assert.equal(await room.check(userId), 'allow');
  assert.deepEqual(f.calls.map(call => call.url).sort(), [...pinnedUrls].sort());
  for (const { options, outgoing } of f.calls) {
    assert.deepEqual(options, { method: 'GET', agent: false, rejectUnauthorized: true, maxHeaderSize: 16384,
      headers: { authorization: 'Bearer synthetic-graph', accept: 'application/json', connection: 'close' } });
    assert.deepEqual(outgoing.sent, []);
    assert.equal(outgoing.destroyed, true);
  }
  await f.reader.close();
});

test('every check acquires access and reads Graph again', async () => {
  let status = 200;
  const f = fixture(url => ({ ...roomReply(url), status }));
  const readAudience = createGraphRoomAudience({ tenantId, conversationId, getJson: f.reader.getJson });
  const room = createCheckedRoom({ tenantId, conversationId, userIds: [userId], appIds: [botApp], readAudience });
  assert.equal(await room.check(userId), 'allow');
  assert.equal(await room.check(userId), 'allow');
  assert.equal(f.calls.length, 6);
  assert.equal(f.contexts.length, 2);
  status = 503;
  assert.equal(await room.check(userId), 'retry');
  await f.reader.close();
});

for (const [name, reply] of [
  ['created', { status: 201 }], ['empty success', { status: 204, body: '' }],
  ['redirect', { status: 302, headers: { location: membersUrl } }], ['permanent redirect', { status: 308, headers: { location: 'https://private.invalid' } }],
  ['not modified', { status: 304, body: '' }], ['unauthorized', { status: 401, body: 'private-sentinel' }],
  ['forbidden', { status: 403, body: 'private-sentinel' }], ['missing chat', { status: 404, body: 'private-sentinel' }],
  ['throttled', { status: 429, headers: { 'retry-after': '0' } }], ['server failure', { status: 503, body: 'private-sentinel' }],
  ['compressed', { headers: { 'content-encoding': 'gzip' } }], ['malformed JSON', { body: '{"private-sentinel"' }],
  ['empty body', { body: '' }], ['byte order mark', { body: '﻿{}' }], ['invalid UTF-8', { body: Buffer.from([0x22, 0xff, 0x22]) }],
  ['truncated body', { truncated: true }], ['oversized body', { body: ' '.repeat(MAX_GRAPH_ROOM_RESPONSE_BYTES - 1) + '{}' }],
] as readonly (readonly [string, Reply])[]) test(`refuses Graph reply without retry or details: ${name}`, async () => {
  const f = fixture(() => reply);
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.deepEqual(f.calls.map(call => call.url), [chatUrl]);
  assert.equal(f.calls[0]!.outgoing.destroyed, true);
  await f.reader.close();
});

test('accepts a complete body at the size limit', async () => {
  const f = fixture(() => ({ headers: { 'content-encoding': 'identity' }, body: '{}'.padEnd(MAX_GRAPH_ROOM_RESPONSE_BYTES) }));
  assert.deepEqual(await f.reader.getJson(read()), {});
  await f.reader.close();
});

test('refuses every other URL before acquiring access', async () => {
  const f = fixture();
  for (const url of [
    '', 'https://graph.microsoft.com/v1.0/chats', `${chatUrl}/`, `${chatUrl}?$select=id`, `${chatUrl}#synthetic`, `${chatUrl}/messages`,
    `${membersUrl}?$skiptoken=synthetic`, `${chatUrl}/installedApps`, `${appsUrl}&$top=1`, `${chatUrl}/../19%3Aother%40thread.v2`,
    chatUrl.replace('%3A', ':'), chatUrl.replace('synthetic-group', 'synthetic-other'), chatUrl.replace('v1.0', 'beta'),
    chatUrl.replace('https:', 'http:'), chatUrl.replace('graph.microsoft.com', 'graph.microsoft.com:443'),
    chatUrl.replace('graph.microsoft.com', 'graph.microsoft.us'), chatUrl.replace('graph.microsoft.com', 'microsoftgraph.chinacloudapi.cn'),
    chatUrl.replace('graph.microsoft.com', 'graph.microsoft.com.private.invalid'), chatUrl.replace('https://', 'https://user@'),
  ]) await assert.rejects(f.reader.getJson(read(url)), unavailable);
  assert.equal(f.contexts.length, 0);
  assert.equal(f.calls.length, 0);
  await f.reader.close();
});

test('refuses unsuitable requests before acquiring access', async () => {
  const f = fixture();
  for (const input of [
    null, undefined, {}, { url: chatUrl }, { url: chatUrl, signal: {} }, { url: new URL(chatUrl), signal: new AbortController().signal },
    { url: chatUrl, signal: Object.create(AbortSignal.prototype) }, { ...read(), method: 'POST' }, read(chatUrl, AbortSignal.abort()),
  ]) await assert.rejects(f.reader.getJson(input as unknown as GraphJsonRequest), unavailable);
  assert.equal(f.contexts.length, 0);
  await f.reader.close();
});

test('refuses unsuitable options', () => {
  const { identity } = identityMock();
  for (const options of [
    null, {}, { conversationId }, { identity }, { conversationId, identity: null }, { conversationId, identity: { token: identity.token } },
    { conversationId, identity, synthetic: true }, { conversationId: '19:meeting_synthetic@thread.v2', identity },
    { conversationId: '19:synthetic@thread.tacv2', identity }, { conversationId: `${conversationId}/members`, identity },
    { conversationId: `${conversationId}\n`, identity },
  ]) assert.throws(() => createGraphRoomReader(options as unknown as GraphRoomReaderOptions), ConfigurationError);
  for (const dependencies of [null, { request: {} }, { synthetic: true }]) {
    assert.throws(() => createGraphRoomReader({ conversationId, identity }, dependencies as unknown as GraphRoomReaderDependencies), ConfigurationError);
  }
});

for (const [name, token] of [
  ['failure', () => { throw new Error('private-sentinel'); }], ['missing', () => undefined], ['empty', () => ''],
  ['header injection', () => 'synthetic\r\nx-synthetic: true'], ['oversized', () => 'x'.repeat(8193)],
] as readonly (readonly [string, () => unknown])[]) test(`refuses injected access without contacting Graph: ${name}`, async () => {
  const f = fixture(roomReply, token);
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.equal(f.calls.length, 0);
  await f.reader.close();
});

test('hides transport failures', async () => {
  const f = fixture(() => { throw new Error('private-sentinel'); });
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.equal(f.calls.length, 1);
  await f.reader.close();
  const { identity } = identityMock();
  const request = (() => { throw new Error('private-sentinel'); }) as unknown as typeof https.request;
  const reader = createGraphRoomReader({ conversationId, identity }, { request });
  await assert.rejects(reader.getJson(read()), unavailable);
  await reader.close();
});

test('refuses disabled TLS verification before acquiring access', async t => {
  const f = fixture();
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.equal(f.contexts.length, 0);
});

test('cancellation settles only after the socket closes', async () => {
  const held = gate();
  const f = fixture(async url => { await held.opened; return roomReply(url); }, undefined, true);
  const controller = new AbortController();
  let settled = false;
  const pending = assert.rejects(f.reader.getJson(read(chatUrl, controller.signal)), unavailable).then(() => { settled = true; });
  await turns();
  assert.equal(f.calls.length, 1);
  controller.abort();
  held.open();
  await turns();
  assert.equal(f.calls[0]!.outgoing.destroyed, true);
  assert.equal(settled, false);
  f.calls[0]!.outgoing.socket.emit('close');
  await pending;
  await f.reader.close();
});

test('cancellation during access acquisition never contacts Graph', async () => {
  const held = gate();
  const f = fixture(roomReply, async () => { await held.opened; return 'synthetic-graph'; });
  const controller = new AbortController();
  const pending = assert.rejects(f.reader.getJson(read(chatUrl, controller.signal)), unavailable);
  controller.abort();
  held.open();
  await pending;
  assert.equal(f.calls.length, 0);
  await f.reader.close();
});

test('a held read ends at the room deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = gate();
  const f = fixture(async url => { await held.opened; return roomReply(url); });
  const controller = new AbortController();
  const started = performance.now();
  const pending = assert.rejects(f.reader.getJson(read(chatUrl, controller.signal)), unavailable);
  const deadline = f.contexts[0]!.deadline;
  assert.equal(deadline >= started + ROOM_CHECK_TIMEOUT_MS && deadline <= performance.now() + ROOM_CHECK_TIMEOUT_MS, true);
  assert.equal(f.contexts[0]!.signal.aborted, false);
  await turns();
  assert.equal(f.calls[0]!.outgoing.destroyed, false);
  t.mock.timers.tick(ROOM_CHECK_TIMEOUT_MS);
  assert.equal(f.contexts[0]!.signal.aborted, true);
  assert.equal(controller.signal.aborted, false);
  assert.equal(f.calls[0]!.outgoing.destroyed, true);
  await pending;
  held.open();
  await f.reader.close();
});

for (const action of ['cancel', 'deadline', 'close'] as const) test(`pending access acquisition receives the cancelled signal: ${action}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(roomReply, ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('private-sentinel')), { once: true });
  }));
  const controller = new AbortController();
  const pending = assert.rejects(f.reader.getJson(read(chatUrl, controller.signal)), unavailable);
  await turns();
  assert.equal(f.contexts[0]!.signal.aborted, false);
  if (action === 'cancel') controller.abort();
  if (action === 'deadline') t.mock.timers.tick(ROOM_CHECK_TIMEOUT_MS);
  const closing = action === 'close' ? f.reader.close() : undefined;
  assert.equal(f.contexts[0]!.signal.aborted, true);
  await pending;
  await closing;
  assert.equal(f.calls.length, 0);
  await f.reader.close();
  assert.equal(f.closes(), 1);
});

test('close ends an acquisition that only its identity can cancel', async () => {
  const held = gate();
  const f = fixture(roomReply, async () => { await held.opened; return 'synthetic-graph'; }, false, held.open);
  const pending = assert.rejects(f.reader.getJson(read()), unavailable);
  await turns();
  await f.reader.close();
  await pending;
  assert.equal(f.closes(), 1);
  assert.equal(f.calls.length, 0);
});

test('close waits for an acquisition that outlasts its identity', async () => {
  const held = gate();
  const f = fixture(roomReply, async () => { await held.opened; return 'synthetic-graph'; });
  const pending = assert.rejects(f.reader.getJson(read()), unavailable);
  let closed = false;
  const closing = f.reader.close().then(() => { closed = true; });
  await turns();
  assert.equal(f.closes(), 1);
  assert.equal(closed, false);
  held.open();
  await pending;
  await closing;
  assert.equal(f.calls.length, 0);
});

test('close reports an identity failure only after acquisitions drain', async () => {
  const held = gate();
  const f = fixture(roomReply, async () => { await held.opened; return 'synthetic-graph'; }, false, () => { throw new Error('synthetic close failure'); });
  const pending = assert.rejects(f.reader.getJson(read()), unavailable);
  let closed = false;
  const closing = assert.rejects(f.reader.close(), { message: 'synthetic close failure' }).then(() => { closed = true; });
  await turns();
  assert.equal(f.closes(), 1);
  assert.equal(closed, false);
  held.open();
  await pending;
  await closing;
  assert.equal(f.calls.length, 0);
});

test('close drains sockets before ending a pending acquisition through its identity', async () => {
  const held = gate();
  const tokens = [Promise.resolve(), held.opened];
  const f = fixture(async url => { await held.opened; return roomReply(url); },
    async () => { await tokens.shift(); return 'synthetic-graph'; }, true, held.open);
  const pending = [chatUrl, membersUrl].map(url => assert.rejects(f.reader.getJson(read(url)), unavailable));
  await turns();
  assert.deepEqual(f.calls.map(call => call.url), [chatUrl]);
  const closing = f.reader.close();
  assert.equal(f.contexts[1]!.signal.aborted, true);
  await turns();
  assert.equal(f.closes(), 0);
  f.calls[0]!.outgoing.socket.emit('close');
  await Promise.all(pending);
  await closing;
  assert.equal(f.closes(), 1);
  assert.equal(f.calls.length, 1);
});

test('close cancels reads and drains them before closing access', async () => {
  const held = gate();
  const f = fixture(async url => { await held.opened; return roomReply(url); }, undefined, true);
  const pending = assert.rejects(f.reader.getJson(read()), unavailable);
  await turns();
  const closing = f.reader.close();
  assert.equal(f.reader.close(), closing);
  await turns();
  assert.equal(f.calls[0]!.outgoing.destroyed, true);
  assert.equal(f.closes(), 0);
  f.calls[0]!.outgoing.socket.emit('close');
  await pending;
  await closing;
  assert.equal(f.closes(), 1);
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.equal(f.contexts.length, 1);
  held.open();
});

test('bounds concurrent reads until held work drains', async () => {
  const capacity = MAX_ROOM_READS * pinnedUrls.length;
  const held = gate();
  const f = fixture(async url => { await held.opened; return roomReply(url); });
  const pending = Array.from({ length: capacity }, () => f.reader.getJson(read()));
  await turns();
  assert.equal(f.calls.length, capacity);
  await assert.rejects(f.reader.getJson(read()), unavailable);
  assert.equal(f.contexts.length, capacity);
  held.open();
  const values = await Promise.all(pending);
  assert.equal(new Set(values).size, capacity);
  await f.reader.getJson(read());
  await f.reader.close();
});

test('a full read budget stays within the Graph identity capacity', async t => {
  acaEnvironment(t);
  const held = gate();
  const resource = 'https://graph.microsoft.com/';
  const local = await identityFixture(t, async (_req, res) => {
    await held.opened;
    res.end(JSON.stringify({ access_token: 'synthetic-graph', token_type: 'Bearer', resource, expires_on: Math.floor(Date.now() / 1000) + 3600 }));
  });
  const native = transport(roomReply);
  const identity = createGraphIdentity(userId, { request: local.request });
  const reader = createGraphRoomReader({ conversationId, identity }, { request: native.request });
  const readAudience = createGraphRoomAudience({ tenantId, conversationId, getJson: reader.getJson });
  const room = createCheckedRoom({ tenantId, conversationId, userIds: [userId], appIds: [botApp], readAudience });
  const pending = Promise.all(Array.from({ length: MAX_ROOM_READS }, () => room.check(userId)));
  try {
    await turns();
    assert.equal(local.stats.calls, MAX_ROOM_READS);
    assert.equal(native.calls.length, 0);
    held.open();
    assert.deepEqual(await pending, Array(MAX_ROOM_READS).fill('allow'));
    assert.equal(local.stats.calls, MAX_ROOM_READS);
    assert.equal(native.calls.length, MAX_ROOM_READS * pinnedUrls.length);
  } finally {
    held.open();
    await reader.close();
  }
  local.drained();
});
