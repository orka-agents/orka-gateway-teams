import assert from 'node:assert/strict';
import test from 'node:test';
import { createCheckedRoom } from '../src/checked-room.js';
import { createGraphRoomAudience } from '../src/graph-room-audience.js';
import type { GraphJsonRequest, GraphRoomAudienceOptions } from '../src/graph-room-audience.js';
import { ConfigurationError } from '../src/ingress/config.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenant = '22222222-2222-4222-8222-222222222222';
const conversationId = '19:synthetic-group@thread.v2';
const firstUser = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const secondUser = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const botApp = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const builtInApp = 'com.example.synthetic.tab';
const chatUrl = 'https://graph.microsoft.com/v1.0/chats/19%3Asynthetic-group%40thread.v2';
const membersUrl = `${chatUrl}/members`;
const appsUrl = `${chatUrl}/installedApps?$expand=teamsApp`;
const metadata = 'https://graph.microsoft.com/v1.0/$metadata#';
const unavailable = { name: 'Error', message: 'Graph room audience unavailable' };

type Fields = Record<string, unknown>;

function chat(extra: Fields = {}): Fields {
  return { '@odata.context': `${metadata}chats/$entity`, id: conversationId, tenantId, chatType: 'group', topic: null, onlineMeetingInfo: null, ...extra };
}
function member(userId: unknown, extra: Fields = {}): Fields {
  return { '@odata.type': '#microsoft.graph.aadUserConversationMember', id: `membership-${String(userId)}`, roles: ['owner'],
    displayName: 'Example Person', userId, tenantId, ...extra };
}
function installation(id: unknown, extra: Fields = {}): Fields {
  return { id: `installation-${String(id)}`, teamsApp: { id, displayName: 'Example App', distributionMethod: 'organization' }, ...extra };
}
function page(value: unknown, extra: Fields = {}): Fields {
  return { '@odata.context': `${metadata}Collection(synthetic)`, value, ...extra };
}
function replies(overrides: Record<string, () => unknown> = {}): Record<string, () => unknown> {
  return {
    [chatUrl]: () => chat(),
    [membersUrl]: () => page([member(firstUser), member(secondUser, { roles: [] })], { '@odata.count': 2 }),
    [appsUrl]: () => page([installation(botApp), installation(builtInApp)]),
    ...overrides,
  };
}
function fixture(overrides: Record<string, () => unknown> = {}) {
  const requests: GraphJsonRequest[] = [];
  const responses = replies(overrides);
  const read = createGraphRoomAudience({ tenantId, conversationId, getJson: async request => {
    requests.push(request);
    return responses[request.url]!();
  } });
  return { read, requests };
}
function request(extra: Fields = {}) {
  return { tenantId, conversationId, signal: new AbortController().signal, deadline: performance.now() + 4000, ...extra } as
    Parameters<ReturnType<typeof createGraphRoomAudience>>[0];
}

test('reads the exact chat, members and installed apps from fixed v1.0 URLs', async () => {
  const f = fixture();
  const audience = await f.read(request());
  assert.deepEqual(audience, { complete: true, tenantId, conversationId, conversationType: 'groupChat',
    userIds: [firstUser, secondUser], appIds: [botApp, builtInApp] });
  assert.equal(Object.isFrozen(audience) && Object.isFrozen(audience.userIds) && Object.isFrozen(audience.appIds), true);
  assert.deepEqual(f.requests.map(item => item.url).sort(), [chatUrl, appsUrl, membersUrl].sort());
  for (const item of f.requests) {
    assert.deepEqual(Object.keys(item), ['url', 'signal']);
    assert.equal(item.signal instanceof AbortSignal, true);
  }
});

test('normalizes Entra identities while preserving app identities', async () => {
  const f = fixture({
    [chatUrl]: () => chat({ tenantId: tenantId.toUpperCase() }),
    [membersUrl]: () => page([member(firstUser.toUpperCase())]),
    [appsUrl]: () => page([installation('Example.Synthetic.App')], { '@microsoft.graph.tips': 'synthetic' }),
  });
  const audience = await f.read(request());
  assert.deepEqual(audience.userIds, [firstUser]);
  assert.deepEqual(audience.appIds, ['Example.Synthetic.App']);
});

