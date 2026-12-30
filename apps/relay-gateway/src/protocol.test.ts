import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_RELAY_BODY_BYTES,
  MAX_RELAY_MESSAGE_BYTES,
  MAX_REPOSITORY_PACKAGE_CANDIDATE_BODY_BYTES,
  parseRelayRequest,
} from './protocol.js';

const request = {
  requestId: '8eca231c-e9d2-40e5-bf9c-445ddfeee094', method: 'POST',
  pathname: '/api/v1/orgs/org_customer/agent-fabric/trajectories', body: '{}',
  headers: {
    'content-type': 'application/json',
    'x-dharma-device-id': 'd327bcce-2314-4c92-a6b7-13ec5570c1ee',
    'x-dharma-session-id': '93d01b40-a824-4cb1-a8ff-aa8ec9819bb1',
    'x-dharma-message-id': '8eca231c-e9d2-40e5-bf9c-445ddfeee094',
    'x-dharma-timestamp': new Date().toISOString(), 'x-dharma-nonce': 'N0nc3_With-Enough_Entropy',
    'x-dharma-sequence': '1', 'x-dharma-signature': 'A'.repeat(86),
    'idempotency-key': '8eca231c-e9d2-40e5-bf9c-445ddfeee094',
    authorization: 'Bearer secret', cookie: 'secret',
  },
};

test('relay permits only Agent Fabric routes and strips ambient credentials', () => {
  const parsed = parseRelayRequest(request);
  assert.equal(parsed.headers.authorization, undefined);
  assert.equal(parsed.headers.cookie, undefined);
  assert.equal(parsed.headers['idempotency-key'], request.headers['idempotency-key']);
  assert.equal(parsed.pathname, request.pathname);
});

test('relay permits the repository-agent control operation', () => {
  const parsed = parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/repository-agents',
  });
  assert.equal(parsed.pathname.endsWith('/repository-agents'), true);
});

test('relay permits only signed POSTs to the exact provider-session operations', () => {
  for (const name of ['provider-sessions', 'provider-session-questions']) {
    const pathname = `/api/v1/orgs/org_customer/agent-fabric/${name}`;
    const parsed = parseRelayRequest({ ...request, pathname });
    assert.equal(parsed.pathname, pathname);
    assert.equal(parsed.headers.authorization, undefined);
    assert.equal(parsed.headers.cookie, undefined);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'GET', body: '' }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'DELETE' }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, headers: {} }), /signed_headers_required/);
    for (const suffix of ['/all', '/attach', '?admin=true']) {
      assert.throws(() => parseRelayRequest({ ...request, pathname: `${pathname}${suffix}` }), /route_not_allowed/);
    }
    assert.throws(() => parseRelayRequest({ ...request, pathname, body: 'x'.repeat(MAX_RELAY_BODY_BYTES + 1) }), /body_too_large/);
  }
});

test('relay permits only the device approval check and spend; creating, listing and revoking stay with a signed-in person', () => {
  const base = '/api/v1/orgs/org_customer/agent-fabric/approvals';
  const id = '6f1d2c3b-4a5e-4f60-8172-93a4b5c6d7e8';
  for (const pathname of [`${base}/check`, `${base}/${id}/consume`]) {
    const parsed = parseRelayRequest({ ...request, pathname });
    assert.equal(parsed.pathname, pathname);
    assert.equal(parsed.headers.authorization, undefined);
    assert.equal(parsed.headers.cookie, undefined);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'GET', body: '' }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, headers: {} }), /signed_headers_required/);
    for (const suffix of ['/all', '?admin=true']) {
      assert.throws(() => parseRelayRequest({ ...request, pathname: `${pathname}${suffix}` }), /route_not_allowed/);
    }
  }
  for (const pathname of [base, `${base}/${id}/revoke`, `${base}/${id}`, `${base}/not-an-id/consume/x`]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'GET', body: '' }), /route_not_allowed/);
  }
});

