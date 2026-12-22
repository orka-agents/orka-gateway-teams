import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { initializeDeliveryJournal, openDeliveryJournal } from '../src/delivery/journal.js';
import { createOrkaClient } from '../src/ingress/client.js';
import { relayOne } from '../src/ingress/relay.js';
import { startReceiver } from '../src/ingress/server.js';
import { createIngressPort, initializeIngressStore, openIngressStore } from '../src/ingress/store.js';
import type { IngressPort, IngressReceipt } from '../src/ingress/types.js';
import type { ProviderPost } from '../src/outbound/sender.js';
import { startOutboundServer } from '../src/outbound/server.js';
import type { DeliveryResponse } from '../src/outbound/types.js';
import type { DeliveryRequest, EventEnvelope } from '../src/protocol/types.js';
import { testRoom } from './support/checked.js';
import { activity, authFixture, post, receiverConfig, recipientId, scope, serviceUrl, tenantId } from './support/ingress-auth.js';
import { httpsFixture } from './support/ingress-https.js';
import type { FixtureHooks } from './support/ingress-https.js';

const conversationId = '19:room-loop@thread.v2';
const senderId = '33333333-3333-4333-8333-333333333333';
const question = 'Which checks passed?';
const orkaTimeoutMs = 30000;

const cleanups: (() => void | Promise<void>)[] = [];
const hooks: FixtureHooks = { after(cleanup) { cleanups.push(cleanup); } };
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const input = lines[Symbol.asyncIterator]();

async function readLine(label: string): Promise<string> {
  const next = await input.next();
  if (next.done) throw new Error(`stdin ended before the ${label}`);
  return next.value;
}

function emit(line: string): Promise<void> {
  assert.ok(!/[\r\n]/u.test(line), 'protocol output must be a single line');
  return new Promise((resolve, reject) => {
    process.stdout.write(`${line}\n`, error => { if (error) reject(error); else resolve(); });
  });
}

function mention(): Record<string, unknown> {
  const message = activity();
  return {
    ...message,
    id: `room-loop-${randomUUID()}`,
    from: { ...message.from, aadObjectId: senderId },
    conversation: { id: conversationId, conversationType: 'groupChat', tenantId, isGroup: true },
    text: `<at>Orka</at> ${question}`,
    entities: [{ type: 'mention', mentioned: { id: recipientId }, text: '<at>Orka</at>' }],
  };
}

