import assert from 'node:assert/strict';
import test from 'node:test';
import { askRepositoryRoleQuestion, readRepositoryRoleReply } from './repositoryRoleQuestion.js';

const scope = {
  organizationId: 'org_fixture', workspaceId: '056b63dc-ebed-48ed-85d8-02c72f623ea8',
  repositoryBindingId: '73a95988-fd64-41ba-a0b9-6c8867d03788',
  repositoryAgentId: '57f61652-a5eb-46e4-930c-9478cd4a9c31',
  endpointId: '67f61652-a5eb-46e4-930c-9478cd4a9c31', sourceFingerprint: `sha256:${'a'.repeat(64)}`,
};
const target = { endpointId: '77f61652-a5eb-46e4-930c-9478cd4a9c31',
  workspaceId: '87f61652-a5eb-46e4-930c-9478cd4a9c31', provider: 'claude', roleName: 'Verifier',
  questionCategories: ['verifier-design'], description: 'Checks bounded verifiers.', revision: 1 };

test('repository question discovers a same-binding role and dispatches a signed task-bound question', async () => {
  const calls: Array<{ method: string; route: string; body?: unknown }> = [];
  const transport = {
    signedGet: async (route: string) => {
      calls.push({ method: 'GET', route });
      return { ok: true, organizationId: scope.organizationId, correlationId: 'fixture', discovery: {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId,
        repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
        peers: [{ ...target, endpointId: scope.endpointId, workspaceId: scope.workspaceId }, target],
        limit: 50, possiblyTruncated: false } };
    },
    signedPost: async (route: string, body: unknown) => {
      calls.push({ method: 'POST', route, body });
      return { ok: true, organizationId: scope.organizationId, question: {
        questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31',
        repositoryBindingId: scope.repositoryBindingId, sourceWorkspaceId: scope.workspaceId,
        targetWorkspaceId: target.workspaceId, targetEndpointId: target.endpointId,
        category: 'verifier-design', state: 'dispatched' } };
    },
  };
  const result = await askRepositoryRoleQuestion({ transport, scope, category: 'verifier-design',
    question: 'Which invariant should this verifier enforce?' });
  assert.equal(result.state, 'dispatched');
  assert.equal(result.communicationReady, false);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST']);
  assert.deepEqual(calls[1]?.body, { workspaceId: scope.workspaceId, repositoryBindingId: scope.repositoryBindingId,
    repositoryAgentId: scope.repositoryAgentId, targetEndpointId: target.endpointId,
    category: 'verifier-design', question: 'Which invariant should this verifier enforce?', requestedResponse: 'clarification' });
});

