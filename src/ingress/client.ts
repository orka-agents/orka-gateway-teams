import { request } from 'node:https';
import { MAX_ADAPTER_RESPONSE_BYTES } from '../protocol/types.js';
import { decode, encode, integer, invalid, validateEvent, validateReceipt, validateScope } from './codec.js';
import { reasonCode } from './types.js';
import type { IngressScope, OrkaClient, OrkaPostPreparation, OrkaPostResult } from './types.js';
import type { EventEnvelope } from '../protocol/types.js';
import { grantRef } from '../accounts/grants.js';
import { isCheckedRoom } from '../checked-room.js';
import type { CheckedRoom } from '../checked-room.js';

const AUDIENCE_FRESH_MS = 2000;

export function createOrkaClient(inputScope: Readonly<IngressScope>, options: { bearerToken: string; ca?: string | Buffer; timeoutMs?: number; delegatedGrant?: (event: EventEnvelope, signal?: AbortSignal) => Promise<string | undefined>; authority?: import('../storage/table/types.js').LeaseAuthority; checkedRoom?: CheckedRoom }): OrkaClient {
  const scope = validateScope(inputScope);
  const timeoutMs = integer(options.timeoutMs ?? 5000, 1, 2147483647);
  const checkedRoom = options.checkedRoom;
  if ('checkedRoom' in options && (!isCheckedRoom(checkedRoom) || checkedRoom.tenantId !== scope.tenantId || options.delegatedGrant !== undefined)) invalid();
  const audience = checkedRoom === undefined ? undefined : createAudienceGate(checkedRoom, timeoutMs);
  const bearer = options.bearerToken;
  if (typeof bearer !== 'string' || !bearer || bearer.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(bearer)) invalid();
  const ca = Buffer.isBuffer(options.ca) ? Buffer.from(options.ca) : options.ca;
  if (scope.gatewayNamespace === '.' || scope.gatewayNamespace === '..' || scope.gatewayName === '.' || scope.gatewayName === '..') invalid();
  const url = new URL(`api/v1/gateways/${encodeURIComponent(scope.gatewayNamespace)}/${encodeURIComponent(scope.gatewayName)}/events`, scope.orkaBaseUrl);
  const prepare = async (input: Readonly<EventEnvelope>, signal?: AbortSignal): Promise<OrkaPostPreparation> => {
    let event: EventEnvelope;
    try { event = validateEvent(input); } catch { return { kind: 'blocked', reason: 'invalid-event' }; }
    let ref: string | undefined;
    try { ref = await options.delegatedGrant!(event, signal); } catch (error) { return { kind: 'retry', reason: reasonCode(error) }; }
    // Missing historical grants are permanent invalid events, not endlessly retried preflights.
    try { return { kind: 'ready', gatewayGrantRef: grantRef(ref) }; }
    catch { return { kind: 'blocked', reason: 'invalid-event' }; }
  };
  return {
    ...(audience ? { prepare: audience.prepare } : options.delegatedGrant ? { prepare } : {}),
    async post(input, signal, preparation) {
      let body: Buffer;
      let expires = Infinity;
      let event: EventEnvelope;
      try { event = validateEvent(input); } catch { return { kind: 'blocked', reason: 'invalid-event' }; }
      if (audience) {
        const prepared = preparation ?? await audience.prepare(event, signal);
        if (prepared.kind !== 'ready') return prepared;
        const approved = audience.redeem(event, prepared);
        if (!approved) return { kind: 'retry', reason: 'audience' };
        ({ body, expires } = approved);
      } else if (options.delegatedGrant) {
        const prepared = preparation ?? await prepare(event, signal);
        if (prepared.kind !== 'ready') return prepared;
        try { body = encode({ ...event, eventType: 'delegatedText', metadata: { ...event.metadata, gatewayGrantRef: grantRef(prepared.gatewayGrantRef) } }); }
        catch { return { kind: 'blocked', reason: 'invalid-event' }; }
      } else body = encode(event);
      if (signal?.aborted) return { kind: 'retry', reason: 'cancelled' };
      return new Promise<OrkaPostResult>((resolve) => {
        let settled = false;
        let req: ReturnType<typeof request> | undefined;
        const finish = (result: OrkaPostResult) => {
          if (settled) return;
          settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
          if (req && !req.closed) {
            // Runtime drains this promise before releasing either store. A
            // logical abort is not proof the native request/socket has closed.
            req.once('close', () => resolve(result)); req.destroy();
          } else resolve(result);
        };
        const retry = (reason: string) => finish({ kind: 'retry', reason });
        const abort = () => retry('cancelled');
        // Absolute deadline, starting before DNS/TLS/request creation. Socket
        // inactivity timeouts alone allow an indefinitely slow-dripping peer.
        const timer = setTimeout(() => retry('timeout'), timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          if (options.authority && !options.authority.allowed()) { retry('lease'); return; }
          if (performance.now() >= expires) { retry('audience'); return; }
          req = request(url, { method: 'POST', agent: false, ...(ca === undefined ? {} : { ca }), rejectUnauthorized: true,
            maxHeaderSize: 16 * 1024,
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json' },
          }, (response) => {
            const status = response.statusCode ?? 0;
            if (status !== 202) {
              if (status === 409) finish({ kind: 'blocked', reason: 'conflict' });
              else if ([400, 413, 415].includes(status) || (audience !== undefined && status === 403)) finish({ kind: 'blocked', reason: 'invalid-event' });
              else if (status >= 300 && status < 400) finish({ kind: 'blocked', reason: 'redirect' });
              else {
                const delay = [429, 503].includes(status) ? retryAfter(response.headers['retry-after']) : undefined;
                finish({ kind: 'retry', reason: `http-${status}`, ...(delay === undefined ? {} : { retryAfterMs: delay }) });
              }
              response.destroy(); return;
            }
            const chunks: Buffer[] = []; let size = 0;
            response.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_ADAPTER_RESPONSE_BYTES) { retry('response-too-large'); response.destroy(); }
              else chunks.push(chunk);
            });
            response.on('error', () => retry('response-failed')); response.on('aborted', () => retry('response-failed'));
            response.on('end', () => {
              try { finish({ kind: 'receipt', receipt: validateReceipt(decode(Buffer.concat(chunks))) }); }
              catch { retry('invalid-receipt'); }
            });
            response.on('close', () => { if (!response.complete) retry('response-failed'); });
          });
          // For a refused connection or a failed TLS check this is Node's own code, such as CERT_HAS_EXPIRED.
          req.on('error', error => retry(reasonCode(error, 'network')));
          req.end(body);
          if (signal?.aborted) abort();
        } catch { retry('network'); }
      });
    },
  };
}

