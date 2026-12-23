import { createServer, type IncomingMessage, type Server } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { MAX_RELAY_MESSAGE_BYTES, parseRelayRequest, relayTarget, type RelayRequest } from './protocol.js';

export interface RelayPresence {
  ready(): boolean;
  touch(deviceId: string, sessionId: string): Promise<string | null>;
  remove(deviceId: string, expected: string | null): Promise<void>;
  close(): Promise<void>;
}

/**
 * Bounds on the work the gateway does for a request before HQ has verified its device signature.
 * The device client opens one connection per signed request, so a connection normally carries one
 * message and closes after its answer.
 */
export interface RelayLimits {
  maxConnections: number;
  maxConnectionsPerSource: number;
  maxPendingMessages: number;
  maxPendingBytes: number;
  /** Bytes received and not yet answered, across connections, including messages still arriving. */
  maxGlobalPendingBytes: number;
  maxInFlightUpstream: number;
  /** Requests one source may send to HQ in one window. */
  maxRequestsPerSource: number;
  /** Requests all sources together may send to HQ in one window. */
  maxRequests: number;
  requestWindowMs: number;
  /** Time to the first byte, and between bytes until the first complete message. */
  firstMessageMs: number;
  /** Ceiling on the time to the first complete message, however steadily bytes arrive. */
  maxMessageMs: number;
  idleMs: number;
  /** A connection that sends neither a pong nor any byte in one interval is closed. */
  pingIntervalMs: number;
  /** `X-Forwarded-For` entries, counted from the right, that trusted front ends append. 0 uses the socket address. */
  trustedProxyHops: number;
}

export const DEFAULT_RELAY_LIMITS: Readonly<RelayLimits> = Object.freeze({
  maxConnections: 1_000,
  maxConnectionsPerSource: 32,
  maxPendingMessages: 4,
  maxPendingBytes: MAX_RELAY_MESSAGE_BYTES,
  maxGlobalPendingBytes: 256 * 1_048_576,
  maxInFlightUpstream: 128,
  // An active device sends 40 to 85 requests per minute (measured 2026-12-23).
  maxRequestsPerSource: 3_000,
  maxRequests: 12_000,
  requestWindowMs: 60_000,
  firstMessageMs: 15_000,
  maxMessageMs: 300_000,
  idleMs: 120_000,
  pingIntervalMs: 25_000,
  trustedProxyHops: 1,
});

const LIMIT_ENVIRONMENT: Record<string, keyof RelayLimits> = {
  RELAY_MAX_CONNECTIONS: 'maxConnections',
  RELAY_MAX_CONNECTIONS_PER_SOURCE: 'maxConnectionsPerSource',
  RELAY_MAX_PENDING_MESSAGES: 'maxPendingMessages',
  RELAY_MAX_PENDING_BYTES: 'maxPendingBytes',
  RELAY_MAX_GLOBAL_PENDING_BYTES: 'maxGlobalPendingBytes',
  RELAY_MAX_IN_FLIGHT_UPSTREAM: 'maxInFlightUpstream',
  RELAY_MAX_REQUESTS_PER_SOURCE: 'maxRequestsPerSource',
  RELAY_MAX_REQUESTS: 'maxRequests',
  RELAY_REQUEST_WINDOW_MS: 'requestWindowMs',
  RELAY_FIRST_MESSAGE_MS: 'firstMessageMs',
  RELAY_MAX_MESSAGE_MS: 'maxMessageMs',
  RELAY_IDLE_MS: 'idleMs',
  RELAY_PING_INTERVAL_MS: 'pingIntervalMs',
  RELAY_TRUSTED_PROXY_HOPS: 'trustedProxyHops',
};

