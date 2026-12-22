import { startCheckedHost } from '../src/checked-host.js';
import type { CheckedHostOptions } from '../src/checked-host.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CheckedRoom } from '../src/checked-room.js';
import { initializeDeliveryJournal } from '../src/delivery/journal.js';
import { createOrkaClient } from '../src/ingress/client.js';
import { ConfigurationError } from '../src/ingress/config.js';
import type { ServeConfig } from '../src/ingress/config.js';
import { StartupFailure, startIngressRuntime } from '../src/ingress/main.js';
import type { IngressRuntime } from '../src/ingress/main.js';
import { relayOne } from '../src/ingress/relay.js';
import { prepareReceiver, startReceiver } from '../src/ingress/server.js';
import type { AdmissionSink, ReceiverOutbound } from '../src/ingress/server.js';
import { createIngressPort, initializeIngressStore, openIngressStore } from '../src/ingress/store.js';
import type { ForwardRetry, IngressPort, ReplyRoute } from '../src/ingress/types.js';
import type { ProviderPost } from '../src/outbound/sender.js';
import type { EventEnvelope } from '../src/protocol/types.js';
import { startRegistryRuntime } from '../src/registry/runtime.js';
import { expectedEvent } from './fixtures/incoming.js';
import { finalDelivery } from './fixtures/outgoing.js';
import { testRoom } from './support/checked.js';
import { activity, authFixture, post, receiverConfig, recipientId, scope, serviceUrl, tenantId } from './support/ingress-auth.js';
import { httpsFixture } from './support/ingress-https.js';
import { registryInput } from './support/registry.js';

type Decision = 'allow' | 'deny' | 'retry';
const conversationId = '19:checked-fixture@thread.v2';
const senderId = '33333333-3333-4333-8333-333333333333';
const otherSender = '44444444-4444-4444-8444-444444444444';
const otherTenant = '55555555-5555-4555-8555-555555555555';
const receipt = { status: 'accepted', eventId: 'checked-origin', state: 'Queued' };
const event = { ...expectedEvent, contextId: conversationId, sender: { id: senderId, displayName: 'Example Person' } } satisfies EventEnvelope;
const route: ReplyRoute = { serviceUrl, channelId: 'msteams', bot: { id: recipientId, role: 'bot' },
  conversation: { id: conversationId, conversationType: 'groupChat', tenantId }, requester: { ...event.sender } };

function controlledRoom(tenant = tenantId) {
  const state = { decision: 'allow' as Decision, broken: false, checks: 0 };
  const room = testRoom(tenant, conversationId, senderId, () => {
    state.checks++;
    if (state.broken) throw new Error('synthetic roster failure');
    return state.decision;
  });
  return { room, state };
}
function groupActivity(id: string, patch: Record<string, unknown> = {}): Record<string, any> {
  const input = activity(); input.id = id; input.from.aadObjectId = senderId;
  input.conversation = { id: conversationId, conversationType: 'groupChat', tenantId, isGroup: true };
  input.text = '<at>Orka</at> shared question';
  input.entities = [{ type: 'mention', mentioned: { id: recipientId }, text: '<at>Orka</at>' }];
  return { ...input, ...patch };
}
async function orkaFixture(t: TestContext) {
  const events: EventEnvelope[] = [];
  const server = await httpsFixture(t, async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    events.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(202); res.end(JSON.stringify(receipt));
  });
  return { ...server, events };
}
function storage(t: TestContext, baseUrl = scope.orkaBaseUrl, ca?: Buffer) {
  const directory = mkdtempSync(join(tmpdir(), 'teams-checked-')); let runtime: IngressRuntime | undefined;
  t.after(async () => { try { await runtime?.stop().catch(() => {}); } finally { rmSync(directory, { recursive: true, force: true }); } });
  const config: ServeConfig = { scope: { ...scope, orkaBaseUrl: baseUrl }, dbPath: join(directory, 'inbox.sqlite'), receiver: { ...receiverConfig },
    bearerToken: randomUUID(), policy: { maxPending: 1000, maxRecords: 100000, replayWindowMs: 86400000 },
    outbound: { dbPath: join(directory, 'delivery.sqlite'), bearerToken: randomUUID(), host: '127.0.0.1', port: 0 } };
  if (ca) { config.caFile = join(directory, 'ca.pem'); writeFileSync(config.caFile, ca, { mode: 0o600 }); }
  initializeIngressStore(config.dbPath, config.scope);
  initializeDeliveryJournal(config.outbound!.dbPath, { appId: scope.appId, tenantId });
  return { config, own(value: IngressRuntime) { runtime = value; return value; } };
}
function inbox(t: TestContext, baseUrl: string) {
  const directory = mkdtempSync(join(tmpdir(), 'teams-checked-relay-')); const path = join(directory, 'inbox.sqlite');
  const target = { ...scope, orkaBaseUrl: baseUrl }; let now = 1000; initializeIngressStore(path, target);
  const store = openIngressStore(path, target, { now: () => now });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, port: createIngressPort(store), target, advance(ms: number) { now += ms; } };
}
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 4000;
  while (!condition()) { if (performance.now() >= deadline) throw new Error('fixture condition deadline'); await sleep(5); }
}