function createAudienceGate(room: CheckedRoom, timeoutMs: number) {
  const approvals = new WeakMap<object, { body: Buffer; expires: number }>();
  const project = (event: Readonly<EventEnvelope>) => encode({ ...event, threadId: event.contextId });
  return {
    async prepare(input: Readonly<EventEnvelope>, signal?: AbortSignal): Promise<OrkaPostPreparation> {
      let event: EventEnvelope;
      try {
        event = validateEvent(input);
        if (event.accountId !== room.tenantId || event.contextId !== room.conversationId || event.threadId !== undefined ||
            !room.allowsSender(event.sender.id)) invalid();
      } catch { return { kind: 'blocked', reason: 'invalid-event' }; }
      const controller = new AbortController(); const abort = () => controller.abort();
      const timer = setTimeout(abort, timeoutMs); signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      let decision: Awaited<ReturnType<CheckedRoom['check']>>;
      try {
        if (controller.signal.aborted) return { kind: 'retry', reason: 'cancelled' };
        decision = await room.check(event.sender.id, controller.signal);
        if (controller.signal.aborted) return { kind: 'retry', reason: signal?.aborted ? 'cancelled' : 'audience' };
      } catch { return { kind: 'retry', reason: signal?.aborted ? 'cancelled' : 'audience' }; }
      finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
      if (decision === 'deny') return { kind: 'blocked', reason: 'invalid-event' };
      if (decision !== 'allow') return { kind: 'retry', reason: 'audience' };
      const approval = { kind: 'ready' as const, gatewayGrantRef: '' };
      approvals.set(approval, { body: project(event), expires: performance.now() + AUDIENCE_FRESH_MS }); return approval;
    },
    redeem(event: Readonly<EventEnvelope>, approval: object): { body: Buffer; expires: number } | undefined {
      const approved = approvals.get(approval); approvals.delete(approval);
      return approved?.body.equals(project(event)) ? approved : undefined;
    },
  };
}

function retryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/u.test(value)) {
    const milliseconds = BigInt(value) * 1000n;
    return milliseconds > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(milliseconds);
  }
  // Do not let Date.parse reinterpret malformed delta-seconds as a calendar date.
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /u.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
