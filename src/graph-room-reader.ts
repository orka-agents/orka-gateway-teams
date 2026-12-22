import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import type { GraphIdentity, PolicyRequestContext } from './auth/graph-identity.js';
import { MAX_ROOM_READS, ROOM_CHECK_TIMEOUT_MS } from './checked-room.js';
import type { GetGraphJson, GraphJsonRequest } from './graph-room-audience.js';
import { ConfigurationError, tlsVerificationEnabled } from './ingress/config.js';
import { auditFields, signalAborted, subscribeAuditAbort } from './storage/table/audit.js';

export interface GraphRoomReaderOptions {
  readonly conversationId: string;
  readonly identity: GraphIdentity;
}

export interface GraphRoomReaderDependencies {
  readonly request?: typeof https.request;
}

export interface GraphRoomReader {
  readonly getJson: GetGraphJson;
  close(): Promise<void>;
}

export const MAX_GRAPH_ROOM_RESPONSE_BYTES = 256 * 1024;

const GRAPH_CHATS = 'https://graph.microsoft.com/v1.0/chats';
const GROUP_CHAT_ID = /^19:(?!meeting_)[a-z0-9_-]{1,200}@thread\.v2$/iu;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;
const MAX_TOKEN_LENGTH = 8192;
const MAX_HEADER_BYTES = 16384;
const READS_PER_ROOM_CHECK = 3;
const MAX_CONCURRENT_READS = MAX_ROOM_READS * READS_PER_ROOM_CHECK;
const OPTION_FIELDS = ['conversationId', 'identity'] as const;
const DEPENDENCY_FIELDS = ['request'] as const;
const REQUEST_FIELDS = ['url', 'signal'] as const;