test('checked client projects the group as its thread and checks the audience again for every post', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom(); const original = JSON.stringify(event);
  const client = createOrkaClient({ ...scope, orkaBaseUrl: baseUrl }, { bearerToken: 'synthetic', ca, checkedRoom: room });
  assert.equal((await client.post(event)).kind, 'receipt');
  assert.deepEqual(events, [{ ...event, threadId: conversationId }]); assert.equal(JSON.stringify(event), original);
  const before = state.checks; assert.ok(before > 0);
  assert.equal((await client.post(event)).kind, 'receipt'); assert.ok(state.checks > before);
  state.decision = 'retry'; assert.deepEqual(await client.post(event), { kind: 'retry', reason: 'audience' });
  state.decision = 'deny'; assert.deepEqual(await client.post(event), { kind: 'blocked', reason: 'invalid-event' });
  state.broken = true; assert.notEqual((await client.post(event)).kind, 'receipt');
  assert.equal(events.length, 2);
});

test('an audience approval is single-use and bound to the exact event', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room } = controlledRoom();
  const client = createOrkaClient({ ...scope, orkaBaseUrl: baseUrl }, { bearerToken: 'synthetic', ca, checkedRoom: room });
  const refused = { kind: 'retry', reason: 'audience' };
  const approve = async () => {
    const approval = await client.prepare!(event);
    if (approval.kind !== 'ready') throw new Error('expected approval');
    return approval;
  };
  const approval = await approve();
  assert.equal((await client.post(event, undefined, approval)).kind, 'receipt');
  assert.deepEqual(await client.post(event, undefined, approval), refused);
  assert.deepEqual(await client.post({ ...event, text: 'changed' }, undefined, await approve()), refused);
  assert.deepEqual(await client.post(event, undefined, { kind: 'ready', gatewayGrantRef: '' }), refused);
  assert.equal(events.length, 1);
});

test('an audience approval expires two monotonic seconds after the check and cannot be reused', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom();
  const client = createOrkaClient({ ...scope, orkaBaseUrl: baseUrl }, { bearerToken: 'synthetic', ca, checkedRoom: room });
  const refused = { kind: 'retry', reason: 'audience' }; let now = 1000; t.mock.method(performance, 'now', () => now);
  const approve = async () => {
    const approval = await client.prepare!(event);
    if (approval.kind !== 'ready') throw new Error('expected approval');
    return approval;
  };
  const fresh = await approve(); now += 1999;
  assert.equal((await client.post(event, undefined, fresh)).kind, 'receipt'); assert.equal(events.length, 1);
  const stale = await approve(); const checks = state.checks; now += 2000;
  assert.deepEqual(await client.post(event, undefined, stale), refused);
  now -= 2000; assert.deepEqual(await client.post(event, undefined, stale), refused);
  assert.equal(state.checks, checks); assert.equal(events.length, 1);
  assert.equal((await client.post(event, undefined, await approve())).kind, 'receipt');
  assert.equal(state.checks, checks + 1); assert.equal(events.length, 2);
});

