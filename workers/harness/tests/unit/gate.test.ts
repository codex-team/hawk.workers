import { GovernanceGate } from '../../src/application/governance/gate';
import { createPolicy } from '../../src/domain/governance/policy';
import { createBudget, DEFAULT_LIMITS } from '../../src/domain/governance/limits';
import { cleanup, MemoryAuditSink, workspaceFixture } from './fixture';

describe('gate', () => {
  let fixture: ReturnType<typeof workspaceFixture>;
  let audit: MemoryAuditSink;
  let gate: GovernanceGate;
  const amount = {
    tokens: 10,
    costUsd: 0.1,
  };
  const request = {
    tool: 'read_file' as const,
    projectId: 'p',
    environment: 'development' as const,
    path: 'file.txt',
  };

  beforeEach(() => {
    fixture = workspaceFixture();
    audit = new MemoryAuditSink();
    gate = new GovernanceGate(createPolicy(fixture.workspace, { projectId: 'p' }), { ...DEFAULT_LIMITS }, createBudget(), audit, 'run');
  });
  afterEach(() => cleanup(fixture.root));
  it('audits successful authorization', async () => {
    await gate.authorize(request);
    expect(audit.events).toEqual([ expect.objectContaining({
      type: 'authorization',
      runId: 'run',
      allowed: true,
      details: request,
    }) ]);
  });
  it('throws and audits denied authorization', async () => {
    await expect(gate.authorize({
      ...request,
      projectId: 'other',
    })).rejects.toThrow('project scope');
    expect(audit.events[0]).toMatchObject({
      allowed: false,
      details: { projectId: 'other' },
    });
  });
  it('redacts and bounds audit arguments', async () => {
    await gate.authorize({
      ...request,
      path: 'postgres://synthetic:password@host/' + 'a'.repeat(1000),
    });
    expect(audit.events[0].details.path).toContain('[REDACTED_SECRET]');
    expect(String(audit.events[0].details.path).length).toBeLessThanOrEqual(512);
  });
  it('audits admission amounts and attempt ID', async () => {
    await gate.beginAttempt(amount);
    expect(audit.events[0]).toMatchObject({
      type: 'limit',
      allowed: true,
      details: {
        attemptId: 1,
        reservedTokens: 10,
        reservedCostUsd: 0.1,
        usedTokens: 0,
        usedCostUsd: 0,
      },
    });
  });
  it('audits settlement amounts', async () => {
    await gate.finishAttempt(await gate.beginAttempt(amount), amount, true);
    expect(audit.events[1]).toMatchObject({
      details: {
        attemptId: 1,
        actualTokens: 10,
        actualCostUsd: 0.1,
        succeeded: true,
      },
    });
  });
  it('admits only one concurrent final iteration', async () => {
    gate = new GovernanceGate(createPolicy(fixture.workspace, { projectId: 'p' }), {
      ...DEFAULT_LIMITS,
      maxIterations: 1,
    }, createBudget(), audit, 'run');
    expect((await Promise.allSettled([gate.beginAttempt(amount), gate.beginAttempt(amount)])).map(result => result.status)).toEqual(['fulfilled', 'rejected']);
  });
  it('rejects invalid amounts asynchronously', async () => {
    expect((await Promise.allSettled([gate.beginAttempt({
      tokens: -1,
      costUsd: 0,
    }), gate.beginAttempt(amount)])).map(result => result.status)).toEqual(['rejected', 'fulfilled']);
  });
  it('retains the budget when admission audit fails', async () => {
    jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('offline'));
    await expect(gate.beginAttempt(amount)).rejects.toThrow('offline');
    expect(gate.budget).toEqual(createBudget());
  });
  it('recovers the queue after admission audit failure', async () => {
    jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('offline'));
    await gate.beginAttempt(amount).catch(() => undefined);
    await expect(gate.beginAttempt(amount)).resolves.toBe(1);
  });
  it('replaces reservations with actual usage', async () => {
    await gate.finishAttempt(await gate.beginAttempt(amount), {
      tokens: 4,
      costUsd: 0.04,
    }, true);
    expect(gate.budget).toEqual({
      iterations: 1,
      tokens: 4,
      costUsd: 0.04,
      consecutiveFailures: 0,
    });
  });
  it('rejects duplicate settlement without changing usage', async () => {
    const id = await gate.beginAttempt(amount);

    await gate.finishAttempt(id, amount, true);
    const before = gate.budget;

    await expect(gate.finishAttempt(id, amount, true)).rejects.toThrow('already completed');
    expect(gate.budget).toEqual(before);
  });
  it('records overruns and failures', async () => {
    await expect(gate.finishAttempt(await gate.beginAttempt(amount), {
      tokens: 11,
      costUsd: 0.1,
    }, true)).rejects.toThrow('reservation');
    expect(gate.budget).toEqual({
      iterations: 1,
      tokens: 11,
      costUsd: 0.1,
      consecutiveFailures: 1,
    });
  });
  it('denies admission after a cap overrun', async () => {
    gate = new GovernanceGate(createPolicy(fixture.workspace, { projectId: 'p' }), {
      ...DEFAULT_LIMITS,
      maxTokens: 10,
    }, createBudget(), audit, 'run');
    await gate.finishAttempt(await gate.beginAttempt(amount), {
      tokens: 11,
      costUsd: 0.1,
    }, true).catch(() => undefined);
    await expect(gate.beginAttempt(amount)).rejects.toThrow('tokens');
  });
  it('keeps actual usage after settlement audit failure', async () => {
    const id = await gate.beginAttempt(amount);

    jest.spyOn(audit, 'append').mockRejectedValueOnce(new Error('offline'));
    await expect(gate.finishAttempt(id, {
      tokens: 4,
      costUsd: 0.04,
    }, false)).rejects.toThrow('offline');
    expect(gate.budget).toEqual({
      iterations: 1,
      tokens: 4,
      costUsd: 0.04,
      consecutiveFailures: 1,
    });
  });
  it('resets failures after success', async () => {
    await gate.finishAttempt(await gate.beginAttempt(amount), amount, false);
    await gate.finishAttempt(await gate.beginAttempt(amount), amount, true);
    expect(gate.budget).toEqual({
      iterations: 2,
      tokens: 20,
      costUsd: 0.2,
      consecutiveFailures: 0,
    });
  });
  it('trips after consecutive failures', async () => {
    for (let i = 0; i < DEFAULT_LIMITS.maxConsecutiveFailures; i++) {
      await gate.finishAttempt(await gate.beginAttempt(amount), {
        tokens: 0,
        costUsd: 0,
      }, false);
    }
    await expect(gate.beginAttempt(amount)).rejects.toThrow('consecutive_failures');
    expect(gate.budget).toEqual({
      iterations: 3,
      tokens: 0,
      costUsd: 0,
      consecutiveFailures: 3,
    });
  });
  it('admits the remaining decimal cost', async () => {
    gate = new GovernanceGate(createPolicy(fixture.workspace, { projectId: 'p' }), {
      ...DEFAULT_LIMITS,
      maxCostUsd: 0.3,
    }, createBudget(), audit, 'run');
    await gate.finishAttempt(await gate.beginAttempt(amount), amount, true);
    await expect(gate.beginAttempt({
      tokens: 0,
      costUsd: 0.2,
    })).resolves.toBe(2);
  });
});