for (const [name, id] of [['named', builtInApp], ['GUID-shaped', botApp]] as const) {
  test(`keeps ${name} app identities that differ only by case distinct`, async () => {
    const appIds = [id, id.toUpperCase()];
    const f = fixture({ [appsUrl]: () => page(appIds.map(appId => installation(appId))) });
    assert.deepEqual((await f.read(request())).appIds, appIds);
    const options = { tenantId, conversationId, userIds: [firstUser, secondUser], readAudience: f.read };
    assert.equal(await createCheckedRoom({ ...options, appIds }).check(firstUser), 'allow');
    assert.equal(await createCheckedRoom({ ...options, appIds: [id] }).check(firstUser), 'deny');
  });
}

test('issues three new reads for sequential and concurrent audiences', async () => {
  const f = fixture();
  await f.read(request());
  await Promise.all([f.read(request()), f.read(request())]);
  assert.equal(f.requests.length, 9);
});

test('refuses a response object reused by the host', async () => {
  const cached = chat();
  const f = fixture({ [chatUrl]: () => cached });
  await f.read(request());
  await assert.rejects(f.read(request()), unavailable);
});

test('a checked room allows the exact audience and denies a changed one', async () => {
  let members = [firstUser, secondUser];
  let apps = [botApp];
  const f = fixture({
    [membersUrl]: () => page(members.map(id => member(id))),
    [appsUrl]: () => page(apps.map(id => installation(id))),
  });
  const room = createCheckedRoom({ tenantId, conversationId, userIds: [firstUser, secondUser], appIds: [botApp], readAudience: f.read });
  assert.equal(await room.check(firstUser), 'allow');
  members = [firstUser, secondUser, otherTenant];
  assert.equal(await room.check(firstUser), 'deny');
  members = [firstUser];
  assert.equal(await room.check(firstUser), 'deny');
  members = [firstUser, secondUser];
  apps = [botApp, builtInApp];
  assert.equal(await room.check(firstUser), 'deny');
  apps = [botApp];
  assert.equal(await room.check(firstUser), 'allow');
});

function checkedFixture(overrides: Record<string, () => unknown> = {}) {
  const f = fixture(overrides);
  const room = createCheckedRoom({ tenantId, conversationId, userIds: [firstUser, secondUser], appIds: [botApp, builtInApp], readAudience: f.read });
  return { room, requests: f.requests };
}
const members = (extra: Fields = {}, envelope: Fields = {}) => () => page([member(firstUser), member(secondUser, extra)], envelope);
const apps = (extra: Fields = {}, envelope: Fields = {}) => () => page([installation(botApp), installation(builtInApp, extra)], envelope);
const outage = () => { throw new Error('private-sentinel'); };
const later = (reply: () => unknown) => () => new Promise(resolve => { setImmediate(() => resolve(reply())); });

for (const [name, url, reply] of [
  ['guest role', membersUrl, members({ roles: ['guest'] })],
  ['guest among roles', membersUrl, members({ roles: ['owner', 'guest'] })],
  ['anonymous guest', membersUrl, members({ '@odata.type': '#microsoft.graph.anonymousGuestConversationMember', userId: null, tenantId: null })],
  ['personal account', membersUrl, members({ '@odata.type': '#microsoft.graph.microsoftAccountUserConversationMember', tenantId: undefined })],
  ['communication service', membersUrl, members({ '@odata.type': '#microsoft.graph.azureCommunicationServicesUserConversationMember' })],
  ['foreign member', membersUrl, members({ tenantId: otherTenant })],
  ['guest beside a malformed member', membersUrl, () => page([null, member(secondUser, { roles: ['guest'] })])],
  ['second member page', membersUrl, members({}, { '@odata.nextLink': `${membersUrl}?$skiptoken=synthetic` })],
  ['more members than any pinned list', membersUrl, () => page(Array.from({ length: 101 }, (_, index) =>
    member(`aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`)))],
  ['foreign chat tenant', chatUrl, () => chat({ tenantId: otherTenant })],
  ['replaced app', appsUrl, () => page([installation(botApp), installation('com.example.synthetic.other')])],
  ['removed apps', appsUrl, () => page([], { '@odata.count': 0 })],
  ['unsupported installation', appsUrl, apps({ '@odata.type': '#microsoft.graph.userScopeTeamsAppInstallation' })],
  ['second app page', appsUrl, apps({}, { '@odata.nextLink': `${appsUrl}&$skiptoken=synthetic` })],
] as const) test(`a checked room permanently denies: ${name}`, async () => {
  const f = checkedFixture({ [url]: reply });
  assert.equal(await f.room.check(firstUser), 'deny');
  assert.equal(f.requests.length, 3);
  for (const other of [chatUrl, membersUrl, appsUrl].filter(item => item !== url)) {
    assert.equal(await checkedFixture({ [url]: reply, [other]: outage }).room.check(firstUser), 'deny');
    assert.equal(await checkedFixture({ [url]: later(reply), [other]: outage }).room.check(firstUser), 'deny');
    assert.equal(await checkedFixture({ [url]: reply, [other]: () => new Promise(() => {}) }).room.check(firstUser), 'deny');
  }
});