test('relay retries an approval that ages before handoff and checks the audience again', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom(); const f = inbox(t, baseUrl);
  const client = createOrkaClient(f.target, { bearerToken: 'synthetic', ca, checkedRoom: room });
  let now = 1000; let delay = 2000; t.mock.method(performance, 'now', () => now);
  const port: IngressPort = { ...f.port, async claimForForwarding() {
    const grant = await f.port.claimForForwarding();
    return grant && { claim: grant.claim, revalidate: () => { now += delay; return grant.revalidate(); }, take: () => grant.take(), retire: () => grant.retire() };
  } };
  const retries: ForwardRetry[] = []; const relay = () => relayOne(port, client, undefined, undefined, undefined, value => { retries.push({ ...value }); });
  f.store.admit(event, route); assert.equal(await relay(), true);
  assert.deepEqual(retries, [{ stage: 'post', reason: 'audience', attempt: 1, delayMs: 1000 }]);
  assert.equal(state.checks, 1); assert.equal(events.length, 0);
  f.advance(1000); delay = 0; assert.equal(await relay(), true);
  assert.equal(state.checks, 2); assert.equal(events.length, 1); assert.equal(retries.length, 1);
});

test('only a checked client treats an Orka 403 as terminal; other refusals stay retryable', async t => {
  let status = 403; let hits = 0;
  const { ca, baseUrl } = await httpsFixture(t, (_req, res) => { hits++; res.writeHead(status, { 'retry-after': '7' }); res.end(); });
  const options = { bearerToken: 'synthetic', ca }; const target = { ...scope, orkaBaseUrl: baseUrl };
  const checked = createOrkaClient(target, { ...options, checkedRoom: controlledRoom().room });
  assert.deepEqual(await checked.post(event), { kind: 'blocked', reason: 'invalid-event' });
  for (const client of [createOrkaClient(target, options), createOrkaClient(target, { ...options, delegatedGrant: async () => 'a'.repeat(64) })]) {
    assert.deepEqual(await client.post(event), { kind: 'retry', reason: 'http-403' });
  }
  assert.equal(hits, 3);
  for (status of [401, 404, 500]) assert.deepEqual(await checked.post(event), { kind: 'retry', reason: `http-${status}` });
  for (status of [429, 503]) assert.deepEqual(await checked.post(event), { kind: 'retry', reason: `http-${status}`, retryAfterMs: 7000 });
});

test('relay retries checked work while Orka is unavailable and quarantines it once Orka refuses it', async t => {
  let status = 503; let hits = 0; const { ca, baseUrl } = await httpsFixture(t, (_req, res) => { hits++; res.writeHead(status); res.end(); });
  const { room, state } = controlledRoom(); const f = inbox(t, baseUrl);
  const client = createOrkaClient(f.target, { bearerToken: 'synthetic', ca, checkedRoom: room });
  const retries: ForwardRetry[] = []; const relay = () => relayOne(f.port, client, undefined, undefined, undefined, value => { retries.push({ ...value }); });
  f.store.admit(event, route); assert.equal(await relay(), true);
  assert.deepEqual(retries, [{ stage: 'post', reason: 'http-503', attempt: 1, delayMs: 1000 }]);
  f.advance(1000); status = 403; assert.equal(await relay(), true); assert.equal(state.checks, 2);
  f.advance(60000); status = 202; assert.equal(await relay(), false);
  assert.equal(hits, 2); assert.equal(retries.length, 1); assert.equal(f.store.admit(event, route).kind, 'duplicate');
});

test('saved events outside the checked group are quarantined without an audience read; cancellation stays retryable', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom();
  const client = createOrkaClient({ ...scope, orkaBaseUrl: baseUrl }, { bearerToken: 'synthetic', ca, checkedRoom: room });
  for (const input of [expectedEvent, { ...event, contextId: '19:other' }, { ...event, threadId: 'root' },
    { ...event, accountId: otherTenant }, { ...event, sender: { id: otherSender } }] as EventEnvelope[]) {
    assert.deepEqual(await client.post(input), { kind: 'blocked', reason: 'invalid-event' });
  }
  const abort = new AbortController(); abort.abort();
  assert.deepEqual(await client.post(event, abort.signal), { kind: 'retry', reason: 'cancelled' });
  assert.equal(state.checks, 0); assert.equal(events.length, 0);
});

test('an unchecked client keeps group events unthreaded and has no preparation step', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t);
  const client = createOrkaClient({ ...scope, orkaBaseUrl: baseUrl }, { bearerToken: 'synthetic', ca });
  assert.equal(client.prepare, undefined); assert.equal((await client.post(event)).kind, 'receipt'); assert.deepEqual(events, [event]);
});