export function relayLimits(env: NodeJS.ProcessEnv = process.env): RelayLimits {
  const limits: RelayLimits = { ...DEFAULT_RELAY_LIMITS };
  for (const [name, key] of Object.entries(LIMIT_ENVIRONMENT)) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    const minimum = key === 'trustedProxyHops' ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer of at least ${minimum}.`);
    limits[key] = value;
  }
  return limits;
}

/** One source per IPv4 address and per IPv6 /64, the block one subscriber usually holds. */
export function normalizedSource(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped && isIPv4(mapped)) return mapped;
  if (!isIPv6(address)) return address;
  const [head = '', tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return `${groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * The client address for per-source limits. Each trusted front end appends the address it saw to
 * `X-Forwarded-For`, after anything the client sent, so the entry `trustedProxyHops` from the right
 * is the client (Cloud Run direct ingress: 1). With 0, or without the header, the socket address.
 */
export function relaySource(request: IncomingMessage, trustedProxyHops = DEFAULT_RELAY_LIMITS.trustedProxyHops): string {
  const forwarded = request.headers['x-forwarded-for'];
  const entries = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '')
    .split(',').map((entry) => entry.trim()).filter(Boolean);
  const chosen = trustedProxyHops > 0 ? entries.at(-trustedProxyHops) : undefined;
  return normalizedSource(chosen || request.socket.remoteAddress || 'unknown');
}

export interface RelayGatewayOptions {
  hqInternalUrl: string;
  presence: RelayPresence;
  fetch?: typeof fetch;
  log?: (stream: 'stdout' | 'stderr', line: string) => void;
  limits?: Partial<RelayLimits>;
}

export interface RelayGateway {
  server: Server;
  close(): void;
}

class RequestRefused extends Error {
  constructor(code: string, readonly status: number) { super(code); }
}

function rawBytes(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  return data.byteLength;
}

/**
 * The edge in front of HQ can refuse the gateway's address for some minutes, before HQ runs. HQ answers a 403 only with
 * JSON. The device client takes a 403 as HQ's final answer and drops the request, so an edge refusal must not look like one.
 */
function refusedByEdge(upstream: Response): boolean {
  return upstream.status === 403 && (upstream.headers.has('x-vercel-mitigated')
    || !/^application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(upstream.headers.get('content-type') ?? ''));
}

export function createRelayGateway(options: RelayGatewayOptions): RelayGateway {
  const { hqInternalUrl, presence } = options;
  const limits: RelayLimits = { ...DEFAULT_RELAY_LIMITS, ...options.limits };
  const upstreamFetch = options.fetch ?? fetch;
  const log = options.log ?? ((stream, line) => process[stream].write(`${line}\n`));
  const server = createServer((request, response) => {
    if (request.method === 'GET' && (request.url === '/health' || request.url === '/healthz')) {
      const ready = presence.ready();
      response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: ready, service: 'dharma-agent-fabric-relay', presence: ready ? 'ready' : 'unavailable' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  const sockets = new Set<WebSocket>();
  const connectionsBySource = new Map<string, number>();
  let globalPendingBytes = 0;
  let inFlightUpstream = 0;
  const requestsBySource = new Map<string, number>();
  let requests = 0;
  let windowEndsAt = 0;

  /** Counts sources, not claimed device ids: before HQ checks the signature, anyone can claim any device. */
  const admitRequest = (source: string): boolean => {
    const now = Date.now();
    if (now >= windowEndsAt) {
      windowEndsAt = now + limits.requestWindowMs;
      requestsBySource.clear();
      requests = 0;
    }
    const fromSource = requestsBySource.get(source) ?? 0;
    if (fromSource >= limits.maxRequestsPerSource || requests >= limits.maxRequests) return false;
    requestsBySource.set(source, fromSource + 1);
    requests += 1;
    return true;
  };

  const websocket = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_MESSAGE_BYTES, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/v1/connect') { socket.destroy(); return; }
    const source = relaySource(request, limits.trustedProxyHops);
    const fromSource = connectionsBySource.get(source) ?? 0;
    if (sockets.size >= limits.maxConnections || fromSource >= limits.maxConnectionsPerSource) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    connectionsBySource.set(source, fromSource + 1);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      const remaining = (connectionsBySource.get(source) ?? 1) - 1;
      if (remaining > 0) connectionsBySource.set(source, remaining);
      else connectionsBySource.delete(source);
    };
    socket.once('close', release);
    websocket.handleUpgrade(request, socket, head, (client) => {
      client.once('close', release);
      connection(client, socket, source);
    });
  });

  const connection = (socket: WebSocket, raw: Duplex, source: string) => {
    sockets.add(socket);
    let lastPresence: { deviceId: string; value: string | null } | null = null;
    let chain = Promise.resolve();
    let pendingMessages = 0;
    let pendingBytes = 0;
    // Bytes of a message still arriving, counted against the global byte limit until it completes.
    let arrivingBytes = 0;
    let lastByteAt = Date.now();
    let closed = false;
    const seenMessageIds = new Set<string>();
    const lastSequence = new Map<string, number>();

    const shut = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      socket.close(code, reason);
    };

    // Runs before the WebSocket parser, which emits a completed message from its own data listener.
    raw.prependListener('data', (chunk: Buffer) => {
      lastByteAt = Date.now();
      arrivingBytes += chunk.length;
      globalPendingBytes += chunk.length;
      if (globalPendingBytes > limits.maxGlobalPendingBytes) shut(1013, 'relay_busy');
    });
    const releaseArriving = () => {
      globalPendingBytes -= arrivingBytes;
      arrivingBytes = 0;
    };

    let alive = true;
    socket.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (socket.readyState !== socket.OPEN) return;
      if (!alive && Date.now() - lastByteAt >= limits.pingIntervalMs) { socket.terminate(); return; }
      alive = false;
      socket.ping();
    }, limits.pingIntervalMs);

    let deadline: NodeJS.Timeout | undefined;
    /**
     * Closes the connection unless a complete message arrives within `window`. With `whileArriving`,
     * a message still arriving keeps it while its bytes keep coming, up to `maxMessageMs` in all.
     */
    const armDeadline = (window: number, reason: string, whileArriving: boolean) => {
      clearTimeout(deadline);
      const armedAt = Date.now();
      const wait = (delay: number) => {
        deadline = setTimeout(() => {
          if (pendingMessages > 0 || closed) return;
          const now = Date.now();
          const quietFor = now - lastByteAt;
          const remaining = limits.maxMessageMs - (now - armedAt);
          if (whileArriving && arrivingBytes > 0 && quietFor < window && remaining > 0) {
            wait(Math.max(1, Math.min(window - quietFor, remaining)));
            return;
          }
          shut(1008, reason);
        }, delay);
      };
      wait(window);
    };
    armDeadline(limits.firstMessageMs, 'first_message_deadline', true);

    const handle = async (data: RawData, binary: boolean) => {
      let requestId: string | null = null;
      let stage = 'parse';
      const startedAt = Date.now();
      let message: RelayRequest | null = null;
      try {
        if (binary) throw new Error('binary_not_supported');
        const rawMessage = JSON.parse(data.toString('utf8')) as { requestId?: unknown };
        if (typeof rawMessage.requestId === 'string') requestId = rawMessage.requestId;
        message = parseRelayRequest(rawMessage);
        requestId = message.requestId;
        const deviceId = message.headers['x-dharma-device-id']!;
        const sessionId = message.headers['x-dharma-session-id']!;
        const sequence = Number(message.headers['x-dharma-sequence']);
        if (seenMessageIds.has(message.requestId)) throw new RequestRefused('duplicate_request', 400);
        if (sequence <= (lastSequence.get(sessionId) ?? 0)) throw new RequestRefused('non_monotonic_sequence', 400);
        if (seenMessageIds.size >= 1_024) seenMessageIds.delete(seenMessageIds.values().next().value!);
        seenMessageIds.add(message.requestId);
        lastSequence.delete(sessionId);
        lastSequence.set(sessionId, sequence);
        if (lastSequence.size > 64) lastSequence.delete(lastSequence.keys().next().value!);
        log('stdout', JSON.stringify({ level: 'info', event: 'relay.request_started', requestId, deviceId }));
        stage = 'upstream';
        if (inFlightUpstream >= limits.maxInFlightUpstream) throw new RequestRefused('relay_busy', 503);
        if (!admitRequest(source)) throw new RequestRefused('relay_rate_limited', 503);
        inFlightUpstream += 1;
        let upstream: Response;
        let body: string;
        try {
          upstream = await upstreamFetch(relayTarget(hqInternalUrl, message), {
            method: message.method,
            headers: message.headers,
            body: message.method === 'GET' ? undefined : message.body,
            signal: AbortSignal.timeout(30_000),
          });
          body = await upstream.text();
        } finally {
          inFlightUpstream -= 1;
        }
        const edgeRefused = refusedByEdge(upstream);
        log('stdout', JSON.stringify({
          level: edgeRefused ? 'warn' : 'info', event: 'relay.request_completed', requestId, deviceId,
          status: upstream.status, durationMs: Date.now() - startedAt,
          ...(edgeRefused ? { edgeRefused, mitigated: upstream.headers.get('x-vercel-mitigated')?.slice(0, 40) ?? null } : {}),
        }));
        if (edgeRefused) throw new RequestRefused('hq_edge_refused', 503);
        if (upstream.status >= 200 && upstream.status < 300) {
          // HQ has verified the device signature: only now is presence written, for that device.
          try {
            const value = await presence.touch(deviceId, sessionId);
            if (closed) void presence.remove(deviceId, value).catch(() => undefined);
            else lastPresence = { deviceId, value };
          } catch (error) {
            log('stderr', JSON.stringify({
              level: 'error', event: 'relay.presence_failed', requestId,
              code: error instanceof Error ? error.message : 'presence_error',
            }));
          }
        }
        socket.send(JSON.stringify({ requestId, status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') }, body }));
      } catch (error) {
        const code = error instanceof Error ? error.message : 'relay_error';
        const status = error instanceof RequestRefused ? error.status : stage === 'parse' ? 400 : 503;
        log('stderr', JSON.stringify({
          level: 'error', event: 'relay.request_failed', requestId, stage, code,
          durationMs: Date.now() - startedAt,
        }));
        socket.send(JSON.stringify({ requestId, status, body: JSON.stringify({ ok: false, error: { code, message: 'Relay request was rejected.' } }) }));
      }
    };

    socket.on('message', (data, binary) => {
      // The message's bytes move from "arriving" to "pending" (framing overhead is dropped).
      releaseArriving();
      if (closed) return;
      const bytes = rawBytes(data);
      if (pendingMessages + 1 > limits.maxPendingMessages || pendingBytes + bytes > limits.maxPendingBytes) {
        shut(1008, 'relay_queue_limit');
        return;
      }
      if (globalPendingBytes + bytes > limits.maxGlobalPendingBytes) {
        shut(1013, 'relay_busy');
        return;
      }
      pendingMessages += 1;
      pendingBytes += bytes;
      globalPendingBytes += bytes;
      clearTimeout(deadline);
      chain = chain.then(async () => {
        try {
          if (!closed) await handle(data, binary);
        } finally {
          pendingMessages -= 1;
          pendingBytes -= bytes;
          globalPendingBytes -= bytes;
          if (pendingMessages === 0 && !closed) armDeadline(limits.idleMs, 'idle_deadline', false);
        }
      }).catch(() => undefined);
    });
    socket.on('close', () => {
      closed = true;
      releaseArriving();
      clearInterval(ping);
      clearTimeout(deadline);
      sockets.delete(socket);
      if (lastPresence) void presence.remove(lastPresence.deviceId, lastPresence.value).catch(() => undefined);
    });
    socket.on('error', () => undefined);
  };

  return {
    server,
    close() { for (const socket of sockets) socket.close(1001, 'server_shutdown'); },
  };
}
