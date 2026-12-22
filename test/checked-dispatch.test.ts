import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeDeliveryJournal, openDeliveryJournal } from '../src/delivery/journal.js';
import type { ReplyRoute } from '../src/ingress/types.js';
import { createDeliveryDispatcher } from '../src/outbound/dispatcher.js';
import { createProviderSender } from '../src/outbound/sender.js';
import { startOutboundServer, startTargetOutboundServer } from '../src/outbound/server.js';
import type { DispatcherOptions, ProviderMessage, ProviderResult, ProviderSender } from '../src/outbound/types.js';
import type { DeliveryRequest } from '../src/protocol/types.js';
import { formatCheckedDelivery } from '../src/teams/format.js';
import { finalDelivery } from './fixtures/outgoing.js';
import { testRoom } from './support/checked.js';

const scope = { appId: '33333333-3333-4333-8333-333333333333', tenantId: finalDelivery.accountId };
const senderId = '22222222-2222-4222-8222-222222222222';
const otherSenderId = '44444444-4444-4444-8444-444444444444';
const conversationId = '19:synthetic-group@thread.v2';
const route: ReplyRoute = { serviceUrl: 'https://smba.trafficmanager.net/teams/', channelId: 'msteams', bot: { id: 'bot-fixture', role: 'bot' },
  conversation: { id: conversationId, conversationType: 'groupChat', tenantId: scope.tenantId }, requester: { id: senderId, displayName: 'Synthetic Person' } };
const stamp = { orkaReplyGate: 'checked-v1' };
const request: DeliveryRequest = { ...finalDelivery, contextId: conversationId, threadId: conversationId, metadata: stamp };
const delivered = { kind: 'delivered', providerMessageId: 'provider-fixture' } as const;
const success = { status: 'delivered', providerMessageId: 'provider-fixture' } as const;
const retryable = { status: 'retryableError', message: 'Delivery is temporarily unavailable.' } as const;
const rejected = { status: 'nonRetryableError', message: 'Delivery cannot be completed safely.' } as const;
type Decision = 'allow' | 'deny' | 'retry';

function another(id: string, changes: Partial<DeliveryRequest> = {}): DeliveryRequest {
  return { ...request, deliveryId: `delivery-${id}`, idempotencyId: `operation-${id}`, ...changes };
}

function fixture(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'checked-dispatch-')); const path = join(directory, 'delivery.sqlite');
  initializeDeliveryJournal(path, scope);
  let journal = openDeliveryJournal(path, scope);
  const dispatchers: ReturnType<typeof createDeliveryDispatcher>[] = [];
  const messages: ProviderMessage[] = []; const events: string[] = [];
  const state: { decision: Decision; checks: number; routes: number; onCheck?: () => void } = { decision: 'allow', checks: 0, routes: 0 };
  const room = testRoom(scope.tenantId, conversationId, senderId, () => {
    state.checks++; events.push('check'); state.onCheck?.(); return state.decision;
  });
  const stop = async () => { for (const dispatcher of dispatchers.splice(0)) await dispatcher.stop(); };
  t.after(async () => { await stop(); journal.close(); rmSync(directory, { recursive: true, force: true }); });
  return { room, state, messages, events,
    row(id: string) {
      const db = new DatabaseSync(path);
      try { return db.prepare('SELECT state FROM operations WHERE idempotency_id = ?').get(id)?.state; }
      finally { db.close(); }
    },
    async restart() { await stop(); journal.close(); journal = openDeliveryJournal(path, scope); },
    create(overrides: Partial<DispatcherOptions> = {}) {
      const dispatcher = createDeliveryDispatcher({ journal, scope, checkedRoom: room,
        getRoute: () => { state.routes++; return structuredClone(route); },
        serviceUrls: [route.serviceUrl], recipientIds: [route.bot.id],
        sender: { async send(_route, message) { events.push('send'); messages.push(message); return delivered; }, async stop() {} }, ...overrides });
      dispatchers.push(dispatcher); return dispatcher;
    } };
}

function results(...outcomes: ProviderResult[]): { sender: ProviderSender; sends: () => number } {
  let sends = 0;
  return { sends: () => sends, sender: { async send() { return outcomes[sends++] ?? { kind: 'unknown' }; }, async stop() {} } };
}