test('checked client refuses unbranded rooms, another tenant and delegated grants', () => {
  const { room } = controlledRoom(); const forged = { tenantId, conversationId, allowsSender: () => true, check: async () => 'allow' };
  for (const options of [{ checkedRoom: forged }, { checkedRoom: undefined }, { checkedRoom: controlledRoom(otherTenant).room },
    { checkedRoom: room, delegatedGrant: async () => 'a'.repeat(64) }]) {
    assert.throws(() => createOrkaClient(scope, { bearerToken: 'synthetic', ...options } as never));
  }
});

test('relay checks each forwarding attempt after admission and forwards only once the audience is confirmed', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom(); const f = inbox(t, baseUrl);
  const client = createOrkaClient(f.target, { bearerToken: 'synthetic', ca, checkedRoom: room });
  const retries: ForwardRetry[] = []; const relay = () => relayOne(f.port, client, undefined, undefined, undefined, value => { retries.push({ ...value }); });
  assert.equal(f.store.admit(event, route).kind, 'accepted'); state.decision = 'retry';
  assert.equal(await relay(), true); f.advance(1000); const first = state.checks;
  assert.equal(await relay(), true); assert.ok(state.checks > first); f.advance(2000);
  assert.deepEqual(retries, [{ stage: 'grant', reason: 'audience', attempt: 1, delayMs: 1000 }, { stage: 'grant', reason: 'audience', attempt: 2, delayMs: 2000 }]);
  assert.equal(events.length, 0); state.decision = 'allow';
  assert.equal(await relay(), true); assert.equal(await relay(), false);
  assert.deepEqual(events, [{ ...event, threadId: conversationId }]); assert.deepEqual(f.store.getRoute(event.replyTarget), route);
});

test('a changed audience quarantines admitted work even if the original audience later returns', async t => {
  const { ca, baseUrl, events } = await orkaFixture(t); const { room, state } = controlledRoom(); const f = inbox(t, baseUrl);
  const client = createOrkaClient(f.target, { bearerToken: 'synthetic', ca, checkedRoom: room });
  f.store.admit(event, route); state.decision = 'deny'; assert.equal(await relayOne(f.port, client), true);
  state.decision = 'allow'; f.advance(60000); assert.equal(await relayOne(f.port, client), false);
  assert.equal(events.length, 0); assert.equal(f.store.admit(event, route).kind, 'duplicate');
});

test('checked intake refuses other scopes and invokes, and fails closed without storing or poisoning the runtime', { timeout: 10000 }, async t => {
  const auth = await authFixture(t); const upstream = await orkaFixture(t); const { room, state } = controlledRoom();
  const f = storage(t, upstream.baseUrl, upstream.ca);
  const runtime = f.own(await startIngressRuntime(f.config, { ...auth.dependencies, checkedRoom: room }));
  const send = async (input: unknown) => (await post(runtime.port, auth.token(), input)).status;
  const from = { ...groupActivity('sender').from, aadObjectId: otherSender };
  for (const input of [activity(), groupActivity('other-group', { conversation: { id: '19:other', conversationType: 'groupChat', tenantId } }),
    groupActivity('channel', { conversation: { id: conversationId, conversationType: 'channel', tenantId } }), groupActivity('sender', { from }),
    groupActivity('card', { type: 'invoke', name: 'adaptiveCard/action' }), groupActivity('exchange', { type: 'invoke', name: 'signin/tokenExchange' })]) {
    assert.equal(await send(input), 403);
  }
  assert.equal(await send(groupActivity('unmentioned', { text: 'hello', entities: [] })), 200); assert.equal(state.checks, 0);
  state.decision = 'deny'; assert.equal(await send(groupActivity('refused')), 403);
  state.decision = 'retry'; assert.equal(await send(groupActivity('refused')), 503);
  state.broken = true; assert.ok([403, 503].includes(await send(groupActivity('refused')))); state.broken = false;
  await sleep(150); assert.equal(upstream.events.length, 0);
  state.decision = 'allow'; assert.equal(await send(groupActivity('accepted')), 200); await until(() => upstream.events.length === 1);
  assert.equal(await send(groupActivity('accepted')), 200); await sleep(150); assert.equal(upstream.events.length, 1);
  const saved = upstream.events[0]!; assert.equal(saved.threadId, conversationId); assert.equal(saved.contextId, conversationId);
  assert.equal(saved.sender.id, senderId); assert.equal(saved.metadata, undefined); await runtime.stop();
  const store = openIngressStore(f.config.dbPath, f.config.scope);
  try { assert.equal(store.claim(), undefined); assert.deepEqual(store.getRoute(saved.replyTarget!), route); } finally { store.close(); }
});