test('relay permits only the exact session-messaging routes, each with its own method', () => {
  const base = '/api/v1/orgs/org_customer/agent-fabric';
  const id = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  const posts = [`${base}/session-names/attach`, `${base}/session-messages`, `${base}/session-messages/poll`,
    ...['delivered', 'ack', 'reply'].map(leaf => `${base}/session-messages/${id}/${leaf}`)];
  const gets = [`${base}/session-names`, `${base}/session-messages/${id}/delivery`];
  for (const pathname of posts) {
    const parsed = parseRelayRequest({ ...request, pathname });
    assert.equal(parsed.pathname, pathname);
    assert.equal(parsed.headers.authorization, undefined);
    assert.equal(parsed.headers.cookie, undefined);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'GET', body: '' }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, method: 'DELETE' }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, headers: {} }), /signed_headers_required/);
    assert.throws(() => parseRelayRequest({ ...request, pathname, body: 'x'.repeat(MAX_RELAY_BODY_BYTES + 1) }), /body_too_large/);
  }
  for (const pathname of gets) {
    const parsed = parseRelayRequest({ ...request, method: 'GET', pathname, body: '' });
    assert.equal(parsed.pathname, pathname);
    assert.equal(parsed.headers.authorization, undefined);
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '{}' }), /get_body_forbidden/);
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '', headers: {} }), /signed_headers_required/);
  }
  for (const pathname of [
    `${base}/session-names/`, `${base}/session-names?name=ef`, `${base}/session-names/ef`,
    `${base}/session-names/attach/ef`, `${base}/session-names/attach?force=true`, `${base}/session-names/detach`,
    `${base}/session-messages/`, `${base}/session-messages?limit=1`, `${base}/session-messages/poll?limit=1`,
    `${base}/session-messages/${id}`, `${base}/session-messages/${id}/`, `${base}/session-messages/${id}/envelope`,
    `${base}/session-messages/${id}/delivery/x`, `${base}/session-messages/${id}/ack?x=1`,
    `${base}/session-messages/zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz/ack`, `${base}/session-messages/${id}/${id}/ack`,
    `${base}/session-messages/../session-names`, `/api/v1/orgs/org_customer/control-agent/session-names`,
    `/api/v1/orgs/org_customer/session-names`, `/api/v1/orgs/customer/agent-fabric/session-names`,
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }), /route_not_allowed/);
  }
});

test('relay permits only bounded repository collaboration and package routes', () => {
  const id = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  const other = '77f61652-a5eb-46e4-930c-9478cd4a9c31';
  const operationId = `sha256%3A${'a'.repeat(64)}`;
  for (const pathname of [
    `/api/v1/orgs/org_customer/agent-fabric/repository-source-policy?workspaceId=${id}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates/${other}?workspaceId=${id}&operationId=${operationId}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates?workspaceId=${id}&operationId=${operationId}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-roles?workspaceId=${id}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-roles?workspaceId=${id}&category=release-safety`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-questions/${other}?workspaceId=${id}`,
    `/api/v1/orgs/org_customer/agent-fabric/skills/${id}/repository-package/index?rolloutId=${other}&workspaceId=${id}&provider=codex`,
    `/api/v1/orgs/org_customer/agent-fabric/skills/${id}/repository-package/chunks?rolloutId=${other}&workspaceId=${id}&provider=claude&fileIndex=2&chunkIndex=7`,
  ]) {
    assert.doesNotThrow(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }));
  }
  for (const pathname of [
    `/api/v1/orgs/org_customer/agent-fabric/repository-source-policy?workspaceId=all`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates?workspaceId=${id}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates?workspaceId=${id}&operationId=${operationId}&admin=true`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates?workspaceId=${id}&operationId=${operationId}&workspaceId=${other}`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-roles?workspaceId=${id}&admin=true`,
    `/api/v1/orgs/org_customer/agent-fabric/repository-questions/all?workspaceId=${id}`,
    `/api/v1/orgs/org_customer/agent-fabric/skills/${id}/repository-package/chunks?rolloutId=${other}&workspaceId=${id}&provider=codex&fileIndex=-1&chunkIndex=0`,
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }), /route_not_allowed/);
  }
  for (const pathname of [
    `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/package-candidates`,
    '/api/v1/orgs/org_customer/agent-fabric/repository-roles',
    '/api/v1/orgs/org_customer/agent-fabric/repository-questions',
  ]) {
    assert.doesNotThrow(() => parseRelayRequest({ ...request, pathname }));
  }
});