async function run(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'teams-room-loop-'));
  hooks.after(() => rmSync(directory, { recursive: true, force: true }));
  const auth = await authFixture(hooks);
  const inboundBearer = randomUUID();
  const outboundBearer = randomUUID();
  const forwarded: EventEnvelope[] = [];
  const failures: unknown[] = [];
  const upstream = await httpsFixture(hooks, async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      assert.equal(req.method, 'POST', 'event must be posted');
      assert.equal(req.url, `/api/v1/gateways/${scope.gatewayNamespace}/${scope.gatewayName}/events`, 'event must use the Gateway route');
      assert.ok(req.headers.authorization === `Bearer ${inboundBearer}`, 'event must carry the inbound bearer');
      const body = Buffer.concat(chunks).toString('utf8');
      forwarded.push(JSON.parse(body) as EventEnvelope);
      assert.equal(forwarded.length, 1, 'event must be forwarded once');
      await emit(body);
      const admission = await readLine('admission response');
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(admission);
    } catch (error) {
      failures.push(error);
      res.destroy();
    }
  });

  const target = { ...scope, orkaBaseUrl: upstream.baseUrl };
  const journalScope = { appId: scope.appId, tenantId };
  const inboxPath = join(directory, 'inbox.sqlite');
  const journalPath = join(directory, 'delivery.sqlite');
  initializeIngressStore(inboxPath, target);
  const store = openIngressStore(inboxPath, target);
  hooks.after(() => store.close());
  initializeDeliveryJournal(journalPath, journalScope);
  const journal = openDeliveryJournal(journalPath, journalScope);
  hooks.after(() => journal.close());

  let checks = 0;
  const room = testRoom(tenantId, conversationId, senderId, () => { checks++; return 'allow'; });
  const sends: { url: string; message: unknown }[] = [];
  const providerPost: ProviderPost = async (url, body) => {
    sends.push({ url, message: JSON.parse(body.toString('utf8')) });
    return { status: 201, data: Buffer.from(JSON.stringify({ id: `room-loop-send-${sends.length}` })) };
  };
  const receiver = await startReceiver(receiverConfig, { scope: store.scope, admit: (event, route) => store.admit(event, route) },
    { ...auth.dependencies, botToken: () => randomUUID(), providerPost },
    { journal, getRoute: key => store.getRoute(key), checkedRoom: room, interimDelivery: true });
  hooks.after(() => receiver.stop());
  assert.ok(receiver.outbound, 'checked receiver must expose its dispatcher');
  const outbound = await startOutboundServer({ host: '127.0.0.1', port: 0, bearerToken: outboundBearer, interimDelivery: true },
    receiver.outbound, journalScope, () => true);
  hooks.after(() => outbound.stop());
  const outboundUrl = `http://127.0.0.1:${outbound.port}`;
  const authorization = `Bearer ${outboundBearer}`;

  const observed = await fetch(`${outboundUrl}/v1/capabilities`, { headers: { Authorization: authorization } });
  const capabilities = await observed.text();
  assert.equal(observed.status, 200, 'capabilities must be available');
  const advertised = (JSON.parse(capabilities) as { capabilities: Record<string, boolean> }).capabilities;
  assert.equal(advertised.verifiedAudience, true, 'adapter must advertise verifiedAudience');
  assert.equal(advertised.interimDelivery, true, 'adapter must advertise interimDelivery');
  await emit(capabilities);

  const intake = await post(receiver.port, auth.token(), mention());
  assert.equal(intake.status, 200, 'authenticated mention must be accepted');
  assert.deepEqual(await intake.json(), { status: 'accepted' }, 'mention must be admitted to the inbox');
  assert.ok(checks > 0, 'intake must check the room');

  const receipts: IngressReceipt[] = [];
  const retries: string[] = [];
  const inbox = createIngressPort(store);
  const port: IngressPort = { ...inbox, async complete(claim, receipt) {
    const completed = await inbox.complete(claim, receipt);
    if (completed) receipts.push({ ...receipt });
    return completed;
  } };
  const client = createOrkaClient(target, { bearerToken: inboundBearer, ca: upstream.ca, checkedRoom: room, timeoutMs: orkaTimeoutMs });
  assert.ok(client.prepare, 'checked client must prepare each event');
  const intakeChecks = checks;
  const relayed = await relayOne(port, client, undefined, undefined, undefined, retry => { retries.push(`${retry.stage}/${retry.reason}`); });
  if (failures.length > 0) throw failures[0];
  assert.deepEqual(retries, [], `event must be forwarded without a retry: ${retries.join(', ')}`);
  assert.equal(relayed, true, 'event must be settled');
  assert.ok(checks > intakeChecks, 'forwarding must check the room again');

  const [event] = forwarded;
  const [receipt] = receipts;
  assert.ok(event?.replyTarget, 'forwarded event must carry a reply target');
  assert.ok(receipt, 'admission receipt must be recorded');
  assert.equal(receipt.status, 'accepted', 'Orka must accept the event');
  assert.equal(event.contextId, conversationId, 'event must name the checked room');
  assert.equal(event.threadId, conversationId, 'event must use the room as its thread');
  assert.equal(event.sender.id, senderId, 'event must name the mentioned sender');
  assert.equal(event.text, question, 'event must omit the bot mention');
  const { replyTarget } = event;
  assert.deepEqual(store.getRoute(replyTarget), {
    serviceUrl, channelId: 'msteams', bot: { id: recipientId, role: 'bot' },
    conversation: { id: conversationId, conversationType: 'groupChat', tenantId }, requester: event.sender,
  }, 'reply route must be recorded');

  async function dispatch(body: string): Promise<string> {
    const response = await fetch(`${outboundUrl}/v1/deliveries`, { method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body });
    const text = await response.text();
    assert.equal(response.status, 200, 'delivery request must be valid');
    return text;
  }

  let progress: { body: string; receipt: string } | undefined;
  for (const kind of ['message', 'final'] as const) {
    const body = await readLine(`${kind} delivery`);
    const delivery = JSON.parse(body) as DeliveryRequest;
    assert.equal(delivery.kind, kind, `expected a ${kind} delivery`);
    assert.equal(delivery.originatingEventId, receipt.eventId, `${kind} delivery must name the admitted event`);
    assert.equal(delivery.replyTarget, replyTarget, `${kind} delivery must use the recorded route`);
    const sent = sends.length;
    const checked = checks;
    const first = await dispatch(body);
    const outcome = JSON.parse(first) as DeliveryResponse;
    assert.equal(outcome.status, 'delivered', `${kind} delivery must succeed`);
    assert.ok(checks > checked, `${kind} delivery must check the room`);
    assert.equal(await dispatch(body), first, `${kind} replay must return the same receipt`);
    assert.equal(sends.length, sent + 1, `${kind} delivery must be sent once`);
    assert.equal(outcome.providerMessageId, `room-loop-send-${sends.length}`, `${kind} receipt must match its send`);
    assert.deepEqual(sends.at(-1), {
      url: `${serviceUrl}v3/conversations/${encodeURIComponent(conversationId)}/activities`,
      message: { type: 'message', text: delivery.text, textFormat: 'plain' },
    }, `${kind} delivery must reach the checked room as plain text`);
    if (kind === 'message') {
      progress = { body, receipt: first };
    } else {
      assert.ok(progress);
      assert.equal(await dispatch(progress.body), progress.receipt, 'the interim receipt must survive the final delivery');
      assert.equal(sends.length, 2, 'replaying progress after final must not post again');
    }
    await emit(first);
  }
}

function report(error: unknown): void {
  process.exitCode = 1;
  process.stderr.write(`room-loop: ${error instanceof Error ? error.message : 'failed'}\n`);
}

try {
  await run();
} catch (error) {
  report(error);
} finally {
  lines.close();
  process.stdin.destroy();
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { report(error); }
  }
}