test('missing or different reply stamps never enter the journal, check the room or send', async t => {
  const f = fixture(t); const dispatcher = f.create();
  const { metadata: _metadata, ...unstamped } = request;
  for (const input of [unstamped, { ...request, metadata: {} }, ...['', 'true', 'checked-v2', 'CHECKED-V1'].map(value => ({ ...request, metadata: { orkaReplyGate: value } }))]) {
    assert.deepEqual(await dispatcher.deliver(input), rejected);
  }
  assert.equal(f.row(request.idempotencyId), undefined); assert.equal(f.state.checks, 0); assert.equal(f.state.routes, 0);
  assert.equal(f.messages.length, 0); assert.equal(dispatcher.healthy, true);
  assert.deepEqual(await dispatcher.deliver(request), success); assert.equal(f.messages.length, 1);
});

test('first and later replies are literal plain text and each one checks the room before sending', async t => {
  const f = fixture(t); const dispatcher = f.create();
  const text = '**literal** [label](target) _x_ `code`\n- item\tこんにちは';
  assert.deepEqual(await dispatcher.deliver({ ...request, text }), success);
  assert.deepEqual(f.messages, [{ type: 'message', text, textFormat: 'plain' }]);
  const checks = f.state.checks; assert.ok(checks > 0);
  assert.deepEqual(await dispatcher.deliver(another('second', { kind: 'error', text: 'This request could not be completed.' })), success);
  assert.ok(f.state.checks > checks); assert.equal(f.messages.length, 2);
  assert.deepEqual(f.messages[1], { type: 'message', text: 'This request could not be completed.', textFormat: 'plain' });
  assert.equal(f.events[0], 'check'); assert.equal(f.events.at(-2), 'check'); assert.equal(f.events.at(-1), 'send');
});

test('changed membership is refused permanently and stays refused after the room is restored', async t => {
  const f = fixture(t); const dispatcher = f.create();
  assert.deepEqual(await dispatcher.deliver(request), success);
  f.state.decision = 'deny';
  assert.deepEqual(await dispatcher.deliver(another('changed')), rejected); assert.equal(f.row('operation-changed'), 'rejected');
  f.state.decision = 'allow';
  assert.deepEqual(await dispatcher.deliver(another('changed', { deliveryId: 'changed-alias' })), rejected);
  assert.equal(f.messages.length, 1); assert.equal(dispatcher.healthy, true);
});

test('an unreadable audience is retried without sending, then checked again', async t => {
  const f = fixture(t); const dispatcher = f.create(); f.state.decision = 'retry';
  assert.deepEqual(await dispatcher.deliver(request), retryable); assert.equal(f.row(request.idempotencyId), 'ready'); assert.equal(f.messages.length, 0);
  const checks = f.state.checks; f.state.decision = 'allow';
  assert.deepEqual(await dispatcher.deliver(request), success); assert.ok(f.state.checks > checks); assert.equal(f.messages.length, 1);
});

test('membership changed between two attempts refuses the second attempt', async t => {
  const f = fixture(t); const provider = results({ kind: 'retryable' }, delivered); const dispatcher = f.create({ sender: provider.sender });
  assert.deepEqual(await dispatcher.deliver(request), retryable); assert.equal(provider.sends(), 1);
  f.state.decision = 'deny';
  assert.deepEqual(await dispatcher.deliver(request), rejected); assert.equal(provider.sends(), 1);
});

test('receipts replay after restart without a route, room check or send', async t => {
  const f = fixture(t); assert.deepEqual(await f.create().deliver(request), success);
  f.state.decision = 'deny'; await f.restart();
  const checks = f.state.checks; const routes = f.state.routes; const next = f.create();
  assert.deepEqual(await next.deliver({ ...request, deliveryId: 'restart-alias' }), success);
  assert.deepEqual(await next.deliver({ ...request, text: 'changed text' }), rejected);
  assert.equal(f.state.checks, checks); assert.equal(f.state.routes, routes); assert.equal(f.messages.length, 1);
});

test('an unknown send outcome is never repeated', async t => {
  const f = fixture(t); const provider = results({ kind: 'unknown' }, delivered); const dispatcher = f.create({ sender: provider.sender });
  assert.deepEqual(await dispatcher.deliver(request), rejected); const checks = f.state.checks;
  assert.deepEqual(await dispatcher.deliver({ ...request, deliveryId: 'unknown-alias' }), rejected);
  assert.equal(provider.sends(), 1); assert.equal(f.state.checks, checks); assert.equal(f.row(request.idempotencyId), 'unknown');
});

