import { GovernanceGate, GovernanceDeniedError } from '../../src/application/governance/gate';
import { createPolicy, AuthorizationRequest, authorize } from '../../src/domain/governance/policy';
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
  it('matches direct authorization with a non-enumerable project ID and keeps both allowlists isolated', async () => {
    const policy = createPolicy(fixture.workspace, { projectId: 'p' });

    Object.defineProperty(policy, 'projectId', {
      enumerable: false,
      get: () => 'p',
    });
    const expected = authorize(policy, request);

    gate = new GovernanceGate(policy, DEFAULT_LIMITS, createBudget(), audit, 'run');
    await expect(gate.authorize(request)).resolves.toEqual(expected);
    (policy.readOnlyTools as string[]).length = 0;
    (policy.allowedEnvironments as string[]).length = 0;
    await expect(gate.authorize(request)).resolves.toEqual(expected);
  });
  it('reads inherited policy fields and enumerable allowlists exactly once', async () => {
    const policy = createPolicy(fixture.workspace, { projectId: 'p' });
    const snapshotSource = Object.create(policy);
    const getters = Object.entries(policy).map(([field, value]) => {
      const get = jest.fn(() => value);
      const isList = Array.isArray(value);

      Object.defineProperty(isList ? snapshotSource : policy, field, {
        enumerable: true,
        get,
      });

      return get;
    });

    gate = new GovernanceGate(snapshotSource, DEFAULT_LIMITS, createBudget(), audit, 'run');
    await gate.authorize(request);
    for (const get of getters) {
      expect(get).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps the original run policy when the caller enables writes later', async () => {
    const policy = createPolicy(fixture.workspace, { projectId: 'p' });

    gate = new GovernanceGate(policy, DEFAULT_LIMITS, createBudget(), audit, 'run');
    policy.allowWrites = true;
    await expect(gate.authorize({
      ...request,
      tool: 'write_file',
    })).rejects.toThrow(GovernanceDeniedError);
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
    await expect(gate.authorize({
      ...request,
      path: '../postgres://synthetic:password@host/' + 'a'.repeat(1000),
    })).rejects.toThrow(GovernanceDeniedError);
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

describe('gate input and resume boundaries', () => {
  const policy = createPolicy(__dirname, { projectId: 'p' });
  const limits = {
    ...DEFAULT_LIMITS,
    maxTokens: 10,
  };
  const reservation = {
    tokens: 5,
    costUsd: 0.25,
  };
  const actual = {
    tokens: 4,
    costUsd: 0.1,
  };
  let audit: MemoryAuditSink;
  let gate: GovernanceGate;

  beforeEach(() => {
    audit = new MemoryAuditSink();
    gate = new GovernanceGate(policy, limits, createBudget(), audit, 'run');
  });

  it.each([null, undefined])('audits a missing request %s', async request => {
    await expect(gate.authorize(request)).rejects.toThrow(GovernanceDeniedError);
    expect(audit.events).toEqual([ expect.objectContaining({
      allowed: false,
      reason: 'project scope does not match the run',
      details: {},
    }) ]);
  });

  it('rejects a malformed outcome without settling or auditing it', async () => {
    const id = await gate.beginAttempt(reservation);
    const invalid = 'false' as unknown as boolean;

    await expect(gate.finishAttempt(id, actual, invalid)).rejects.toThrow('boolean');
    expect(audit.events).toHaveLength(1);
    expect(gate.budget.tokens).toBe(reservation.tokens);
    await gate.finishAttempt(id, actual, false);
    expect(gate.budget.consecutiveFailures).toBe(1);
  });

  it.each(['path', 'projectId', 'environment', 'tool'])('audits a null %s before rejecting', async field => {
    const request: AuthorizationRequest = {
      tool: 'read_file',
      projectId: 'p',
      environment: 'development',
      path: 'file.ts',
      [field]: null,
    };
    const decision = authorize(policy, request);

    await expect(gate.authorize(request)).rejects.toThrow(GovernanceDeniedError);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      allowed: false,
      reason: decision.reason,
    });
    expect(audit.events[0].details).not.toHaveProperty(field);
  });

  it.each(['environment', 'tool'])('keeps untrusted %s out of denial reasons', async field => {
    const request: AuthorizationRequest = {
      tool: 'read_file',
      projectId: 'p',
      environment: 'development',
      path: 'file.ts',
      [field]: 'Bearer synthetic-private',
    };
    const error = await gate.authorize(request).catch(reason => reason);

    expect(error).toBeInstanceOf(GovernanceDeniedError);
    expect(error.message).not.toContain('synthetic');
    expect(JSON.stringify(audit.events)).not.toContain('synthetic');
  });

  it('snapshots getter-backed usage at construction, reservation and settlement', async () => {
    const usage = Object.create({
      ...createBudget(),
      iterations: 3,
    });

    gate = new GovernanceGate(policy, limits, usage, audit, 'run');
    const id = await gate.beginAttempt(Object.create(reservation));

    expect(gate.budget).toEqual({
      ...reservation,
      iterations: 4,
      consecutiveFailures: 0,
    });
    const tokens = jest.fn(() => actual.tokens);
    const costUsd = jest.fn(() => actual.costUsd);
    const report = Object.create(null, {
      tokens: { get: tokens },
      costUsd: { get: costUsd },
    });

    await gate.finishAttempt(id, report, true);
    expect(tokens).toHaveBeenCalledTimes(1);
    expect(costUsd).toHaveBeenCalledTimes(1);
    expect(gate.budget).toEqual({
      ...actual,
      iterations: 4,
      consecutiveFailures: 0,
    });
    await expect(gate.beginAttempt({
      tokens: 20,
      costUsd: 0,
    })).rejects.toThrow('tokens');
    await expect(gate.beginAttempt({
      tokens: 0,
      costUsd: 10,
    })).rejects.toThrow('cost');
  });

  it('does not reuse a settled attempt ID on resume', async () => {
    const prior = await gate.beginAttempt(reservation);

    await gate.finishAttempt(prior, actual, true);
    const resumed = new GovernanceGate(policy, limits, gate.budget, audit, 'run');
    const remaining = {
      tokens: 6,
      costUsd: 0,
    };
    const id = await resumed.beginAttempt(remaining);

    await expect(resumed.finishAttempt(prior, actual, true)).rejects.toThrow('already completed');
    await resumed.finishAttempt(id, remaining, true);
    expect(resumed.budget.tokens).toBe(10);
  });

  it.each(['iterations', 'consecutiveFailures', 'tokens', 'costUsd'])('rejects negative restored %s', field => {
    expect(() => new GovernanceGate(policy, limits, {
      ...createBudget(),
      [field]: -1,
    }, audit, 'run')).toThrow();
  });
  it.each(Object.keys(limits))('rejects invalid %s limits', field => {
    expect(() => new GovernanceGate(policy, {
      ...limits,
      [field]: NaN,
    }, createBudget(), audit, 'run')).toThrow();
  });
  it('does not assign a denied reservation the next admitted ID', async () => {
    await expect(gate.beginAttempt({
      tokens: 11,
      costUsd: 0,
    })).rejects.toThrow('tokens');
    await expect(gate.beginAttempt(reservation)).resolves.toBe(1);
    expect(audit.events[0].details).not.toHaveProperty('attemptId');
    expect(audit.events[1].details.attemptId).toBe(1);
  });

  it('charges partial settlements exactly at the run boundary', async () => {
    for (let i = 0; i < 2; i++) {
      const id = await gate.beginAttempt({
        tokens: 0,
        costUsd: 2.24,
      });

      await gate.finishAttempt(id, {
        tokens: 0,
        costUsd: 2.22,
      }, true);
    }
    expect(gate.budget.costUsd).toBe(4.44);
    await expect(gate.beginAttempt({
      tokens: 0,
      costUsd: 0.560000001,
    })).rejects.toThrow('cost');
    await gate.beginAttempt({
      tokens: 0,
      costUsd: 0.56,
    });
    expect(gate.budget.costUsd).toBe(5);
  });

  it('charges one nanodollar over the reservation as an overrun', async () => {
    const id = await gate.beginAttempt(reservation);

    await expect(gate.finishAttempt(id, {
      tokens: 4,
      costUsd: 0.250000001,
    }, true)).rejects.toThrow('reservation');
    expect(gate.budget.costUsd).toBe(0.250000001);
  });
});