test('checked runtime wires the same room into delivery and replays its receipt without another send', { timeout: 10000 }, async t => {
  const auth = await authFixture(t); const upstream = await orkaFixture(t); const { room, state } = controlledRoom();
  const f = storage(t, upstream.baseUrl, upstream.ca); let sends = 0;
  const providerPost: ProviderPost = async url => {
    sends++; assert.equal(url, `${serviceUrl}v3/conversations/${encodeURIComponent(conversationId)}/activities`);
    return { status: 201, data: Buffer.from('{"id":"checked-receipt"}') };
  };
  const runtime = f.own(await startIngressRuntime(f.config, { ...auth.dependencies, botToken: () => 'synthetic-token', providerPost, checkedRoom: room }));
  assert.equal((await post(runtime.port, auth.token(), groupActivity('question'))).status, 200); await until(() => upstream.events.length === 1);
  const body = { ...finalDelivery, contextId: conversationId, threadId: conversationId, replyTarget: upstream.events[0]!.replyTarget!,
    originatingEventId: receipt.eventId, text: 'Two checks passed.', metadata: { orkaReplyGate: 'checked-v1' } };
  const deliver = async (patch: Record<string, unknown> = {}) => (await (await fetch(`http://127.0.0.1:${runtime.outboundPort}/v1/deliveries`, {
    method: 'POST', headers: { Authorization: `Bearer ${f.config.outbound!.bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...patch }) })).json()) as { status: string; providerMessageId?: string };
  const delivered = { status: 'delivered', providerMessageId: 'checked-receipt' };
  assert.deepEqual(await deliver(), delivered); assert.equal(sends, 1);
  state.decision = 'deny'; assert.deepEqual(await deliver({ deliveryId: 'checked-alias' }), delivered);
  assert.notEqual((await deliver({ deliveryId: 'fresh', idempotencyId: 'fresh' })).status, 'delivered'); assert.equal(sends, 1);
});

test('runtime refuses an incomplete checked configuration before opening storage', async t => {
  const { room } = controlledRoom(); const f = storage(t); let opens = 0;
  const openIngressStoreHook = () => { opens++; throw new Error('must not open'); };
  const { outbound, ...ingressOnly } = f.config; const forged = { tenantId, conversationId, allowsSender: () => true, check: async () => 'allow' };
  const meeting = { ...f.config, outbound: { ...outbound!, interimDelivery: true, meetingDrafts: true } };
  for (const [config, checkedRoom] of [[ingressOnly, room], [meeting, room], [f.config, controlledRoom(otherTenant).room],
    [f.config, forged], [f.config, undefined], [f.config, null]] as [ServeConfig, unknown][]) {
    await assert.rejects(startIngressRuntime(config, { openIngressStore: openIngressStoreHook, checkedRoom: checkedRoom as CheckedRoom }).then(f.own), ConfigurationError);
  }
  assert.equal(opens, 0);
});

test('receiver refuses multi-target, delegated and misplaced checked rooms before listening', async () => {
  const { room } = controlledRoom(); const sink: AdmissionSink = { scope, admit: () => ({ kind: 'full' }) };
  const outbound = { journal: {}, getRoute: () => undefined, checkedRoom: room } as unknown as ReceiverOutbound;
  assert.throws(() => prepareReceiver(receiverConfig, { checkedRoom: room } as never), ConfigurationError);
  await assert.rejects(startReceiver(receiverConfig, sink, {}, { targets: [{ ...outbound, id: 'primary' }] }), ConfigurationError);
  await assert.rejects(startReceiver(receiverConfig, sink, {}, { ...outbound, meetingDrafts: true }), ConfigurationError);
  for (const extra of [{ cardAction: async () => ({ status: 200, body: {} }) }, { exchange: async () => { throw new Error('must not exchange'); } },
    { bindControlSender: () => { throw new Error('must not bind'); } }, { browser: {} }]) {
    await assert.rejects(startReceiver(receiverConfig, { ...sink, ...extra } as unknown as AdmissionSink, {}, outbound), ConfigurationError);
  }
});

test('registry rejects an injected checked room before starting the runtime', async () => {
  const config = { ...registryInput(), groupPolicyFile: join(tmpdir(), 'fixture-policy.json') };
  const cancelled = AbortSignal.abort();
  await assert.rejects(startRegistryRuntime(config, {}, cancelled), { message: 'Registry startup cancelled' });
  await assert.rejects(startRegistryRuntime(config, { checkedRoom: controlledRoom().room }, cancelled), ConfigurationError);
});

test('checked host owns one reader and closes it on stop or failed startup', async t => {
  const auth = await authFixture(t);
  const f = storage(t);
  let closes = 0;
  let calls = 0;
  const options = () => ({
    conversationId, userIds: [senderId], appIds: ['fixture-app'],
    identity: {
      assertUsable() {},
      async token() { calls++; throw new Error('unavailable'); },
      async close() { closes++; },
    },
  });
  await assert.rejects(startCheckedHost(f.config, { ...options(), userIds: [] }, auth.dependencies), ConfigurationError);
  assert.equal(closes, 1);
  const runtime = f.own(await startCheckedHost(f.config, options(), auth.dependencies));
  assert.equal(calls, 0);
  assert.equal((await post(runtime.port, auth.token(), groupActivity('outage'))).status, 503);
  assert.ok(calls > 0);
  await runtime.stop();
  await runtime.done;
  assert.equal(closes, 2);
});

function hostIdentity(close: () => Promise<void> = async () => {}) {
  const calls: string[] = [];
  const identity = {
    assertUsable() { calls.push('assertUsable'); },
    async token() { calls.push('token'); return 'synthetic-graph'; },
    close() { calls.push('close'); return close(); },
  };
  return { identity, calls };
}
const hostOptions = (patch: Record<string, unknown>) =>
  ({ conversationId, userIds: [senderId], appIds: ['fixture-app'], ...patch }) as unknown as CheckedHostOptions;

test('checked host closes its identity once when startup fails before the reader exists', async t => {
  const f = storage(t);
  for (const invalid of [undefined, '', '19:meeting_fixture@thread.v2', '19:fixture@thread.tacv2', `${conversationId}\n`]) {
    let drained = false;
    const { identity, calls } = hostIdentity(async () => { await sleep(5); drained = true; });
    await assert.rejects(startCheckedHost(f.config, hostOptions({ conversationId: invalid, identity })), ConfigurationError);
    assert.deepEqual(calls, ['close']); assert.equal(drained, true);
  }
  const { identity, calls } = hostIdentity();
  await assert.rejects(startCheckedHost({ ...f.config, scope: undefined } as unknown as ServeConfig, hostOptions({ identity })));
  assert.deepEqual(calls, ['close']);
});

test('checked host never invokes a method on an invalid identity', async t => {
  const f = storage(t);
  for (const id of [conversationId, 'invalid']) {
    for (const identity of [undefined, null, 'identity', {}]) {
      await assert.rejects(startCheckedHost(f.config, hostOptions({ conversationId: id, identity })), ConfigurationError);
    }
    for (const method of ['assertUsable', 'token', 'close']) {
      const { identity, calls } = hostIdentity();
      await assert.rejects(startCheckedHost(f.config, hostOptions({ conversationId: id, identity: { ...identity, [method]: undefined } })), ConfigurationError);
      assert.deepEqual(calls, []);
    }
  }
});

test('checked host keeps the startup error when closing its identity fails', async t => {
  const f = storage(t);
  for (const close of [async () => { throw new Error('synthetic close failure'); }, () => { throw new Error('synthetic close failure'); }]) {
    for (const patch of [{ conversationId: 'invalid' }, { userIds: [] }]) {
      const { identity, calls } = hostIdentity(close);
      await assert.rejects(startCheckedHost(f.config, hostOptions({ ...patch, identity })), ConfigurationError);
      assert.deepEqual(calls, ['close']);
    }
    const { identity, calls } = hostIdentity(close);
    await assert.rejects(startCheckedHost(f.config, hostOptions({ identity }), {}, AbortSignal.abort()), (error: unknown) => {
      assert.ok(error instanceof StartupFailure);
      assert.equal(error.reason, 'cancelled'); assert.equal(error.cleanupFailed, true);
      return true;
    });
    assert.deepEqual(calls, ['close']);
  }
});