for (const [name, url, reply] of [
  ['chat outage', chatUrl, outage], ['member outage', membersUrl, outage], ['app outage', appsUrl, outage],
  ['chat error body', chatUrl, () => ({ error: { code: 'serviceNotAvailable' } })],
  ['member error beside a guest', membersUrl, members({ roles: ['guest'] }, { error: { code: 'serviceNotAvailable' } })],
  ['error beside a next link', membersUrl, members({}, { '@odata.nextLink': `${membersUrl}?$skiptoken=synthetic`, error: null })],
  ['foreign tenant on another chat', chatUrl, () => chat({ id: '19:synthetic-other@thread.v2', tenantId: otherTenant })],
  ['missing chat tenant', chatUrl, () => chat({ tenantId: undefined })],
  ['missing roster', membersUrl, () => undefined], ['null roster', membersUrl, () => page(null)], ['empty roster', membersUrl, () => page([])],
  ['next link without a roster', membersUrl, () => page(undefined, { '@odata.nextLink': `${membersUrl}?$skiptoken=synthetic` })],
  ['null next link', membersUrl, members({}, { '@odata.nextLink': null })],
  ['guest without Graph context', membersUrl, members({ roles: ['guest'] }, { '@odata.context': undefined })],
  ['departed guest', membersUrl, members({ roles: ['guest'], '@removed': { reason: 'deleted' } })],
  ['missing member type', membersUrl, members({ '@odata.type': undefined })],
  ['base member type', membersUrl, members({ '@odata.type': '#microsoft.graph.conversationMember' })],
  ['missing member tenant', membersUrl, members({ tenantId: undefined })],
  ['malformed member tenant', membersUrl, members({ tenantId: 'synthetic' })],
  ['missing roles', membersUrl, members({ roles: undefined })], ['malformed user', membersUrl, members({ userId: '29:synthetic' })],
  ['missing apps', appsUrl, () => undefined], ['contradictory empty apps', appsUrl, () => page([], { '@odata.count': 1 })],
  ['unexpanded app', appsUrl, apps({ teamsApp: undefined })],
] as const) test(`a checked room retries without allowing: ${name}`, async () => {
  assert.equal(await checkedFixture({ [url]: reply }).room.check(firstUser), 'retry');
});

test('a known guest denies the waiting turn before a later check can allow', async () => {
  let reply: () => unknown = members({ roles: ['guest'] });
  const f = checkedFixture({ [membersUrl]: () => reply() });
  assert.equal(await f.room.check(firstUser), 'deny');
  reply = outage;
  assert.equal(await f.room.check(firstUser), 'retry');
  reply = members();
  assert.equal(await f.room.check(firstUser), 'allow');
  assert.equal(f.requests.length, 9);
});

for (const [name, reply] of [
  ['null', () => null], ['array', () => []], ['string', () => 'synthetic'], ['error body', () => ({ error: { message: 'private-sentinel' } })],
  ['embedded error', () => chat({ error: null })],
  ['missing context', () => chat({ '@odata.context': undefined })],
  ['foreign context', () => chat({ '@odata.context': 'https://graph.example.invalid/v1.0/$metadata#chats' })],
  ['beta context', () => chat({ '@odata.context': 'https://graph.microsoft.com/beta/$metadata#chats' })],
  ['different chat', () => chat({ id: '19:synthetic-other@thread.v2' })],
  ['chat case change', () => chat({ id: conversationId.toUpperCase() })],
  ['different tenant', () => chat({ tenantId: otherTenant })],
  ['missing tenant', () => chat({ tenantId: undefined })],
  ['meeting', () => chat({ chatType: 'meeting' })], ['one on one', () => chat({ chatType: 'oneOnOne' })],
  ['future type', () => chat({ chatType: 'unknownFutureValue' })],
  ['meeting information', () => chat({ onlineMeetingInfo: { joinWebUrl: 'https://private.invalid' } })],
  ['wrong object type', () => chat({ '@odata.type': '#microsoft.graph.channel' })],
  ['nested continuation', () => chat({ 'members@odata.nextLink': 'https://private.invalid' })],
  ['accessor', () => Object.defineProperty(chat(), 'id', { enumerable: true, get: () => conversationId })],
] as const) test(`refuses chat reply: ${name}`, async () => {
  await assert.rejects(fixture({ [chatUrl]: reply }).read(request()), unavailable);
});

