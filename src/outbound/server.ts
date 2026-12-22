import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Socket } from 'node:net';
import { identity, validateScope } from '../delivery/identity.js';
import type { JournalScope } from '../delivery/types.js';
import { ConfigurationError, tlsVerificationEnabled } from '../ingress/config.js';
import { MAX_HTTP_BODY_BYTES } from '../protocol/types.js';
import type { DeliveryDispatcher, DeliveryResponse } from './types.js';
import { decodeDelivery } from './validate.js';
import { githubTools, writeTool, operationKey } from '../accounts/grants.js';
import type { TaskService } from '../accounts/task-service.js';
import { parseCanonicalJSON } from '../directory/codec.js';

export interface OutboundServerConfig { host: string; port: number; bearerToken: string; interimDelivery?: boolean; meetingDrafts?: boolean }
export interface OutboundServer { port: number; failed: Promise<never>; stop(): Promise<void> }
const DEADLINE_MS = 10000;
const retryable: DeliveryResponse = Object.freeze({ status: 'retryableError', message: 'Delivery is temporarily unavailable.' });
const rejected: DeliveryResponse = Object.freeze({ status: 'nonRetryableError', message: 'Delivery cannot be completed safely.' });
const baselineCapabilities = { protocolVersion: 'orka.gateway.v1', adapterName: 'orka-gateway-teams', adapterVersion: '0.0.0',
  capabilities: { inboundText: true, outboundText: true, threads: true, senderIdentity: true, explicitSessions: false, idempotentDelivery: true } };
class HttpFailure extends Error { constructor(readonly status: number) { super('Request rejected'); } }