test('repository question refuses to route to the requesting endpoint', async () => {
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, category: 'verifier-design', question: 'Review this.',
    transport: { signedPost: async () => { throw new Error('must not dispatch'); }, signedGet: async () => ({
      ok: true, organizationId: scope.organizationId, discovery: { organizationId: scope.organizationId,
        workspaceId: scope.workspaceId, repositoryBindingId: scope.repositoryBindingId,
        repositoryAgentId: scope.repositoryAgentId, peers: [{ ...target, endpointId: scope.endpointId,
          workspaceId: scope.workspaceId }], limit: 50, possiblyTruncated: false },
    }) },
  }), (error: Error) => {
    assert.match(error.message, /not sent: no other endpoint on this repository lists category "verifier-design"/);
    assert.match(error.message, /role-discover --workspace-id 056b63dc-ebed-48ed-85d8-02c72f623ea8` without --category/);
    assert.match(error.message, /go to an endpoint on another device/);
    assert.doesNotMatch(error.message, /signed same-repository contract/);
    return true;
  });
});

test('repository question names an unregistered category instead of reporting a bad signed response', async () => {
  let posts = 0;
  const transport = {
    signedPost: async () => { posts += 1; throw new Error('must not dispatch'); },
    signedGet: async () => ({ ok: true, organizationId: scope.organizationId, discovery: {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId,
      repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
      peers: [], limit: 50, possiblyTruncated: false } }),
  };
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, transport, category: 'implementation',
    question: 'Review this.' }), /not sent: no other endpoint on this repository lists category "implementation"/);
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, transport, category: 'implementation',
    question: 'Review this.', targetEndpointId: target.endpointId }),
  /not sent: the target endpoint does not list category "implementation"/);
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, transport, category: 'code_review',
    question: 'Review this.' }), /not sent: the category must be lowercase words joined by hyphens/);
  assert.equal(posts, 0);
});

test('repository question still rejects a dispatch receipt for another endpoint as a contract mismatch', async () => {
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, category: 'verifier-design', question: 'Review this.',
    transport: {
      signedGet: async () => ({ ok: true, organizationId: scope.organizationId, discovery: {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId,
        repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
        peers: [target], limit: 50, possiblyTruncated: false } }),
      signedPost: async () => ({ ok: true, organizationId: scope.organizationId, question: {
        questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31',
        repositoryBindingId: scope.repositoryBindingId, sourceWorkspaceId: scope.workspaceId,
        targetWorkspaceId: target.workspaceId, targetEndpointId: 'f7f61652-a5eb-46e4-930c-9478cd4a9c31',
        category: 'verifier-design', state: 'dispatched' } }),
    },
  }), /signed same-repository contract/);
});

test('repository question can target a specific discovered peer instead of the first match', async () => {
  const bob = { ...target, endpointId: 'f7f61652-a5eb-46e4-930c-9478cd4a9c31',
    workspaceId: 'f8f61652-a5eb-46e4-930c-9478cd4a9c31' };
  let posted: unknown;
  const result = await askRepositoryRoleQuestion({ scope, category: 'verifier-design',
    question: 'Which signed release is active?', targetEndpointId: bob.endpointId,
    transport: {
      signedGet: async () => ({ ok: true, organizationId: scope.organizationId, discovery: {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId,
        repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
        peers: [target, bob], limit: 50, possiblyTruncated: false } }),
      signedPost: async (_route, body) => {
        posted = body;
        return { ok: true, organizationId: scope.organizationId, question: {
          questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31',
          repositoryBindingId: scope.repositoryBindingId, sourceWorkspaceId: scope.workspaceId,
          targetWorkspaceId: bob.workspaceId, targetEndpointId: bob.endpointId,
          category: 'verifier-design', state: 'dispatched' } };
      },
    },
  });
  assert.equal(result.target.endpointId, bob.endpointId);
  assert.equal((posted as { targetEndpointId: string }).targetEndpointId, bob.endpointId);
});

test('repository question skips another provider of the same workspace', async () => {
  const local = { ...target, endpointId: '17f61652-a5eb-46e4-930c-9478cd4a9c31', workspaceId: scope.workspaceId };
  const posted: string[] = [];
  const ask = (targetEndpointId?: string) => askRepositoryRoleQuestion({ scope, category: 'verifier-design',
    question: 'Review this.', targetEndpointId, transport: {
      signedGet: async () => ({ ok: true, organizationId: scope.organizationId, discovery: {
        organizationId: scope.organizationId, workspaceId: scope.workspaceId,
        repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
        peers: [local, target], limit: 50, possiblyTruncated: false } }),
      signedPost: async (_route, body) => {
        posted.push((body as { targetEndpointId: string }).targetEndpointId);
        return { ok: true, organizationId: scope.organizationId, question: {
          questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31',
          repositoryBindingId: scope.repositoryBindingId, sourceWorkspaceId: scope.workspaceId,
          targetWorkspaceId: target.workspaceId, targetEndpointId: target.endpointId,
          category: 'verifier-design', state: 'dispatched' } };
      },
    } });
  assert.equal((await ask()).target.endpointId, target.endpointId);
  await assert.rejects(() => ask(local.endpointId), /not sent: the target endpoint is in this workspace/);
  assert.deepEqual(posted, [target.endpointId]);
});

test('repository question rejects an undiscovered or self endpoint before dispatch', async () => {
  let posts = 0;
  const transport = {
    signedGet: async () => ({ ok: true, organizationId: scope.organizationId, discovery: {
      organizationId: scope.organizationId, workspaceId: scope.workspaceId,
      repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
      peers: [{ ...target, endpointId: scope.endpointId, workspaceId: scope.workspaceId }, target],
      limit: 50, possiblyTruncated: false } }),
    signedPost: async () => { posts += 1; throw new Error('must not dispatch'); },
  };
  for (const [targetEndpointId, reason] of [
    [scope.endpointId, /not sent: the target endpoint is in this workspace.*on another device/],
    ['f7f61652-a5eb-46e4-930c-9478cd4a9c31', /not sent: the target endpoint does not list category "verifier-design"/],
  ] as const) {
    await assert.rejects(() => askRepositoryRoleQuestion({ scope, transport, category: 'verifier-design',
      question: 'Review this.', targetEndpointId }), reason);
  }
  assert.equal(posts, 0);
});

test('repository reply requires the original repository binding and a signed task receipt hash', async () => {
  const result = await readRepositoryRoleReply({ scope, questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31',
    transport: { signedGet: async () => ({ ok: true, organizationId: scope.organizationId, question: {
      questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', repositoryBindingId: scope.repositoryBindingId,
      sourceWorkspaceId: scope.workspaceId, state: 'answered', reply: {
        taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31', targetEndpointId: target.endpointId,
        body: 'Enforce exact receipt-to-snapshot binding.', receiptHash: `sha256:${'b'.repeat(64)}` } } }) } });
  assert.deepEqual(result, { state: 'answered', body: 'Enforce exact receipt-to-snapshot binding.',
    receiptHash: `sha256:${'b'.repeat(64)}` });
});

test('repository reply accepts bounded multiline agent answers without relaxing question input', async () => {
  for (const body of [
    'Current signed package:\n- Bundle: generation 6\n- Concept: Commercial Narrative',
    '\r\nBundle: generation 6\r\n\tConcept: Commercial Narrative\r\n',
  ]) {
    const result = await readRepositoryRoleReply({ scope, questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31',
      transport: { signedGet: async () => ({ ok: true, organizationId: scope.organizationId, question: {
        questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', repositoryBindingId: scope.repositoryBindingId,
        sourceWorkspaceId: scope.workspaceId, state: 'answered', reply: {
          taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31', targetEndpointId: target.endpointId,
          body, receiptHash: `sha256:${'b'.repeat(64)}` } } }) } });
    assert.equal(result.body, body);
  }
});

test('repository question still rejects multiline input before discovery', async () => {
  let reads = 0;
  await assert.rejects(() => askRepositoryRoleQuestion({ scope, category: 'verifier-design',
    question: 'First line\nSecond line', transport: {
      signedGet: async () => { reads += 1; throw new Error('must not discover'); },
      signedPost: async () => { throw new Error('must not dispatch'); },
    },
  }), /not sent: the question must be one line/);
  assert.equal(reads, 0);
});

test('repository reply still rejects blank, oversized and unsafe control content', async () => {
  for (const body of [' \n\t ', 'unsafe\u0000content', 'unsafe\u001bcontent', 'x'.repeat(8_001)]) {
    await assert.rejects(() => readRepositoryRoleReply({ scope,
      questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31',
      transport: { signedGet: async () => ({ ok: true, organizationId: scope.organizationId, question: {
        questionId: '97f61652-a5eb-46e4-930c-9478cd4a9c31', repositoryBindingId: scope.repositoryBindingId,
        sourceWorkspaceId: scope.workspaceId, state: 'answered', reply: {
          taskId: 'a7f61652-a5eb-46e4-930c-9478cd4a9c31', targetEndpointId: target.endpointId,
          body, receiptHash: `sha256:${'b'.repeat(64)}` } } }) } }), /same-repository contract/);
  }
});