const { requester: _requester, ...personalBase } = route;
const personal = { ...personalBase, conversation: { ...route.conversation, conversationType: 'personal' } } as ReplyRoute;
const channel = { ...route, conversation: { ...route.conversation, conversationType: 'channel' }, threadId: conversationId } as ReplyRoute;
const { threadId: _thread, ...threadless } = request;
for (const [label, saved, input] of [
  ['missing route', undefined, request],
  ['malformed route', { serviceUrl: route.serviceUrl } as unknown as ReplyRoute, request],
  ['personal route', personal, request],
  ['channel route', channel, request],
  ['other conversation', { ...route, conversation: { ...route.conversation, id: '19:other-group@thread.v2' } } as ReplyRoute,
    { ...request, contextId: '19:other-group@thread.v2', threadId: '19:other-group@thread.v2' }],
  ['other tenant', { ...route, conversation: { ...route.conversation, tenantId: otherSenderId } } as ReplyRoute, request],
  ['other sender', { ...route, requester: { id: otherSenderId } } as ReplyRoute, request],
  ['missing thread', route, threadless],
  ['empty thread', route, { ...request, threadId: '' }],
  ['other thread', route, { ...request, threadId: '19:other-group@thread.v2' }],
  ['meeting metadata', route, { ...request, metadata: { ...stamp, 'meeting.version': '1', 'meeting.subject': 'Review',
    'meeting.durationMinutes': '30', 'meeting.attendees': 'everyone', 'meeting.agenda.0': 'Design' } }],
] as const satisfies readonly (readonly [string, ReplyRoute | undefined, DeliveryRequest])[]) test(`${label} is refused without a room check or send`, async t => {
  const f = fixture(t); const dispatcher = f.create({ getRoute: () => saved });
  assert.deepEqual(await dispatcher.deliver(input), rejected);
  assert.equal(f.row(request.idempotencyId), 'rejected'); assert.equal(f.state.checks, 0); assert.equal(f.messages.length, 0);
});

test('checked meeting messages are refused even when interim messages are enabled', async t => {
  const f = fixture(t); const dispatcher = f.create({ interimDelivery: true });
  assert.deepEqual(await dispatcher.deliver(another('progress', { kind: 'message', text: 'Working on it.' })), success);
  assert.deepEqual(await dispatcher.deliver(another('meeting', { kind: 'message', metadata: { ...stamp, 'meeting.version': '1', 'meeting.subject': 'Review',
    'meeting.durationMinutes': '30', 'meeting.attendees': 'everyone', 'meeting.agenda.0': 'Design' } })), rejected);
  assert.equal(f.messages.length, 1);
});

test('checked text is bounded in UTF-8 bytes and refuses hidden formatting', async t => {
  const f = fixture(t); const dispatcher = f.create();
  for (const [index, text] of ['a'.repeat(3000), '語'.repeat(1000), '👩‍💻 ok'].entries()) {
    assert.deepEqual(await dispatcher.deliver(another(`good-${index}`, { text })), success);
    assert.deepEqual(f.messages.at(-1), { type: 'message', text, textFormat: 'plain' });
  }
  const sent = f.messages.length; const checks = f.state.checks;
  for (const [index, text] of ['a'.repeat(3001), '語'.repeat(1000) + 'a', ' \n\t', 'a\rb', '‮abc', 'a b', 'a​b', '﻿abc'].entries()) {
    assert.throws(() => formatCheckedDelivery({ ...request, text }));
    assert.deepEqual(await dispatcher.deliver(another(`bad-${index}`, { text })), rejected);
  }
  assert.equal(f.messages.length, sent); assert.equal(f.state.checks, checks);
});

test('cancellation during the room check prevents the send', async t => {
  const f = fixture(t); const caller = new AbortController(); f.state.onCheck = () => caller.abort();
  const dispatcher = f.create();
  assert.deepEqual(await dispatcher.deliver(request, { signal: caller.signal }), retryable);
  assert.equal(f.messages.length, 0); assert.equal(f.row(request.idempotencyId), 'ready');
});

