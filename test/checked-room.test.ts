import assert from 'node:assert/strict';
import test from 'node:test';
import { createCheckedRoom, isCheckedRoom, MAX_ROOM_IDENTITIES, MAX_ROOM_READS, observeRoomAudience, ROOM_CHECK_TIMEOUT_MS } from '../src/checked-room.js';
import type { CheckedRoomOptions, ReadRoomAudience, RoomAudience, RoomAudienceRequest, RoomObservation } from '../src/checked-room.js';
import { ConfigurationError } from '../src/ingress/config.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const alice = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const bob = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const appId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const conversationId = '19:synthetic-checked-group';

function audience(): RoomAudience {
  return { complete: true, tenantId, conversationId, conversationType: 'groupChat', userIds: [alice, bob], appIds: [appId] };
}

function options(readAudience: ReadRoomAudience = async () => audience()): CheckedRoomOptions {
  return { tenantId, conversationId, userIds: [alice, bob], appIds: [appId], readAudience };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function guids(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`);
}

test('allows a pinned sender only for the exact complete audience and scopes each read', async () => {
  const requests: RoomAudienceRequest[] = [];
  const room = createCheckedRoom(options(async request => {
    requests.push(request);
    assert.equal(request.signal.aborted, false);
    return { ...audience(), userIds: [bob, alice] };
  }));
  assert.equal(room.tenantId, tenantId);
  assert.equal(room.conversationId, conversationId);
  const started = performance.now();
  assert.equal(await room.check(alice), 'allow');
  assert.equal(await room.check(bob, new AbortController().signal), 'allow');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(Object.isFrozen(request), true);
    assert.equal(request.tenantId, tenantId);
    assert.equal(request.conversationId, conversationId);
    assert.ok(request.deadline > started && request.deadline <= performance.now() + ROOM_CHECK_TIMEOUT_MS);
  }
});

test('refuses unlisted and malformed senders without reading the audience', async () => {
  let reads = 0;
  const room = createCheckedRoom(options(async () => { reads++; return audience(); }));
  for (const sender of [otherId, appId, '', '*', ` ${alice}`, `${alice}\n`, undefined, null, {}, [alice]]) {
    assert.equal(room.allowsSender(sender as string), false);
    assert.equal(await room.check(sender as string), 'deny');
  }
  assert.equal(room.allowsSender(alice), true);
  assert.equal(reads, 0);
});

test('treats user and tenant GUID case as equal but keeps configured scope and other identities exact', async () => {
  const room = createCheckedRoom({ ...options(async () => ({ ...audience(), userIds: [alice, bob.toUpperCase()] })), userIds: [alice.toUpperCase(), bob] });
  assert.equal(room.allowsSender(alice), true);
  assert.equal(await room.check(alice), 'allow');
  const tenant = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const upper = createCheckedRoom({ ...options(async () => ({ ...audience(), tenantId: tenant })), tenantId: tenant.toUpperCase() });
  assert.equal(upper.tenantId, tenant.toUpperCase());
  assert.equal(await upper.check(alice), 'allow');
  for (const changed of [{ conversationId: conversationId.toUpperCase() }, { appIds: [appId.toUpperCase()] }]) {
    assert.equal(await createCheckedRoom(options(async () => ({ ...audience(), ...changed }))).check(alice), 'deny');
  }
});

test('denies every changed, partial, extended or malformed audience', async () => {
  const sparse = new Array<string>(2);
  sparse[0] = alice;
  const accessorItem = [alice, bob];
  Object.defineProperty(accessorItem, 1, { enumerable: true, get: () => bob });
  const accessorField = audience();
  Object.defineProperty(accessorField, 'userIds', { enumerable: true, get: () => [alice, bob] });
  const missing = (field: string): unknown => Object.fromEntries(Object.entries(audience()).filter(([key]) => key !== field));
  const cases: [string, unknown][] = [
    ['added person', { ...audience(), userIds: [alice, bob, otherId] }],
    ['removed person', { ...audience(), userIds: [alice] }],
    ['replaced person', { ...audience(), userIds: [alice, otherId] }],
    ['added app', { ...audience(), appIds: [appId, otherId] }],
    ['replaced app', { ...audience(), appIds: [otherId] }],
    ['no people', { ...audience(), userIds: [] }],
    ['no apps', { ...audience(), appIds: [] }],
    ['duplicate person', { ...audience(), userIds: [alice, alice] }],
    ['duplicate person by case', { ...audience(), userIds: [alice, alice.toUpperCase()] }],
    ['duplicate app', { ...audience(), appIds: [appId, appId] }],
    ['unidentified person', { ...audience(), userIds: [alice, null] }],
    ['malformed person', { ...audience(), userIds: [alice, 'synthetic-person'] }],
    ['sparse people', { ...audience(), userIds: sparse }],
    ['accessor person', { ...audience(), userIds: accessorItem }],
    ['annotated people', { ...audience(), userIds: Object.assign([alice, bob], { nextLink: 'more' }) }],
    ['set of people', { ...audience(), userIds: new Set([alice, bob]) }],
    ['oversized people', { ...audience(), userIds: guids(MAX_ROOM_IDENTITIES + 1) }],
    ['another tenant', { ...audience(), tenantId: otherId }],
    ['another room', { ...audience(), conversationId: '19:synthetic-other-group' }],
    ['channel', { ...audience(), conversationType: 'channel' }],
    ['personal chat', { ...audience(), conversationType: 'personal' }],
    ['incomplete', { ...audience(), complete: false }],
    ['truthy completeness', { ...audience(), complete: 'true' }],
    ['continuation', { ...audience(), continuationToken: 'more' }],
    ['empty continuation', { ...audience(), continuationToken: '' }],
    ['undefined continuation', { ...audience(), continuationToken: undefined }],
    ['symbol field', { ...audience(), [Symbol('extra')]: true }],
    ['accessor field', accessorField],
    ['inherited fields', Object.create(audience())],
    ['array', [audience()]],
    ['undefined', undefined],
    ['null', null],
    ['text', JSON.stringify(audience())],
    ...Object.keys(audience()).map((field): [string, unknown] => [`missing ${field}`, missing(field)]),
  ];
  for (const [name, value] of cases) {
    const room = createCheckedRoom(options(async () => value as RoomAudience));
    assert.equal(await room.check(alice), 'deny', name);
  }
});

test('reads again for every decision and never reuses an earlier answer', async () => {
  let current: RoomAudience | undefined = audience();
  let reads = 0;
  const room = createCheckedRoom(options(async () => {
    reads++;
    if (!current) throw new Error('synthetic outage');
    return current;
  }));
  assert.equal(await room.check(alice), 'allow');
  current = { ...audience(), userIds: [alice, bob, otherId] };
  assert.equal(await room.check(alice), 'deny');
  current = undefined;
  assert.equal(await room.check(alice), 'retry');
  current = audience();
  assert.equal(await room.check(alice), 'allow');
  assert.equal(reads, 4);
});

test('retries reader failures without exposing them', async () => {
  const readers: ReadRoomAudience[] = [
    async () => { throw new Error('synthetic failure'); },
    () => { throw new Error('synthetic failure'); },
    () => Promise.reject(undefined),
  ];
  for (const reader of readers) assert.equal(await createCheckedRoom(options(reader)).check(alice), 'retry');
});

test('a contradicting observation denies however the read ends', async () => {
  const contradictions: RoomObservation[] = [
    { unsupported: true }, { userIds: [alice, bob, otherId] }, { userIds: [alice] }, { appIds: [otherId] }, { userIds: [alice, bob], appIds: [appId, otherId] },
  ];
  const endings: (() => Promise<RoomAudience>)[] = [
    async () => audience(),
    async () => { throw new Error('synthetic failure'); },
    () => new Promise(() => {}),
  ];
  for (const seen of contradictions) for (const end of endings) {
    let signal: AbortSignal | undefined;
    const room = createCheckedRoom(options(request => {
      signal = request.signal;
      observeRoomAudience(request.signal, seen);
      return end();
    }));
    assert.equal(await room.check(alice), 'deny');
    assert.equal(signal?.aborted, true);
  }
});

test('a matching, malformed or unrelated observation neither denies nor allows by itself', async () => {
  const observations: RoomObservation[] = [
    {}, { userIds: [bob, alice.toUpperCase()], appIds: [appId] }, { userIds: [] }, { userIds: [alice, 'synthetic-person'] },
  ];
  for (const seen of observations) {
    const room = createCheckedRoom(options(async ({ signal }) => {
      observeRoomAudience(signal, seen);
      throw new Error('synthetic failure');
    }));
    assert.equal(await room.check(alice), 'retry');
  }
  const room = createCheckedRoom(options(async () => {
    observeRoomAudience(new AbortController().signal, { unsupported: true });
    return audience();
  }));
  assert.equal(await room.check(alice), 'allow');
});

test('an observation applies only to the check that made it', async () => {
  const signals: AbortSignal[] = [];
  const room = createCheckedRoom(options(async ({ signal }) => {
    signals.push(signal);
    if (signals.length === 1) observeRoomAudience(signal, { unsupported: true });
    else observeRoomAudience(signals[0]!, { unsupported: true });
    return audience();
  }));
  assert.equal(await room.check(alice), 'deny');
  assert.equal(await room.check(alice), 'allow');
});

test('does not read for an aborted or foreign signal', async () => {
  let reads = 0;
  const room = createCheckedRoom(options(async () => { reads++; return audience(); }));
  assert.equal(await room.check(alice, AbortSignal.abort()), 'retry');
  assert.equal(await room.check(alice, { aborted: false } as AbortSignal), 'retry');
  assert.equal(reads, 0);
});

test('caller cancellation settles without the reader and a late answer cannot allow', async () => {
  const gate = deferred<RoomAudience>();
  let seen: AbortSignal | undefined;
  const room = createCheckedRoom(options(request => { seen = request.signal; return gate.promise; }));
  const caller = new AbortController();
  const pending = room.check(alice, caller.signal);
  assert.equal(seen?.aborted, false);
  gate.resolve(audience());
  caller.abort();
  assert.equal(await pending, 'retry');
  assert.equal(seen?.aborted, true);
});

test('the deadline settles a reader that ignores cancellation and its late failure stays handled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred<RoomAudience>();
  let seen: AbortSignal | undefined;
  const room = createCheckedRoom(options(request => { seen = request.signal; return gate.promise; }));
  const pending = room.check(alice);
  t.mock.timers.tick(ROOM_CHECK_TIMEOUT_MS - 1);
  assert.equal(seen?.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(await pending, 'retry');
  assert.equal(seen?.aborted, true);
  gate.reject(new Error('synthetic late failure'));
  await new Promise<void>(resolve => setImmediate(resolve));
});

test('an answer after the monotonic deadline or an invalid clock is not used', async t => {
  const now = performance.now.bind(performance);
  let clock = now;
  t.mock.method(performance, 'now', () => clock());
  for (const late of [() => now() + ROOM_CHECK_TIMEOUT_MS, () => NaN]) {
    clock = now;
    const room = createCheckedRoom(options(async () => { clock = late; return audience(); }));
    assert.equal(await room.check(alice), 'retry');
  }
});

test('bounds unsettled reads and frees capacity only when they actually settle', async () => {
  const gate = deferred<RoomAudience>();
  let reads = 0;
  const room = createCheckedRoom(options(() => { reads++; return gate.promise; }));
  const caller = new AbortController();
  const pending = Array.from({ length: MAX_ROOM_READS }, () => room.check(alice, caller.signal));
  caller.abort();
  assert.ok((await Promise.all(pending)).every(decision => decision === 'retry'));
  assert.equal(await room.check(alice), 'retry');
  assert.equal(reads, MAX_ROOM_READS);
  gate.resolve(audience());
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(await room.check(alice), 'allow');
  assert.equal(reads, MAX_ROOM_READS + 1);
});

test('snapshots its configuration', async () => {
  const userIds = [alice, bob];
  const appIds = [appId];
  const input = { ...options(), userIds, appIds };
  const room = createCheckedRoom(input);
  userIds.push(otherId);
  appIds.length = 0;
  input.conversationId = '19:synthetic-other-group';
  input.readAudience = async () => { throw new Error('synthetic replacement'); };
  assert.equal(room.allowsSender(otherId), false);
  assert.equal(room.conversationId, conversationId);
  assert.equal(await room.check(alice), 'allow');
});

test('rejects incomplete, ambiguous or unsupported configuration', () => {
  const invalid: unknown[] = [
    undefined, null, {}, [options()],
    { ...options(), tenantId: 'synthetic-tenant' },
    { ...options(), conversationId: '' },
    { ...options(), conversationId: ` ${conversationId}` },
    { ...options(), conversationId: `${conversationId};messageid=synthetic-root` },
    { ...options(), conversationId: 'x'.repeat(257) },
    { ...options(), userIds: [] },
    { ...options(), userIds: ['*'] },
    { ...options(), userIds: [alice, alice.toUpperCase()] },
    { ...options(), userIds: guids(MAX_ROOM_IDENTITIES + 1) },
    { ...options(), userIds: alice },
    { ...options(), appIds: [] },
    { ...options(), appIds: [appId, appId] },
    { ...options(), appIds: [''] },
    { ...options(), readAudience: undefined },
    { ...options(), readAudience: audience() },
    { ...options(), targets: [] },
  ];
  for (const input of invalid) assert.throws(() => createCheckedRoom(input as CheckedRoomOptions), ConfigurationError);
  assert.equal(isCheckedRoom(createCheckedRoom({ ...options(), userIds: guids(MAX_ROOM_IDENTITIES) })), true);
});

test('recognizes only rooms made by the factory', () => {
  const room = createCheckedRoom(options());
  assert.equal(isCheckedRoom(room), true);
  assert.equal(Object.isFrozen(room), true);
  for (const value of [{ ...room }, Object.create(room), new Proxy(room, {}), undefined, null, 'room', () => room]) {
    assert.equal(isCheckedRoom(value), false);
  }
});
