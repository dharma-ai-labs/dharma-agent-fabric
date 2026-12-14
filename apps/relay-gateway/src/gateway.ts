import { createServer, type IncomingMessage, type Server } from 'node:http';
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
  maxGlobalPendingBytes: number;
  maxInFlightUpstream: number;
  firstMessageMs: number;
  idleMs: number;
  pingIntervalMs: number;
  maxVerifiedSessions: number;
  verifiedSessionMs: number;
}

export const DEFAULT_RELAY_LIMITS: Readonly<RelayLimits> = Object.freeze({
  maxConnections: 1_000,
  maxConnectionsPerSource: 32,
  maxPendingMessages: 4,
  maxPendingBytes: MAX_RELAY_MESSAGE_BYTES,
  maxGlobalPendingBytes: 256 * 1_048_576,
  maxInFlightUpstream: 128,
  firstMessageMs: 15_000,
  idleMs: 120_000,
  pingIntervalMs: 25_000,
  maxVerifiedSessions: 10_000,
  verifiedSessionMs: 15 * 60_000,
});

const LIMIT_ENVIRONMENT: Record<string, keyof RelayLimits> = {
  RELAY_MAX_CONNECTIONS: 'maxConnections',
  RELAY_MAX_CONNECTIONS_PER_SOURCE: 'maxConnectionsPerSource',
  RELAY_MAX_PENDING_MESSAGES: 'maxPendingMessages',
  RELAY_MAX_PENDING_BYTES: 'maxPendingBytes',
  RELAY_MAX_GLOBAL_PENDING_BYTES: 'maxGlobalPendingBytes',
  RELAY_MAX_IN_FLIGHT_UPSTREAM: 'maxInFlightUpstream',
  RELAY_FIRST_MESSAGE_MS: 'firstMessageMs',
  RELAY_IDLE_MS: 'idleMs',
  RELAY_PING_INTERVAL_MS: 'pingIntervalMs',
};

export function relayLimits(env: NodeJS.ProcessEnv = process.env): RelayLimits {
  const limits: RelayLimits = { ...DEFAULT_RELAY_LIMITS };
  for (const [name, key] of Object.entries(LIMIT_ENVIRONMENT)) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
    limits[key] = value;
  }
  return limits;
}

/**
 * The client address for per-source limits. On Cloud Run the front end appends the address it saw
 * to `X-Forwarded-For`, after anything the client sent, so only the rightmost entry is trusted.
 */
export function relaySource(request: IncomingMessage): string {
  const forwarded = request.headers['x-forwarded-for'];
  const header = Array.isArray(forwarded) ? forwarded.at(-1) : forwarded;
  const rightmost = header?.split(',').at(-1)?.trim();
  return rightmost || request.socket.remoteAddress || 'unknown';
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
  // Device sessions HQ has accepted a request in, by `${deviceId}:${sessionId}`, oldest first. Only
  // these refresh presence before upstream; any other request writes presence only once HQ accepts it.
  const verifiedSessions = new Map<string, number>();
  const sessionVerified = (key: string) => {
    const expiresAt = verifiedSessions.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt > Date.now()) return true;
    verifiedSessions.delete(key);
    return false;
  };
  const rememberVerified = (key: string) => {
    verifiedSessions.delete(key);
    verifiedSessions.set(key, Date.now() + limits.verifiedSessionMs);
    while (verifiedSessions.size > limits.maxVerifiedSessions) verifiedSessions.delete(verifiedSessions.keys().next().value!);
  };

  const websocket = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_MESSAGE_BYTES, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/v1/connect') { socket.destroy(); return; }
    const source = relaySource(request);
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
      websocket.emit('connection', client, request);
    });
  });

  websocket.on('connection', (socket: WebSocket) => {
    sockets.add(socket);
    let lastPresence: { deviceId: string; value: string | null } | null = null;
    let chain = Promise.resolve();
    let pendingMessages = 0;
    let pendingBytes = 0;
    let closed = false;
    const seenMessageIds = new Set<string>();
    const lastSequence = new Map<string, number>();

    let alive = true;
    socket.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (socket.readyState !== socket.OPEN) return;
      if (!alive) { socket.terminate(); return; }
      alive = false;
      socket.ping();
    }, limits.pingIntervalMs);

    let deadline: NodeJS.Timeout | undefined;
    const armDeadline = (ms: number, reason: string) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (pendingMessages === 0) socket.close(1008, reason);
      }, ms);
    };
    armDeadline(limits.firstMessageMs, 'first_message_deadline');

    const shut = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      socket.close(code, reason);
    };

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
        const verifiedKey = `${deviceId}:${sessionId}`;
        const verified = sessionVerified(verifiedKey);
        if (verified) {
          stage = 'presence';
          const value = await presence.touch(deviceId, sessionId);
          lastPresence = { deviceId, value };
        }
        stage = 'upstream';
        if (inFlightUpstream >= limits.maxInFlightUpstream) throw new RequestRefused('relay_busy', 503);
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
        log('stdout', JSON.stringify({
          level: 'info', event: 'relay.request_completed', requestId, deviceId,
          status: upstream.status, durationMs: Date.now() - startedAt,
        }));
        socket.send(JSON.stringify({ requestId, status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') }, body }));
        if (upstream.status >= 200 && upstream.status < 300) {
          rememberVerified(verifiedKey);
          if (!verified) {
            // HQ has now verified the device signature: presence is written for that device only.
            try {
              const value = await presence.touch(deviceId, sessionId);
              lastPresence = { deviceId, value };
            } catch (error) {
              log('stderr', JSON.stringify({
                level: 'error', event: 'relay.presence_failed', requestId,
                code: error instanceof Error ? error.message : 'presence_error',
              }));
            }
          }
        }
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
          if (pendingMessages === 0 && !closed) armDeadline(limits.idleMs, 'idle_deadline');
        }
      }).catch(() => undefined);
    });
    socket.on('close', () => {
      closed = true;
      clearInterval(ping);
      clearTimeout(deadline);
      sockets.delete(socket);
      if (lastPresence) void presence.remove(lastPresence.deviceId, lastPresence.value).catch(() => undefined);
    });
    socket.on('error', () => undefined);
  });

  return {
    server,
    close() { for (const socket of sockets) socket.close(1001, 'server_shutdown'); },
  };
}