for (const [name, extra] of [
  ['missing type', { '@odata.type': undefined }],
  ['base type', { '@odata.type': '#microsoft.graph.conversationMember' }],
  ['anonymous guest', { '@odata.type': '#microsoft.graph.anonymousGuestConversationMember' }],
  ['personal account', { '@odata.type': '#microsoft.graph.microsoftAccountUserConversationMember' }],
  ['communication service', { '@odata.type': '#microsoft.graph.azureCommunicationServicesUserConversationMember' }],
  ['foreign tenant', { tenantId: otherTenant }], ['missing tenant', { tenantId: undefined }], ['null tenant', { tenantId: null }],
  ['guest', { roles: ['guest'] }], ['mixed roles', { roles: ['owner', 'guest'] }], ['unknown role', { roles: ['synthetic'] }],
  ['missing roles', { roles: undefined }], ['null user', { userId: null }], ['malformed user', { userId: '29:synthetic' }],
  ['missing membership', { id: undefined }], ['empty membership', { id: '' }], ['oversized membership', { id: 'x'.repeat(1025) }],
  ['duplicate membership', { id: `membership-${firstUser}` }],
  ['duplicate user', { userId: firstUser.toUpperCase() }],
  ['removed member', { '@removed': { reason: 'deleted' } }],
] as const) test(`refuses member: ${name}`, async () => {
  const f = fixture({ [membersUrl]: () => page([member(firstUser), member(secondUser, extra)]) });
  await assert.rejects(f.read(request()), unavailable);
});

for (const [name, extra] of [
  ['unexpanded app', { teamsApp: undefined }], ['null app', { teamsApp: null }], ['app without identity', { teamsApp: {} }],
  ['empty app identity', { teamsApp: { id: '' } }], ['padded app identity', { teamsApp: { id: ' synthetic' } }],
  ['app error', { teamsApp: { id: builtInApp, error: {} } }],
  ['duplicate app', { teamsApp: { id: botApp } }],
  ['duplicate installation', { id: `installation-${botApp}` }], ['missing installation', { id: undefined }],
  ['wrong app type', { teamsApp: { '@odata.type': '#microsoft.graph.teamsAppDefinition', id: builtInApp } }],
  ['wrong installation type', { '@odata.type': '#microsoft.graph.userScopeTeamsAppInstallation' }],
  ['app continuation', { 'teamsApp@odata.nextLink': 'https://private.invalid' }],
] as const) test(`refuses installed app: ${name}`, async () => {
  const f = fixture({ [appsUrl]: () => page([installation(botApp), installation(builtInApp, extra)]) });
  await assert.rejects(f.read(request()), unavailable);
});

for (const [collection, url, item] of [
  ['members', membersUrl, () => member(firstUser)],
  ['installed apps', appsUrl, () => installation(botApp)],
] as const) for (const [name, reply] of [
  ['missing value', () => ({ '@odata.context': metadata })], ['null value', () => page(null)], ['empty value', () => page([])],
  ['null entry', () => page([null])], ['missing page', () => undefined], ['bare array', () => [item()]],
  ['missing context', () => ({ value: [item()] })],
  ['larger count', () => page([item()], { '@odata.count': 2 })], ['string count', () => page([item()], { '@odata.count': '1' })],
  ['next link', () => page([item()], { '@odata.nextLink': 'https://private.invalid' })],
  ['null next link', () => page([item()], { '@odata.nextLink': null })],
  ['delta link', () => page([item()], { '@odata.deltaLink': 'https://private.invalid' })],
  ['partial error', () => page([item()], { error: 'private-sentinel' })],
  ['unknown envelope field', () => page([item()], { synthetic: true })],
  ['too many entries', () => page(Array.from({ length: 101 }, (_, index) => url === membersUrl
    ? member(`aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`) : installation(`synthetic-${index}`)))],
] as const) test(`refuses ${collection} page without following links: ${name}`, async () => {
  const f = fixture({ [url]: reply });
  await assert.rejects(f.read(request()), unavailable);
  assert.equal(f.requests.length, 3);
});

