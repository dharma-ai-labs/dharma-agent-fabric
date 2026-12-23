import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createRelayGateway, type RelayGatewayOptions, type RelayPresence } from './gateway.js';

const DEVICE = randomUUID();
const SESSION = randomUUID();
const delay = (ms: number) => new Promise((accept) => setTimeout(accept, ms));

interface Harness {
  port: number;
  touches: Array<[string, string]>;
  fetches: number;
  logs: Array<Record<string, unknown>>;
  release(): void;
}

async function start(t: TestContext, options: {
  limits?: Record<string, number>; status?: number; block?: boolean; answer?: () => Response;
} = {}): Promise<Harness> {
  let releaseAll = () => undefined as void;
  const released = new Promise<void>((accept) => { releaseAll = accept; });
  const harness: Harness = { port: 0, touches: [], fetches: 0, logs: [], release: () => releaseAll() };
  const presence: RelayPresence = {
    ready: () => true,
    touch: async (deviceId, sessionId) => { harness.touches.push([deviceId, sessionId]); return `presence-${harness.touches.length}`; },
    remove: async () => undefined,
    close: async () => undefined,
  };
  const upstream = async () => {
    harness.fetches += 1;
    if (options.block) await released;
    if (options.answer) return options.answer();
    return new Response('{"ok":true}', { status: options.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  const gateway = createRelayGateway({
    hqInternalUrl: 'http://hq.invalid', presence, fetch: upstream as typeof fetch,
    log: (_stream, line) => { harness.logs.push(JSON.parse(line)); },
    limits: options.limits,
  } as RelayGatewayOptions);
  await new Promise<void>((accept) => gateway.server.listen(0, '127.0.0.1', accept));
  harness.port = (gateway.server.address() as AddressInfo).port;
  t.after(async () => {
    releaseAll();
    gateway.close();
    gateway.server.closeAllConnections();
    await new Promise((accept) => gateway.server.close(accept));
  });
  return harness;
}

function signedRequest(sequence: number, overrides: { requestId?: string } = {}) {
  const requestId = overrides.requestId ?? randomUUID();
  return {
    requestId, method: 'POST', pathname: '/api/v1/orgs/org_test/agent-fabric/tasks/poll', body: '{}',
    headers: {
      'content-type': 'application/json', 'x-dharma-device-id': DEVICE, 'x-dharma-session-id': SESSION,
      'x-dharma-message-id': requestId, 'x-dharma-timestamp': new Date().toISOString(),
      'x-dharma-nonce': randomBytes(18).toString('base64url'), 'x-dharma-sequence': String(sequence),
      'x-dharma-signature': randomBytes(64).toString('base64url'),
    },
  };
}

function connect(port: number, options: { forwardedFor?: string; autoPong?: boolean } = {}) {
  return new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, {
    headers: options.forwardedFor ? { 'x-forwarded-for': options.forwardedFor } : {},
    autoPong: options.autoPong ?? true,
  });
}

const opened = (socket: WebSocket) => new Promise<boolean>((accept) => {
  socket.once('open', () => accept(true));
  socket.once('unexpected-response', () => accept(false));
  socket.once('error', () => accept(false));
});

const closedWithin = (socket: WebSocket, ms: number) => new Promise<number | null>((accept) => {
  const timer = setTimeout(() => accept(null), ms);
  socket.once('close', (code) => { clearTimeout(timer); accept(code); });
});

const reply = (socket: WebSocket, ms = 3_000) => new Promise<{ status: number; body: string } | null>((accept) => {
  const timer = setTimeout(() => accept(null), ms);
  socket.once('message', (data) => { clearTimeout(timer); accept(JSON.parse(String(data))); });
});

async function until(condition: () => boolean, ms = 3_000) {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await delay(10);
  return condition();
}

test('presence is written only for a device session that HQ has accepted', async (t) => {
  const refused = await start(t, { status: 401 });
  const socket = connect(refused.port);
  assert.ok(await opened(socket));
  socket.send(JSON.stringify(signedRequest(1)));
  assert.equal((await reply(socket))?.status, 401);
  await delay(50);
  assert.deepEqual(refused.touches, [], 'an unverified request never writes presence');
  socket.close();

  const accepted = await start(t);
  const verified = connect(accepted.port);
  assert.ok(await opened(verified));
  verified.send(JSON.stringify(signedRequest(1)));
  assert.equal((await reply(verified))?.status, 200);
  assert.ok(await until(() => accepted.touches.length === 1), 'an accepted request writes presence');
  assert.deepEqual(accepted.touches[0], [DEVICE, SESSION]);
  verified.close();
});

test('one connection cannot queue unbounded messages', async (t) => {
  const harness = await start(t, { block: true, limits: { maxPendingMessages: 2 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const closing = closedWithin(socket, 3_000);
  for (let sequence = 1; sequence <= 6; sequence += 1) socket.send(JSON.stringify(signedRequest(sequence)));
  assert.equal(await closing, 1008);
  assert.ok(harness.fetches <= 1, `upstream calls: ${harness.fetches}`);
});

test('upstream work is bounded across connections', async (t) => {
  const harness = await start(t, { block: true, limits: { maxInFlightUpstream: 2 } });
  const sockets = [connect(harness.port), connect(harness.port), connect(harness.port)];
  for (const socket of sockets) assert.ok(await opened(socket));
  sockets[0]!.send(JSON.stringify(signedRequest(1)));
  sockets[1]!.send(JSON.stringify(signedRequest(1)));
  assert.ok(await until(() => harness.fetches === 2));
  sockets[2]!.send(JSON.stringify(signedRequest(1)));
  const busy = await reply(sockets[2]!);
  assert.equal(busy?.status, 503);
  assert.equal(JSON.parse(busy!.body).error.code, 'relay_busy');
  assert.equal(harness.fetches, 2);
  for (const socket of sockets) socket.close();
});

test('connections are capped per source and in total', async (t) => {
  const harness = await start(t, { limits: { maxConnectionsPerSource: 2, maxConnections: 3 } });
  const first = connect(harness.port, { forwardedFor: '203.0.113.7' });
  const second = connect(harness.port, { forwardedFor: '198.51.100.1, 203.0.113.7' });
  assert.ok(await opened(first));
  assert.ok(await opened(second));
  assert.equal(await opened(connect(harness.port, { forwardedFor: '203.0.113.7' })), false, 'a third from one source is refused');
  const other = connect(harness.port, { forwardedFor: '198.51.100.9' });
  assert.ok(await opened(other), 'another source is admitted');
  assert.equal(await opened(connect(harness.port, { forwardedFor: '192.0.2.44' })), false, 'the total cap holds');
  for (const socket of [first, second, other]) socket.close();
});

test('a connection that sends nothing is closed at its first-message deadline', async (t) => {
  const harness = await start(t, { limits: { firstMessageMs: 100 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  assert.equal(await closedWithin(socket, 3_000), 1008);
});

test('a connection that stops answering pings is closed', async (t) => {
  const harness = await start(t, { limits: { pingIntervalMs: 50, firstMessageMs: 60_000 } });
  const socket = connect(harness.port, { autoPong: false });
  assert.ok(await opened(socket));
  assert.notEqual(await closedWithin(socket, 3_000), null);
});

test('duplicate and non-monotonic requests are refused before any upstream work', async (t) => {
  const harness = await start(t);
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const first = signedRequest(5);
  socket.send(JSON.stringify(first));
  assert.equal((await reply(socket))?.status, 200);
  socket.send(JSON.stringify(first));
  const duplicate = await reply(socket);
  assert.equal(duplicate?.status, 400);
  assert.equal(JSON.parse(duplicate!.body).error.code, 'duplicate_request');
  socket.send(JSON.stringify(signedRequest(4)));
  const older = await reply(socket);
  assert.equal(older?.status, 400);
  assert.equal(JSON.parse(older!.body).error.code, 'non_monotonic_sequence');
  assert.equal(harness.fetches, 1);
  socket.close();
});

test('relay limits take positive integer overrides from the environment', async () => {
  const { relayLimits, DEFAULT_RELAY_LIMITS } = await import('./gateway.js');
  assert.deepEqual(relayLimits({}), { ...DEFAULT_RELAY_LIMITS });
  assert.equal(relayLimits({ RELAY_MAX_CONNECTIONS_PER_SOURCE: '8' }).maxConnectionsPerSource, 8);
  assert.throws(() => relayLimits({ RELAY_MAX_IN_FLIGHT_UPSTREAM: '0' }), /RELAY_MAX_IN_FLIGHT_UPSTREAM/);
  assert.equal(relayLimits({ RELAY_TRUSTED_PROXY_HOPS: '0' }).trustedProxyHops, 0);
  assert.throws(() => relayLimits({ RELAY_IDLE_MS: 'soon' }), /RELAY_IDLE_MS/);
});

test('a closed connection frees its place under the per-source cap', async (t) => {
  const harness = await start(t, { limits: { maxConnectionsPerSource: 1 } });
  const first = connect(harness.port, { forwardedFor: '203.0.113.9' });
  assert.ok(await opened(first));
  const closing = closedWithin(first, 3_000);
  first.close();
  await closing;
  let admitted = false;
  for (let attempt = 0; attempt < 20 && !admitted; attempt += 1) {
    const next = connect(harness.port, { forwardedFor: '203.0.113.9' });
    admitted = await opened(next);
    if (admitted) next.close();
    else await delay(50);
  }
  assert.ok(admitted, 'the source is admitted again after its connection closes');
});

test('one connection cannot queue more bytes than its byte cap', async (t) => {
  const harness = await start(t, { block: true, limits: { maxPendingBytes: 4_096 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const closing = closedWithin(socket, 3_000);
  socket.send(JSON.stringify(signedRequest(1)));
  socket.send(JSON.stringify({ ...signedRequest(2), body: JSON.stringify({ padding: 'p'.repeat(8_000) }) }));
  assert.equal(await closing, 1008);
  assert.ok(harness.fetches <= 1);
});

test('a connection left idle after its answer is closed', async (t) => {
  const harness = await start(t, { limits: { idleMs: 150 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const closing = closedWithin(socket, 3_000);
  socket.send(JSON.stringify(signedRequest(1)));
  assert.equal((await reply(socket))?.status, 200);
  assert.equal(await closing, 1008);
});

test('a message still arriving in pieces is not cut off by the first-message deadline', async (t) => {
  const harness = await start(t, { limits: { firstMessageMs: 200 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const text = JSON.stringify(signedRequest(1));
  const pieces = 6;
  const size = Math.ceil(text.length / pieces);
  for (let index = 0; index < pieces; index += 1) {
    socket.send(text.slice(index * size, (index + 1) * size), { fin: index === pieces - 1 });
    if (index < pieces - 1) await delay(100);
  }
  assert.equal((await reply(socket))?.status, 200, 'the slow message is answered');
  socket.close();
});

test('sources are the trusted forwarded entry, with IPv6 grouped by /64', async () => {
  const { normalizedSource, relaySource } = await import('./gateway.js');
  const request = (forwarded: string | undefined, remote = '10.0.0.1') => ({
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }, socket: { remoteAddress: remote },
  }) as unknown as Parameters<typeof relaySource>[0];
  assert.equal(relaySource(request('198.51.100.1, 203.0.113.7')), '203.0.113.7');
  assert.equal(relaySource(request('198.51.100.1, 203.0.113.7, 35.191.0.1'), 2), '203.0.113.7');
  assert.equal(relaySource(request('203.0.113.7'), 0), '10.0.0.1');
  assert.equal(relaySource(request(undefined)), '10.0.0.1');
  assert.equal(normalizedSource('2001:db8:aa:bb:1:2:3:4'), normalizedSource('2001:db8:aa:bb:ffff::9'));
  assert.equal(normalizedSource('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(normalizedSource('::ffff:203.0.113.7'), '203.0.113.7');
});

test('a connection that sends only control frames is closed at the message ceiling', async (t) => {
  const harness = await start(t, { limits: { firstMessageMs: 150, maxMessageMs: 400 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const closing = closedWithin(socket, 3_000);
  const pinger = setInterval(() => { if (socket.readyState === socket.OPEN) socket.ping(); }, 50);
  t.after(() => clearInterval(pinger));
  assert.equal(await closing, 1008);
});

test('the global byte limit closes a connection that would pass it', async (t) => {
  const harness = await start(t, { block: true, limits: { maxGlobalPendingBytes: 4_096, maxPendingBytes: 65_536 } });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  const closing = closedWithin(socket, 3_000);
  socket.send(JSON.stringify({ ...signedRequest(1), body: JSON.stringify({ padding: 'p'.repeat(8_000) }) }));
  assert.equal(await closing, 1013);
  assert.equal(harness.fetches, 0);
});

async function answerFor(t: TestContext, answer: () => Response) {
  const harness = await start(t, { answer });
  const socket = connect(harness.port);
  assert.ok(await opened(socket));
  socket.send(JSON.stringify(signedRequest(1)));
  const received = await reply(socket);
  socket.close();
  assert.ok(received);
  return { harness, received, completed: harness.logs.find((line) => line.event === 'relay.request_completed') };
}

/** Sends one request on its own connection, as the device client does, and returns the answer. */
async function ask(harness: Harness, forwardedFor: string) {
  const socket = connect(harness.port, { forwardedFor });
  assert.ok(await opened(socket));
  const received = reply(socket);
  socket.send(JSON.stringify(signedRequest(1)));
  const answer = await received;
  socket.close();
  assert.ok(answer);
  return { status: answer.status, code: JSON.parse(answer.body).error?.code as string | undefined };
}

test('one source cannot send more requests to HQ than its limit, over any number of connections', async (t) => {
  const harness = await start(t, { limits: { maxRequestsPerSource: 2, maxRequests: 100 } });
  assert.equal((await ask(harness, '203.0.113.7')).status, 200);
  assert.equal((await ask(harness, '203.0.113.7')).status, 200);
  const refused = { status: 503, code: 'relay_rate_limited' };
  assert.deepEqual(await ask(harness, '203.0.113.7'), refused);
  assert.deepEqual(await ask(harness, '198.51.100.1, 203.0.113.7'), refused, 'an address the client sent does not count');
  assert.equal(harness.fetches, 2, 'a refused request never reaches HQ');
  assert.equal((await ask(harness, '198.51.100.9')).status, 200, 'another source is still served');
});

test('all sources together cannot send more requests to HQ than the total limit', async (t) => {
  const harness = await start(t, { limits: { maxRequestsPerSource: 2, maxRequests: 3 } });
  for (const source of ['203.0.113.7', '203.0.113.8', '203.0.113.9']) assert.equal((await ask(harness, source)).status, 200);
  assert.deepEqual(await ask(harness, '203.0.113.10'), { status: 503, code: 'relay_rate_limited' });
  assert.equal(harness.fetches, 3);
});

test('requests refused for one source do not use up the total limit', async (t) => {
  const harness = await start(t, { limits: { maxRequestsPerSource: 1, maxRequests: 2 } });
  assert.equal((await ask(harness, '203.0.113.7')).status, 200);
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await ask(harness, '203.0.113.7')).status, 503);
  assert.equal((await ask(harness, '198.51.100.9')).status, 200);
});

test('a source is served again in the next window', async (t) => {
  const harness = await start(t, { limits: { maxRequestsPerSource: 1, maxRequests: 100, requestWindowMs: 1_000 } });
  assert.equal((await ask(harness, '203.0.113.7')).status, 200);
  assert.equal((await ask(harness, '203.0.113.7')).status, 503);
  await delay(1_100);
  assert.equal((await ask(harness, '203.0.113.7')).status, 200);
});

test('request limits have defaults above normal device traffic and can be set from the environment', async () => {
  const { relayLimits } = await import('./gateway.js');
  const limits = relayLimits({}) as unknown as Record<string, number>;
  assert.equal(limits.requestWindowMs, 60_000);
  assert.equal(limits.maxRequestsPerSource, 3_000);
  assert.equal(limits.maxRequests, 12_000);
  const set = relayLimits({
    RELAY_MAX_REQUESTS_PER_SOURCE: '5', RELAY_MAX_REQUESTS: '6', RELAY_REQUEST_WINDOW_MS: '7',
  }) as unknown as Record<string, number>;
  assert.deepEqual([set.maxRequestsPerSource, set.maxRequests, set.requestWindowMs], [5, 6, 7]);
});

test('a refusal by the edge in front of HQ is reported as temporary, not as an answer of HQ', async (t) => {
  for (const headers of [
    { 'content-type': 'text/html', 'x-vercel-mitigated': 'deny' },
    { 'content-type': 'application/json', 'x-vercel-mitigated': 'challenge' },
    { 'content-type': 'text/plain; charset=utf-8' },
  ] as Array<Record<string, string>>) {
    const { harness, received, completed } = await answerFor(t, () => new Response('Forbidden', { status: 403, headers }));
    assert.equal(received.status, 503, JSON.stringify(headers));
    assert.equal(JSON.parse(received.body).error.code, 'hq_edge_refused');
    assert.equal(completed?.status, 403, 'the log keeps the status that was received');
    assert.equal(completed?.edgeRefused, true);
    assert.equal(completed?.mitigated, headers['x-vercel-mitigated'] ?? null);
    assert.deepEqual(harness.touches, []);
  }
});

test('a refusal by HQ itself is passed on unchanged', async (t) => {
  const body = '{"ok":false,"error":{"code":"device_revoked","message":"Revoked."}}';
  const { received, completed } = await answerFor(t, () => new Response(body, {
    status: 403, headers: { 'content-type': 'application/json; charset=utf-8' },
  }));
  assert.equal(received.status, 403);
  assert.equal(received.body, body);
  assert.equal(completed?.edgeRefused, undefined);
});

test('other answers without JSON keep their status', async (t) => {
  const { received } = await answerFor(t, () => new Response('Payload too large', {
    status: 413, headers: { 'content-type': 'text/plain' },
  }));
  assert.equal(received.status, 413);
});