export function createGraphRoomReader(options: GraphRoomReaderOptions, dependencies: GraphRoomReaderDependencies = {}): GraphRoomReader {
  const { urls, identity, request } = snapshotOptions(options, dependencies);
  const work = new Set<Promise<unknown>>();
  const transports = new Set<Promise<unknown>>();
  const cancellations = new Set<() => void>();
  const acquiring = new WeakMap<AbortSignal, Promise<string>>();
  let closing: Promise<void> | undefined;

  function assertUsable(): void {
    if (closing || !tlsVerificationEnabled()) throw failure();
    identity.assertUsable();
  }

  function get(url: string, token: string, context: PolicyRequestContext): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let outgoing: ClientRequest | undefined;
      let incoming: IncomingMessage | undefined;
      let result: { readonly value: unknown } | undefined;
      let failed = false;
      let requestClosed = false;
      let socketClosed = true;
      const abort = () => {
        failed = true;
        result = undefined;
        incoming?.destroy();
        outgoing?.destroy();
      };
      const unsubscribe = subscribeAuditAbort(context.signal, abort);
      const finish = () => {
        if (!requestClosed || !socketClosed) return;
        unsubscribe();
        try {
          assertUsable();
          if (failed || !result || !eligible(context)) throw failure();
          resolve(result.value);
        } catch { reject(failure()); }
      };
      try {
        outgoing = request(new URL(url), {
          method: 'GET', agent: false, rejectUnauthorized: true, maxHeaderSize: MAX_HEADER_BYTES,
          headers: { authorization: `Bearer ${token}`, accept: 'application/json', connection: 'close' },
        }, response => {
          incoming = response;
          response.on('error', abort);
          response.on('aborted', abort);
          const encoding = response.headers['content-encoding'];
          if (failed || response.statusCode !== 200 || (encoding !== undefined && encoding !== 'identity')) {
            abort();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (failed || size > MAX_GRAPH_ROOM_RESPONSE_BYTES || !eligible(context)) abort();
            else chunks.push(Buffer.from(chunk));
          });
          response.on('end', () => {
            try {
              if (failed || !response.complete || !eligible(context)) throw failure();
              result = { value: parseJson(chunks) };
              outgoing?.destroy();
            } catch { abort(); }
          });
          response.on('close', () => { if (!response.complete) abort(); });
        });
        outgoing.once('socket', socket => {
          socketClosed = false;
          socket.once('close', () => { socketClosed = true; finish(); });
        });
        outgoing.on('error', () => { failed = true; });
        outgoing.once('close', () => { requestClosed = true; finish(); });
        if (failed || !eligible(context)) abort();
        else outgoing.end();
      } catch {
        abort();
        if (!outgoing) {
          requestClosed = true;
          finish();
        }
      }
    });
  }

  function acquire(check: AbortSignal, context: PolicyRequestContext): Promise<string> {
    const current = acquiring.get(check);
    if (current) return current;
    const pending = identity.token(context);
    acquiring.set(check, pending);
    const release = () => { acquiring.delete(check); };
    void pending.then(release, release);
    return pending;
  }

  async function read(url: string, check: AbortSignal, context: PolicyRequestContext): Promise<unknown> {
    try {
      const token = await acquire(check, context);
      assertUsable();
      if (!eligible(context) || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !BEARER_TOKEN.test(token)) throw failure();
      const transport = get(url, token, context);
      transports.add(transport);
      try { return await transport; } finally { transports.delete(transport); }
    } catch { throw failure(); }
  }

  function getJson(input: GraphJsonRequest): Promise<unknown> {
    try {
      assertUsable();
      const { url, signal } = snapshotRequest(input, urls);
      const deadline = performance.now() + ROOM_CHECK_TIMEOUT_MS;
      if (work.size >= MAX_CONCURRENT_READS || !eligible({ signal, deadline })) throw failure();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, ROOM_CHECK_TIMEOUT_MS);
      const unsubscribe = subscribeAuditAbort(signal, cancel);
      cancellations.add(cancel);
      const operation = read(url, signal, Object.freeze({ signal: controller.signal, deadline }));
      const release = () => {
        clearTimeout(timer);
        unsubscribe();
        cancellations.delete(cancel);
        work.delete(operation);
      };
      work.add(operation);
      void operation.then(release, release);
      return operation;
    } catch { return Promise.reject(failure()); }
  }

  function close(): Promise<void> {
    if (!closing) {
      closing = Promise.allSettled([...transports]).then(async () => {
        const released = (async () => identity.close())();
        await Promise.allSettled([...work, released]);
        return released;
      });
      for (const cancel of cancellations) cancel();
    }
    return closing;
  }

  return Object.freeze({ getJson, close });
}

function snapshotOptions(input: unknown, inputDependencies: unknown) {
  try {
    const options = auditFields(input, OPTION_FIELDS);
    const dependencies = auditFields(inputDependencies, DEPENDENCY_FIELDS);
    const { conversationId } = options;
    const identity = options.identity as GraphIdentity;
    const request = dependencies.request ?? https.request;
    if (typeof conversationId !== 'string' || !GROUP_CHAT_ID.test(conversationId) || typeof request !== 'function' ||
        typeof identity.assertUsable !== 'function' || typeof identity.token !== 'function' || typeof identity.close !== 'function') {
      throw new ConfigurationError();
    }
    const chatUrl = `${GRAPH_CHATS}/${encodeURIComponent(conversationId)}`;
    const urls: ReadonlySet<string> = new Set([chatUrl, `${chatUrl}/members`, `${chatUrl}/installedApps?$expand=teamsApp`]);
    return { urls, identity, request: request as typeof https.request };
  } catch { throw new ConfigurationError(); }
}

function snapshotRequest(input: unknown, urls: ReadonlySet<string>) {
  const { url, signal } = auditFields(input, REQUEST_FIELDS);
  if (typeof url !== 'string' || !urls.has(url) || !(signal instanceof AbortSignal)) throw failure();
  return { url, signal };
}

function eligible({ signal, deadline }: PolicyRequestContext): boolean {
  const now = performance.now();
  return !signalAborted(signal) && Number.isFinite(now) && Number.isFinite(deadline) && now < deadline;
}

function parseJson(chunks: readonly Buffer[]): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
}

function failure(): Error { return new Error('Graph room read unavailable'); }