for (const url of [chatUrl, membersUrl, appsUrl]) test(`hides host failure details for ${new URL(url).pathname.split('/').at(-1)}`, async () => {
  const f = fixture({ [url]: () => { throw new Error('private-sentinel', { cause: 'private-sentinel' }); } });
  await assert.rejects(f.read(request()), (error: Error) => {
    assert.equal(error.message, unavailable.message);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('stops before remaining reads when the host throws synchronously', async () => {
  let calls = 0;
  const read = createGraphRoomAudience({ tenantId, conversationId, getJson: () => { calls++; throw new Error('private-sentinel'); } });
  await assert.rejects(read(request()), unavailable);
  assert.equal(calls, 1);
});

test('one failure aborts the other reads and waits for them to settle', async () => {
  const release: (() => void)[] = [];
  const signals: AbortSignal[] = [];
  let settled = false;
  const read = createGraphRoomAudience({ tenantId, conversationId, getJson: async ({ url, signal }) => {
    if (url === chatUrl) throw new Error('private-sentinel');
    signals.push(signal);
    await new Promise<void>(resolve => { release.push(resolve); });
    return replies()[url]!();
  } });
  const result = assert.rejects(read(request()), unavailable).then(() => { settled = true; });
  await new Promise<void>(resolve => { setImmediate(resolve); });
  assert.equal(signals.length, 2);
  assert.equal(signals.every(signal => signal.aborted), true);
  assert.equal(settled, false);
  for (const resolve of release) resolve();
  await result;
});

test('cancellation reaches every read and refuses late replies', async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const read = createGraphRoomAudience({ tenantId, conversationId, getJson: async ({ url, signal }) => {
    signals.push(signal);
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    return replies()[url]!();
  } });
  const result = assert.rejects(read(request({ signal: controller.signal })), unavailable);
  controller.abort();
  await result;
  assert.equal(signals.length, 3);
  assert.equal(signals.every(signal => signal.aborted), true);
});

test('refuses replies that finish after the deadline', async () => {
  const deadline = performance.now() + 20;
  const f = fixture({ [chatUrl]: () => new Promise(resolve => { setTimeout(() => resolve(chat()), 60); }) });
  await assert.rejects(f.read(request({ deadline })), unavailable);
});

test('refuses unsuitable requests before reading', async () => {
  const f = fixture();
  for (const extra of [
    { tenantId: otherTenant }, { tenantId: '' }, { conversationId: '19:synthetic-other@thread.v2' },
    { signal: AbortSignal.abort() }, { signal: {} }, { signal: undefined },
    { deadline: performance.now() - 1 }, { deadline: NaN }, { deadline: Infinity }, { deadline: undefined }, { synthetic: true },
  ]) await assert.rejects(f.read(request(extra)), unavailable);
  assert.equal(f.requests.length, 0);
});

test('refuses unsuitable pinned options without reading', () => {
  let calls = 0;
  const valid = { tenantId, conversationId, getJson: async () => { calls++; return null; } };
  for (const extra of [
    { tenantId: '' }, { tenantId: 'common' }, { tenantId: undefined }, { conversationId: '' }, { conversationId: undefined },
    { conversationId: '19:meeting_synthetic@thread.v2' }, { conversationId: '19:synthetic@thread.tacv2' },
    { conversationId: '19:synthetic@thread.skype' }, { conversationId: '19:synthetic_pair@unq.gbl.spaces' },
    { conversationId: `${conversationId};messageid=1` }, { conversationId: `${conversationId}/../other` },
    { conversationId: `${conversationId}\n` }, { getJson: undefined }, { getJson: {} }, { synthetic: true },
  ]) assert.throws(() => createGraphRoomAudience({ ...valid, ...extra } as unknown as GraphRoomAudienceOptions), ConfigurationError);
  assert.throws(() => createGraphRoomAudience(null as unknown as GraphRoomAudienceOptions), ConfigurationError);
  assert.equal(calls, 0);
});

test('later option mutation cannot change the pinned chat', async () => {
  const responses = replies();
  const options = { tenantId, conversationId, getJson: async ({ url }: GraphJsonRequest) => responses[url]!() };
  const read = createGraphRoomAudience(options);
  options.tenantId = otherTenant;
  options.conversationId = '19:synthetic-other@thread.v2';
  options.getJson = async () => { throw new Error('private-sentinel'); };
  assert.equal((await read(request())).conversationId, conversationId);
});