test('relay permits only signed, bounded repository source reads', () => {
  const id = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  const candidateId = '77f61652-a5eb-46e4-930c-9478cd4a9c31';
  const prefix = `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${id}/source-inventory`;
  const blob = `${prefix}/${candidateId}/blobs/sha256%3A${'a'.repeat(64)}`;
  for (const pathname of [
    `${prefix}?workspaceId=${id}`,
    `${prefix}?workspaceId=${id}&restoration=true`,
    `${prefix}?workspaceId=${id}&restoration=true&restorationOperationId=sha256%3A${'b'.repeat(64)}`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md&restoration=true`,
    `${blob}?workspaceId=${id}&path=approved+reports%2Fnotes%23one.md`,
  ]) {
    assert.doesNotThrow(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }));
    assert.throws(() => parseRelayRequest({ ...request, method: 'POST', pathname }), /route_not_allowed/);
  }
  for (const pathname of [
    prefix,
    `${prefix}?workspaceId=all`,
    `${prefix}?workspaceId=${id}&admin=true`,
    `${prefix}?workspaceId=${id}&restoration=false`,
    `${prefix}?workspaceId=${id}&restoration=true&restoration=true`,
    `${prefix}?workspaceId=${id}&restorationOperationId=sha256%3A${'b'.repeat(64)}`,
    `${prefix}?workspaceId=${id}&restoration=true&restorationOperationId=all`,
    `${prefix}?workspaceId=${id}&restoration=true&restorationOperationId=sha256%3A${'b'.repeat(64)}&admin=true`,
    `${blob}?workspaceId=${id}`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md&restoration=false`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md&restoration=true&restorationOperationId=sha256%3A${'b'.repeat(64)}`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md&admin=true`,
    `${blob}?path=skills%2Fcodex%2FSKILL.md&workspaceId=${id}`,
    `${blob}?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md/raw`,
    `${prefix}/${candidateId}/blobs/all?workspaceId=${id}&path=skills%2Fcodex%2FSKILL.md`,
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }), /route_not_allowed/);
  }
  assert.throws(() => parseRelayRequest({ ...request, method: 'GET',
    pathname: `${prefix}?workspaceId=${id}`, body: '{}' }), /get_body_forbidden/);
});

test('repository operation fencing permits only a signed metadata POST capped at four KiB', () => {
  const path = '/api/v1/orgs/org_customer/agent-fabric/repository-agents/d327bcce-2314-4c92-a6b7-13ec5570c1ee/package-candidates/fence';
  assert.doesNotThrow(() => parseRelayRequest({ ...request, pathname: path, body: 'x'.repeat(4096) }));
  assert.throws(() => parseRelayRequest({ ...request, pathname: path, body: 'x'.repeat(4097) }), /body_too_large/);
  for (const pathname of [path + '?admin=true', path + '/all', path + '/', path.replace('/fence', '/cancel')]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
  }
  assert.throws(() => parseRelayRequest({ ...request, pathname: path, method: 'GET', body: '' }), /route_not_allowed/);
  assert.throws(() => parseRelayRequest({ ...request, pathname: path, headers: {} }), /signed_headers_required/);
});

test('relay permits only the bounded trajectory-head reconciliation route', () => {
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/trajectories/head',
  }));
  for (const pathname of [
    '/api/v1/orgs/org_customer/agent-fabric/trajectories/all/head',
    '/api/v1/orgs/org_customer/agent-fabric/trajectories/head/raw',
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
  }
});

test('relay permits only the bounded control-agent read and chat surface', () => {
  const sessionId = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  for (const pathname of [
    '/api/v1/orgs/org_customer/control-agent/sessions',
    `/api/v1/orgs/org_customer/control-agent/sessions/${sessionId}/messages`,
  ]) {
    assert.doesNotThrow(() => parseRelayRequest({ ...request, pathname }));
  }
  for (const pathname of [
    '/api/v1/orgs/org_customer/control-agent/sessions',
    `/api/v1/orgs/org_customer/control-agent/sessions?sessionId=${sessionId}`,
    `/api/v1/orgs/org_customer/control-agent/sessions/${sessionId}/events?afterSequence=12`,
  ]) {
    assert.doesNotThrow(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }));
  }
  assert.throws(() => parseRelayRequest({
    ...request,
    method: 'GET',
    pathname: '/api/v1/orgs/org_customer/control-agent/sessions',
    body: '{}',
  }), /get_body_forbidden/);
  for (const pathname of [
    '/api/v1/orgs/org_customer/control-agent/tool-calls/all/approve',
    `/api/v1/orgs/org_customer/control-agent/sessions/${sessionId}/events?afterSequence=-1`,
    `/api/v1/orgs/org_customer/control-agent/sessions/${sessionId}/messages?admin=true`,
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, method: 'GET', pathname, body: '' }), /route_not_allowed/);
  }
});