/** Separate bearer boundary; never registers a route on the Teams SDK listener. */
export async function startOutboundServer(config: OutboundServerConfig, dispatcher: DeliveryDispatcher, inputScope: Readonly<JournalScope>, isReady: () => boolean): Promise<OutboundServer> {
  return startTargetOutboundServer(config, [{ ...config, prefix: '', dispatcher, scope: inputScope }], isReady);
}
export interface OutboundTarget {
  prefix: string; bearerToken: string; dispatcher: DeliveryDispatcher; scope: Readonly<JournalScope>; interimDelivery?: boolean; meetingDrafts?: boolean;
}
export async function startTargetOutboundServer(config: { host: string; port: number }, targets: readonly OutboundTarget[], isReady: () => boolean, tasks?: TaskService): Promise<OutboundServer> {
  if (!tlsVerificationEnabled() || !isIP(config.host) || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535 || !targets.length || targets.length > 32) throw new ConfigurationError();
  const prefixes = new Set<string>(); const bearers = new Set<string>();
  const slots = targets.map(target => {
    const { prefix, bearerToken, dispatcher, interimDelivery, meetingDrafts } = target;
    if ((prefix !== '' && !/^\/targets\/[a-z][a-z0-9-]{0,62}$/u.test(prefix)) || prefixes.has(prefix) || bearers.has(bearerToken) ||
        typeof bearerToken !== 'string' || !bearerToken || bearerToken.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(bearerToken) ||
        (interimDelivery !== undefined && typeof interimDelivery !== 'boolean') || (meetingDrafts !== undefined && typeof meetingDrafts !== 'boolean') ||
        (meetingDrafts === true && interimDelivery !== true)) throw new ConfigurationError();
    const verifiedAudience = dispatcher.verifiedAudience === true;
    if (verifiedAudience && (targets.length !== 1 || prefix !== '' || tasks !== undefined || meetingDrafts === true)) throw new ConfigurationError();
    prefixes.add(prefix); bearers.add(bearerToken);
    // Omit additive fields when off: older strict V1 controllers reject even false.
    return { prefix, dispatcher, scope: validateScope(target.scope), expected: digest(bearerToken),
      capabilities: { ...baselineCapabilities, capabilities: { ...baselineCapabilities.capabilities,
        ...(interimDelivery === true ? { interimDelivery: true } : {}), ...(meetingDrafts === true ? { meetingDrafts: true } : {}),
        ...(verifiedAudience ? { verifiedAudience: true } : {}) } } };
  });
  const healthy = () => slots.every(slot => slot.dispatcher.healthy);
  const starts = new WeakMap<Socket, number>(); const connectionTimers = new WeakMap<Socket, ReturnType<typeof setTimeout>>();
  const work = new Set<Promise<void>>(); const controllers = new Set<AbortController>();
  let active = 0; let stopping = false; let closing: Promise<void> | undefined; let bound = false;
  let fail!: (error: Error) => void; const failed = new Promise<never>((_resolve, reject) => { fail = reject; });
  void failed.catch(() => {});
  const server = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: DEADLINE_MS, requestTimeout: DEADLINE_MS,
    connectionsCheckingInterval: 1000 }, (req, res) => {
    const operation = handle(req, res); work.add(operation); void operation.then(() => work.delete(operation));
  });
  server.maxRequestsPerSocket = 1;
  server.on('connection', (socket) => {
    starts.set(socket, performance.now());
    const timer = setTimeout(() => socket.destroy(), DEADLINE_MS); timer.unref(); connectionTimers.set(socket, timer);
    socket.once('close', () => { clearTimeout(connectionTimers.get(socket)); connectionTimers.delete(socket); });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  server.on('error', () => { if (bound && !stopping) fail(new Error('Outbound listener failed')); });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController(); controllers.add(controller); let admitted = false; let authenticated = false;
    let deadline = (starts.get(req.socket) ?? performance.now()) + DEADLINE_MS;
    const finished = new Promise<void>((resolve) => { res.once('finish', resolve); res.once('close', resolve); });
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    res.once('close', disconnected);
    const expire = () => { controller.abort(); respond(res, 408, retryable); };
    let timer = setTimeout(expire, Math.max(1, Math.ceil(deadline - performance.now()))); timer.unref();
    try {
      // Authenticate even unavailable/unknown routes, before consuming any body or consulting readiness/storage.
      const values = req.headersDistinct.authorization;
      const token = values?.length === 1 ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/iu.exec(values[0]!)?.[1] : undefined;
      const slot = slots.find(s => ['/v1/health', '/v1/capabilities', '/v1/deliveries'].some(path => req.url === s.prefix + path));
      const taskRoute = tasks && (req.url === '/v1/task-passes' || ['workiq', ...githubTools].some(t => req.url === `/v1/task-tools/${t}`));
      const candidates = slot ? [slot] : slots;
      // A refused write credential says nothing about an earlier effect. Never grant access,
      // but retain the same uncertainty status as the authenticated service boundary.
      const writing = githubTools.some(tool => writeTool(tool) && req.url === `/v1/task-tools/${tool}`);
      if (!token || token.length > 8192 || !(taskRoute ? tasks.authenticate(req.url!, token) : candidates.some(s => timingSafeEqual(s.expected, digest(token))))) throw new HttpFailure(writing ? 503 : 401);
      if (!slot && !taskRoute) throw new HttpFailure(writing ? 503 : 404);
      authenticated = true;
      if (taskRoute) {
        if (stopping || !tlsVerificationEnabled() || !healthy() || !isReady()) throw new HttpFailure(503);
        if (req.method !== 'POST') throw new HttpFailure(404);
        if (active >= 32) throw new HttpFailure(503);
        active++; admitted = true;
        const type = req.headersDistinct['content-type']; const encoding = req.headersDistinct['content-encoding'];
        if (type?.length !== 1 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(type[0]!) ||
          encoding !== undefined && (encoding.length !== 1 || encoding[0] !== 'identity')) throw new HttpFailure(415);
        if (Number(req.headers['content-length'] ?? 0) > MAX_HTTP_BODY_BYTES) throw new HttpFailure(413);
        let operation: string | undefined;
        if (writeTool(req.url!.slice('/v1/task-tools/'.length))) {
          try { const values = req.headersDistinct['idempotency-key']; if (values?.length !== 1) throw new Error();
            operation = operationKey(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(values[0]!, 'latin1'))); }
          catch { throw new HttpFailure(400); }
        }
        let input: unknown; try { input = parseCanonicalJSON(await readBody(req, controller.signal)); } catch { throw new HttpFailure(400); }
        if (req.url === '/v1/task-tools/workiq') {
          // Only a fully received, authenticated Work IQ call may outlive the ten-second input budget.
          if (controller.signal.aborted || performance.now() >= deadline) throw new HttpFailure(408);
          deadline = performance.now() + 90000;
          const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
          clearTimeout(timer); timer = setTimeout(expire, remaining); timer.unref();
          clearTimeout(connectionTimers.get(req.socket));
          const socketTimer = setTimeout(() => req.socket.destroy(), remaining); socketTimer.unref(); connectionTimers.set(req.socket, socketTimer);
        }
        const result = await tasks.handle(req.url!, token, input, { signal: controller.signal, deadline: deadline - 1000 }, operation);
        respond(res, result.status, result.body); return;
      }
      const { dispatcher, scope, capabilities, prefix } = slot!;
      if (stopping || !tlsVerificationEnabled() || !healthy() || !isReady()) throw new HttpFailure(503);
      if (req.method === 'GET' && req.url === prefix + '/v1/health') { respond(res, 200, { status: 'ok' }); return; }
      if (req.method === 'GET' && req.url === prefix + '/v1/capabilities') { respond(res, 200, capabilities); return; }
      if (req.method !== 'POST' || req.url !== prefix + '/v1/deliveries') throw new HttpFailure(404);
      if (active >= 32) { respond(res, 200, retryable); return; }
      active++; admitted = true;
      const type = req.headersDistinct['content-type']; const encoding = req.headersDistinct['content-encoding'];
      if (type?.length !== 1 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(type[0]!) ||
          (encoding !== undefined && (encoding.length !== 1 || encoding[0] !== 'identity'))) throw new HttpFailure(415);
      if (Number(req.headers['content-length'] ?? 0) > MAX_HTTP_BODY_BYTES) throw new HttpFailure(413);
      const bytes = await readBody(req, controller.signal);
      let delivery: ReturnType<typeof decodeDelivery>;
      try { delivery = decodeDelivery(bytes, scope); } catch { throw new HttpFailure(400); }
      // Body/header time consumes the same absolute budget. Reserve 1s for settlement/response.
      const dispatchDeadline = Math.min(performance.now() + 9000, deadline - 1000);
      if (controller.signal.aborted || stopping || performance.now() >= dispatchDeadline || !dispatcher.healthy || !isReady()) throw new HttpFailure(503);
      const result = await dispatcher.deliver(delivery, { signal: controller.signal, deadline: dispatchDeadline });
      respond(res, 200, safeDelivery(result));
    } catch (error) {
      const status = error instanceof HttpFailure ? error.status : 503;
      respond(res, status, status >= 500 || status === 408 ? retryable : rejected);
    } finally {
      // A poisoned dispatcher must not let runtime shutdown preempt its fixed response.
      if (authenticated && !healthy()) void finished.then(() => fail(new Error('Outbound storage failed')));
      clearTimeout(timer); controllers.delete(controller); res.off('close', disconnected); if (admitted) active--;
    }
  }

  function stop(): Promise<void> {
    closing ??= (async () => {
      stopping = true; for (const controller of controllers) controller.abort();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections(); await closed; await Promise.all(work);
    })();
    return closing;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const error = () => { server.off('listening', ready); reject(new Error('Outbound startup failed')); };
      const ready = () => { server.off('error', error); resolve(); };
      server.once('error', error); server.once('listening', ready); server.listen(config.port, config.host);
    });
    const address = server.address(); if (!address || typeof address === 'string') throw new Error();
    bound = true; return { port: address.port, failed, stop };
  } catch { await stop(); throw new Error('Outbound startup failed'); }
}

function digest(token: string): Buffer { return createHash('sha256').update(token).digest(); }
function safeDelivery(result: DeliveryResponse): DeliveryResponse {
  if (result.status === 'delivered') return { status: 'delivered', providerMessageId: identity(result.providerMessageId) };
  return result.status === 'nonRetryableError' ? rejected : retryable;
}
function respond(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), Connection: 'close' }); res.end(text);
}
function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    const cleanup = () => { req.off('data', data); req.off('end', end); req.off('error', failed); signal.removeEventListener('abort', abort); };
    const failed = () => { cleanup(); reject(new HttpFailure(400)); };
    const abort = () => { cleanup(); reject(new HttpFailure(408)); };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY_BYTES) { cleanup(); req.pause(); reject(new HttpFailure(413)); }
      else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    req.on('data', data); req.once('end', end); req.once('error', failed); signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