test('the room check follows storage authority and lost authority still prevents the send', async t => {
  const f = fixture(t); let allowed = true;
  const authority = { allowed: () => allowed, async revalidate() { f.events.push('authority'); return allowed; }, lost: new AbortController().signal };
  const dispatcher = f.create({ authority });
  assert.deepEqual(await dispatcher.deliver(request), success);
  assert.equal(f.events[0], 'authority'); assert.equal(f.events.at(-2), 'check'); assert.equal(f.events.at(-1), 'send');
  f.state.onCheck = () => { allowed = false; };
  assert.deepEqual(await dispatcher.deliver(another('lost')), retryable); assert.equal(f.messages.length, 1);
});

test('a room check that ages during token acquisition cannot authorize the provider request', async t => {
  const f = fixture(t); let posts = 0; let acquisitions = 0;
  const clock = t.mock.method(performance, 'now');
  const sender = createProviderSender(async () => {
    if (++acquisitions === 1) { const late = performance.now() + 2001; clock.mock.mockImplementation(() => late); }
    return randomBytes(24).toString('base64url');
  }, { post: async (_url, body) => {
    posts++; assert.deepEqual(JSON.parse(body.toString()), { type: 'message', text: request.text, textFormat: 'plain' });
    return { status: 201, data: Buffer.from('{"id":"provider-fixture"}') };
  } });
  const dispatcher = f.create({ sender });
  assert.deepEqual(await dispatcher.deliver(request), retryable); assert.equal(posts, 0); assert.equal(f.row(request.idempotencyId), 'ready');
  clock.mock.restore();
  assert.deepEqual(await dispatcher.deliver(request), success); assert.equal(posts, 1); assert.equal(acquisitions, 2);
});

test('unbranded or explicitly undefined rooms, another tenant and meeting drafts are refused at construction', t => {
  const f = fixture(t);
  const forged = { tenantId: scope.tenantId, conversationId, allowsSender: () => true, check: async () => 'allow' };
  for (const checkedRoom of [forged, true, null, undefined]) {
    assert.throws(() => f.create({ checkedRoom } as unknown as Partial<DispatcherOptions>), { message: 'Invalid ingress configuration' });
  }
  assert.throws(() => f.create({ checkedRoom: testRoom(otherSenderId, conversationId, senderId, () => 'allow') }), { message: 'Invalid ingress configuration' });
  assert.throws(() => f.create({ interimDelivery: true, meetingDrafts: true }), { message: 'Invalid ingress configuration' });
});

test('only a checked single-target dispatcher advertises a verified audience', async t => {
  const f = fixture(t); const checked = f.create();
  const { checkedRoom: _checkedRoom, ...plainOptions }: DispatcherOptions = { checkedRoom: f.room, scope, getRoute: () => route,
    journal: { begin: () => ({ kind: 'inFlight' }), settle: () => 'stale', close() {} }, serviceUrls: [route.serviceUrl],
    recipientIds: [route.bot.id], sender: { send: async () => delivered, stop: async () => {} } };
  const plain = createDeliveryDispatcher(plainOptions); t.after(() => plain.stop());
  assert.equal(checked.verifiedAudience, true); assert.equal(Object.hasOwn(plain, 'verifiedAudience'), false);
  for (const dispatcher of [checked, plain]) {
    const bearerToken = randomUUID(); const config = { host: '127.0.0.1', port: 0, bearerToken, verifiedAudience: true };
    const server = await startOutboundServer(config, dispatcher, scope, () => true); t.after(() => server.stop());
    const body = await (await fetch(`http://127.0.0.1:${server.port}/v1/capabilities`, { headers: { Authorization: `Bearer ${bearerToken}` } })).json() as { capabilities: Record<string, boolean> };
    assert.equal(body.capabilities.verifiedAudience, dispatcher === checked ? true : undefined);
    assert.equal(Object.hasOwn(body.capabilities, 'verifiedAudience'), dispatcher === checked);
  }
  const target = (prefix: string, dispatcher = checked) => ({ prefix, bearerToken: randomUUID(), dispatcher, scope });
  for (const targets of [[target('/targets/checked')], [target(''), target('/targets/plain', plain)]]) {
    await assert.rejects(startTargetOutboundServer({ host: '127.0.0.1', port: 0 }, targets, () => true).then(server => server.stop()),
      { message: 'Invalid ingress configuration' });
  }
});
