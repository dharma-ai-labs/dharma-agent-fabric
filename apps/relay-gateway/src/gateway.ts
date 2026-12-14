import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_RELAY_MESSAGE_BYTES, parseRelayRequest, relayTarget } from './protocol.js';

export interface RelayPresence {
  ready(): boolean;
  touch(deviceId: string, sessionId: string): Promise<string | null>;
  remove(deviceId: string, expected: string | null): Promise<void>;
  close(): Promise<void>;
}

export interface RelayGatewayOptions {
  hqInternalUrl: string;
  presence: RelayPresence;
  fetch?: typeof fetch;
  log?: (stream: 'stdout' | 'stderr', line: string) => void;
}

export interface RelayGateway {
  server: Server;
  close(): void;
}

export function createRelayGateway(options: RelayGatewayOptions): RelayGateway {
  const { hqInternalUrl, presence } = options;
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
  const websocket = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_MESSAGE_BYTES, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/v1/connect') { socket.destroy(); return; }
    websocket.handleUpgrade(request, socket, head, (client) => websocket.emit('connection', client, request));
  });

  websocket.on('connection', (socket: WebSocket) => {
    sockets.add(socket);
    let lastPresence: { deviceId: string; value: string | null } | null = null;
    let chain = Promise.resolve();
    const ping = setInterval(() => { if (socket.readyState === socket.OPEN) socket.ping(); }, 25_000);
    socket.on('message', (data, binary) => {
      chain = chain.then(async () => {
        let requestId: string | null = null;
        let stage = 'parse';
        const startedAt = Date.now();
        try {
          if (binary) throw new Error('binary_not_supported');
          const rawMessage = JSON.parse(data.toString('utf8')) as { requestId?: unknown };
          if (typeof rawMessage.requestId === 'string') requestId = rawMessage.requestId;
          const message = parseRelayRequest(rawMessage);
          requestId = message.requestId;
          const deviceId = message.headers['x-dharma-device-id']!;
          const sessionId = message.headers['x-dharma-session-id']!;
          log('stdout', JSON.stringify({ level: 'info', event: 'relay.request_started', requestId, deviceId }));
          stage = 'presence';
          const value = await presence.touch(deviceId, sessionId);
          lastPresence = { deviceId, value };
          stage = 'upstream';
          const upstream = await upstreamFetch(relayTarget(hqInternalUrl, message), {
            method: message.method,
            headers: message.headers,
            body: message.method === 'GET' ? undefined : message.body,
            signal: AbortSignal.timeout(30_000),
          });
          const body = await upstream.text();
          log('stdout', JSON.stringify({
            level: 'info', event: 'relay.request_completed', requestId, deviceId,
            status: upstream.status, durationMs: Date.now() - startedAt,
          }));
          socket.send(JSON.stringify({ requestId, status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') }, body }));
        } catch (error) {
          const code = error instanceof Error ? error.message : 'relay_error';
          const status = stage === 'parse' ? 400 : 503;
          log('stderr', JSON.stringify({
            level: 'error', event: 'relay.request_failed', requestId, stage, code,
            durationMs: Date.now() - startedAt,
          }));
          socket.send(JSON.stringify({ requestId, status, body: JSON.stringify({ ok: false, error: { code, message: 'Relay request was rejected.' } }) }));
        }
      }).catch(() => undefined);
    });
    socket.on('close', () => {
      clearInterval(ping);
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