test('relay rejects arbitrary HQ, worker, and admin paths', () => {
  for (const pathname of ['/api/admin', '/api/workers/agent-executor', '/api/v1/orgs/org_customer/managed-agents']) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
  }
});

test('relay accepts bundle-qualified skill receipts', () => {
  const parsed = parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/skills/d327bcce-2314-4c92-a6b7-13ec5570c1ee/receipts',
  });
  assert.match(parsed.pathname, /skills\/d327bcce.*\/receipts$/);
});

test('relay accepts only UUID-scoped action enforcement receipts', () => {
  const decisionId = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    pathname: `/api/v1/orgs/org_customer/agent-fabric/decisions/${decisionId}/enforcements`,
  }));
  for (const pathname of [
    '/api/v1/orgs/org_customer/agent-fabric/decisions/all/enforcements',
    `/api/v1/orgs/org_customer/agent-fabric/decisions/${decisionId}/enforcements/replay`,
    `/api/v1/orgs/org_customer/agent-fabric/decisions/${decisionId}`,
  ]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname }), /route_not_allowed/);
  }
});

test('relay accepts only bounded evidence poll and response routes', () => {
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/evidence-requests/poll',
  }));
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/evidence-requests/d327bcce-2314-4c92-a6b7-13ec5570c1ee/responses',
  }));
  assert.throws(() => parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/evidence-requests/all/raw',
  }), /route_not_allowed/);
});

test('relay accepts only the exact release check of an enrolled computer', () => {
  const pathname = '/api/v1/orgs/org_customer/agent-fabric/cli-release/poll';
  assert.doesNotThrow(() => parseRelayRequest({ ...request, pathname }));
  for (const refused of ['/api/v1/orgs/org_customer/agent-fabric/cli-release', `${pathname}/all`, `${pathname}?version=1`]) {
    assert.throws(() => parseRelayRequest({ ...request, pathname: refused }), /route_not_allowed/);
  }
  assert.throws(() => parseRelayRequest({ ...request, method: 'GET', body: '', pathname }), /route_not_allowed/);
});

test('relay accepts the organization capsule ceiling and rejects larger bodies', () => {
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    body: 'x'.repeat(2_000_000),
  }));
  assert.throws(() => parseRelayRequest({
    ...request,
    body: 'x'.repeat(MAX_RELAY_BODY_BYTES + 1),
  }), /body_too_large/);
});

test('relay accepts a full authorized repository snapshot only on the package-candidate route', () => {
  const repositoryAgentId = 'd327bcce-2314-4c92-a6b7-13ec5570c1ee';
  const pathname = `/api/v1/orgs/org_customer/agent-fabric/repository-agents/${repositoryAgentId}/package-candidates`;
  const body = 'x'.repeat(MAX_REPOSITORY_PACKAGE_CANDIDATE_BODY_BYTES);
  assert.doesNotThrow(() => parseRelayRequest({
    ...request,
    pathname,
    body,
  }));
  assert.throws(() => parseRelayRequest({
    ...request,
    pathname: '/api/v1/orgs/org_customer/agent-fabric/trajectories',
    body,
  }), /body_too_large/);
  assert.throws(() => parseRelayRequest({
    ...request,
    pathname,
    body: `${body}x`,
  }), /body_too_large/);
  const worstCaseEscapedEnvelope = JSON.stringify({
    ...request,
    pathname,
    body: '\\'.repeat(MAX_REPOSITORY_PACKAGE_CANDIDATE_BODY_BYTES),
  });
  assert.ok(Buffer.byteLength(worstCaseEscapedEnvelope) <= MAX_RELAY_MESSAGE_BYTES);
});

test('relay rejects incomplete, stale, and mismatched signed envelopes', () => {
  const missingTimestamp = { ...request, headers: { ...request.headers, 'x-dharma-timestamp': '' } };
  assert.throws(() => parseRelayRequest(missingTimestamp), /signed_headers_required/);
  assert.throws(() => parseRelayRequest({
    ...request, headers: { ...request.headers, 'x-dharma-timestamp': '2020-01-01T00:00:00.000Z' },
  }), /stale_signed_request/);
  assert.throws(() => parseRelayRequest({
    ...request, requestId: '7d315d8e-52b0-49b8-8627-37eb97a1040d',
  }), /request_id_mismatch/);
});
