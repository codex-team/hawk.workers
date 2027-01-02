import { createHarness } from '../../src/application/orchestrator';
import { Gate, Report, Reserve } from '../../src/application/ports/calls';
import type { RunView } from '../../src/application/progress';
import type { StepHandler, WorkflowDefinition } from '../../src/application/workflows/registry';
import { InMemoryRunStore } from '../../src/infrastructure/persistence/in-memory/run-store';

const charge = {
  inputTokens: 2,
  outputTokens: 1,
  tokens: 3,
  costUsd: 0.1,
};
const amount: Reserve = {
  type: 'model',
  tokens: 3,
  costUsd: 0.1,
};
const success = {
  kind: 'valid' as const,
  event: 'done',
  artifacts: [],
};
const request = {
  key: 'id',
  workflow: 'example',
  revision: 'v1',
  input: {
    id: 'secret',
    data: { project: 'demo' },
  },
};
const makeWorkflow = (run: StepHandler['run'], requires: Reserve[] = []): WorkflowDefinition => ({
  name: 'example',
  required: [ 'op' ],
  steps: {
    op: {
      run,
      timeoutMs: 100,
    },
  },
  next: state => state.history.length
    ? {
      kind: 'complete',
      outcome: 'done',
    }
    : {
      kind: 'run',
      step: 'op',
      operation: 'op',
      requires,
    },
});

const gate = (): jest.Mocked<Gate> => ({
  fits: jest.fn().mockReturnValue(true),
  authorize: jest.fn().mockResolvedValue(undefined),
  beginAttempt: jest.fn().mockResolvedValue(1),
  finishAttempt: jest.fn().mockResolvedValue(undefined),
});

afterEach(() => {
  jest.useRealTimers();
});

it('T1 rejects duplicate, incomplete and unknown workflows before submission', async () => {
  const definition = makeWorkflow(async () => success);

  for (const workflows of [ [definition, definition], [ {
    ...definition,
    required: [ 'absent' ],
  } ] ]) {
    expect(() => createHarness({
      workflows,
      createGate: gate,
    })).toThrow();
  }
  const harness = createHarness({
    workflows: [ definition ],
    createGate: gate,
  });

  await expect(harness.submit({
    ...request,
    workflow: 'unknown',
  })).rejects.toThrow();
  const ticket = await harness.submit(request);

  expect(ticket.runId).toBe('R1');
  expect(await harness.submit(request)).toEqual(ticket);
});

it('T4 lets only one of three concurrent executors own each delayed save', async () => {
  const store = new InMemoryRunStore();
  const save = store.save.bind(store);
  const run = jest.fn().mockResolvedValue(success);
  const harness = createHarness({
    workflows: [ makeWorkflow(run) ],
    createGate: gate,
    store,
  });

  store.save = async state => {
    await new Promise(resolve => setImmediate(resolve));

    return save(state);
  };
  for (let i = 0; i < 200; i++) {
    const { runId } = await harness.submit({
      ...request,
      key: String(i),
    });

    await Promise.all([1, 2, 3].map(() => harness.runUntilIdle(runId)));
    expect((await harness.getRunView(runId)).status).toBe('completed');
  }
  expect(run).toHaveBeenCalledTimes(200);
});

it('T3 stops a free loop at 16 attempts and refuses missing transitions', async () => {
  const run = jest.fn().mockResolvedValue(success);

  for (const operation of ['op', 'missing']) {
    const workflow = makeWorkflow(run);

    workflow.next = () => ({
      kind: 'run',
      step: operation,
      operation,
      requires: [],
    });
    const harness = createHarness({
      workflows: [ workflow ],
      createGate: gate,
    });
    const { runId } = await harness.submit(request);

    await harness.runUntilIdle(runId);
    expect((await harness.getRunView(runId)).outcome).toBe(operation === 'op' ? 'limit_reached' : 'invalid_transition');
  }
  expect(run).toHaveBeenCalledTimes(16);
});

it('T2 retains internal reasons without leaking them or the input to progress', async () => {
  const store = new InMemoryRunStore();
  const workflow = makeWorkflow(async () => ({
    kind: 'permanent_error',
    reason: 'sensitive',
  }));
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: gate,
    store,
  });
  const { runId } = await harness.submit(request);

  await harness.runUntilIdle(runId);
  expect((await store.read(runId)).history[0]).toMatchObject({ reason: 'sensitive' });
  expect(JSON.stringify(await harness.getRunView(runId))).not.toMatch(/sensitive|secret/);
});

it('T4 stops before dispatch, while waiting and during a hung local operation', async () => {
  jest.useFakeTimers();
  const run = jest.fn(() => new Promise<never>(() => undefined));
  const workflow = makeWorkflow(run);
  const waiting = makeWorkflow(run);

  waiting.name = 'pause';
  waiting.next = () => ({
    kind: 'wait',
    request: 'more',
  });
  const harness = createHarness({
    workflows: [workflow, waiting],
    createGate: gate,
    graceMs: 10,
  });
  const early = await harness.submit(request);

  expect(await harness.stop(early.runId)).toBe('stopped');
  await harness.runUntilIdle(early.runId);
  const paused = await harness.submit({
    ...request,
    key: 'pause',
    workflow: 'pause',
  });

  await harness.runUntilIdle(paused.runId);
  expect(await harness.stop(paused.runId)).toBe('stopped');
  const { runId } = await harness.submit({
    ...request,
    key: 'active',
  });
  const pending = harness.runUntilIdle(runId);

  await jest.advanceTimersByTimeAsync(0);
  expect(await harness.stop(runId)).toBe('stopping');
  await jest.advanceTimersByTimeAsync(11);
  expect(await pending).toBe('stopped');
  expect(await harness.stop(runId)).toBe('stopped');
  expect(run).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it.each([
  'late report', 'late return', 'known', 'stop',
  'stop with delayed audit failure', 'stop with known usage and delayed audit failure',
])('T4 T5 settles once and never advances after %s', async mode => {
  jest.useFakeTimers();
  const budget = gate();
  const store = new InMemoryRunStore();
  const settle = jest.spyOn(store, 'settleOnce');
  const updates: RunView[] = [];
  const knownBeforeStop = mode === 'stop with known usage and delayed audit failure';
  const known = mode === 'known' || knownBeforeStop;
  const delayedAudit = mode === 'stop with delayed audit failure' || knownBeforeStop;
  const stopping = mode === 'stop' || delayedAudit;
  let rejectAudit: (error: Error) => void;
  let deliver: Report;
  let finish: (value: string) => void;
  const workflow = makeWorkflow(async (_, signal, calls) => calls.invoke({
    reserve: amount,
    execute: async (abort, report) => {
      expect(abort).toBe(signal);
      deliver = report;
      if (known) {
        report(charge);
      }

      return new Promise<string>(resolve => {
        finish = resolve;
      });
    },
    check: () => success,
  }), [ amount ]);

  if (delayedAudit) {
    budget.finishAttempt.mockImplementation(() => new Promise<never>((resolve, reject) => {
      rejectAudit = reject;
    }));
  }
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
    graceMs: 10,
    store,
    onProgress: view => {
      updates.push(view);

      return new Promise<never>(() => undefined);
    },
  });
  const { runId } = await harness.submit(request);
  const pending = harness.runUntilIdle(runId);

  await jest.advanceTimersByTimeAsync(0);
  if (stopping) {
    await harness.stop(runId);
  }
  await jest.advanceTimersByTimeAsync(112);
  await pending;
  const before = await harness.getRunView(runId);
  const count = updates.length;
  const expired = known ? 'timeout' : 'unknown_execution';

  expect(before.outcome).toBe(stopping ? 'cancelled' : expired);
  expect(before.spendingBlocked).toBe(known ? null : 'unknown_usage');
  expect(updates[count - 1]).toEqual(before);
  if (!known) {
    expect(before.pendingCalls).toBe(1);
    deliver(charge);
    deliver(charge);
  }
  if (mode !== 'late report' && !delayedAudit) {
    finish('late');
  }
  await jest.advanceTimersByTimeAsync(0);
  expect(settle).toHaveBeenCalledTimes(1);
  expect(budget.finishAttempt).toHaveBeenCalledTimes(1);
  expect(budget.finishAttempt).toHaveBeenCalledWith(1, charge, false);
  const after = await harness.getRunView(runId);

  expect(after).toMatchObject({
    status: before.status,
    outcome: before.outcome,
    version: before.version,
    spendingBlocked: before.spendingBlocked,
    usage: charge,
    pendingCalls: 0,
  });
  expect(updates.slice(count)).toEqual(known ? [] : [ after ]);
  if (delayedAudit) {
    const beforeFailure = updates.length;

    rejectAudit(new Error('private audit failure'));
    await jest.advanceTimersByTimeAsync(0);
    const failed = await harness.getRunView(runId);

    expect(failed).toEqual({
      ...after,
      spendingBlocked: 'audit_error',
    });
    expect(updates.slice(beforeFailure)).toEqual([ failed ]);
  }
  expect(JSON.stringify(updates)).not.toMatch(/secret|private audit failure/);
  expect(jest.getTimerCount()).toBe(0);
});

/** Prototype properties are lost when the result is serialized. */
class InheritedArtifacts {
  public readonly kind = 'valid';
  public readonly event = 'done';

  /** The handler sees a valid list before copying. */
  public get artifacts(): [] {
    return [];
  }
}

it.each([
  undefined, null, 'invalid', { kind: 'valid' }, { kind: 'unknown' }, new InheritedArtifacts(), {
    ...success,
    artifacts: [ {
      kind: 'uncopyable',
      data: () => undefined,
    } ],
  },
])('T4 rejects malformed handler result %p and releases the run', async value => {
  const workflow = makeWorkflow(jest.fn().mockResolvedValue(value));
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: gate,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('failed');
  expect(await harness.getRunView(runId)).toMatchObject({
    outcome: 'invalid_result',
    active: undefined,
  });
  expect(await harness.stop(runId)).toBe('failed');
  expect(await harness.runUntilIdle(runId)).toBe('failed');
});
it.each([ { kind: 'complete' }, {
  kind: 'run',
  step: 'op',
  operation: 'op',
  requires: [ null ],
} ])('T1 rejects a malformed decision %p without invoking a handler', async decision => {
  const operation = jest.fn();
  const workflow = makeWorkflow(operation);

  workflow.next = jest.fn().mockReturnValue(decision);
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: gate,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('failed');
  expect((await harness.getRunView(runId)).outcome).toBe('invalid_transition');
  expect(operation).not.toHaveBeenCalled();
});

it('T5 fails closed if the budget forecast cannot run', async () => {
  const operation = jest.fn();
  const budget = gate();

  budget.fits.mockImplementation(() => {
    throw new Error('unavailable');
  });
  const harness = createHarness({
    workflows: [ makeWorkflow(operation, [ amount ]) ],
    createGate: () => budget,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('failed');
  expect((await harness.getRunView(runId)).outcome).toBe('step_error');
  expect(operation).not.toHaveBeenCalled();
});
it('T4 rejects sparse artifacts without stranding a running task', async () => {
  const workflow = makeWorkflow(async () => ({
    ...success,
    artifacts: new Array(1),
  }));
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: gate,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('failed');
  expect((await harness.getRunView(runId)).outcome).toBe('invalid_result');
  expect(await harness.stop(runId)).toBe('failed');
});

it.each(['observer', 'admission', 'provider'])('T4 respects a deadline elapsed during %s without waiting for the timer tick', async phase => {
  jest.useFakeTimers();
  const budget = gate();
  const advance = (): void => jest.setSystemTime(Date.now() + 101);
  const sent = jest.fn();
  const workflow = makeWorkflow(async (_, signal, calls) => calls.invoke({
    reserve: amount,
    execute: async (abort, report) => {
      sent();
      if (phase === 'provider') {
        advance();
      }
      report(charge);
    },
    check: () => success,
  }), [ amount ]);

  if (phase === 'admission') {
    budget.beginAttempt.mockImplementation(async () => {
      advance();

      return 1;
    });
  }
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
    onProgress: view => {
      if (view.active && phase === 'observer') {
        advance();
      }
    },
  });
  const { runId } = await harness.submit(request);

  await harness.runUntilIdle(runId);
  expect((await harness.getRunView(runId)).outcome).toBe('timeout');
  expect(sent).toHaveBeenCalledTimes(phase === 'provider' ? 1 : 0);
  expect(budget.beginAttempt).toHaveBeenCalledTimes(phase === 'observer' ? 0 : 1);
  if (phase === 'admission') {
    expect(budget.finishAttempt).toHaveBeenCalledWith(1, expect.objectContaining({
      tokens: 0,
      costUsd: 0,
    }), false);
  }
  if (phase === 'provider') {
    expect((await harness.getRunView(runId)).usage).toEqual(charge);
  }
});

it('T4 T5 discards a valid answer during grace but settles its validated usage once', async () => {
  jest.useFakeTimers();
  const budget = gate();
  const workflow = makeWorkflow(async (_, signal, calls) => calls.invoke({
    reserve: amount,
    execute: (abort, report) => new Promise<void>(resolve => {
      abort.addEventListener('abort', () => {
        report(charge);
        resolve();
      });
    }),
    check: () => success,
  }), [ amount ]);
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
    graceMs: 10,
  });
  const { runId } = await harness.submit(request);
  const running = harness.runUntilIdle(runId);

  await jest.advanceTimersByTimeAsync(110);
  await running;
  expect(await harness.getRunView(runId)).toMatchObject({
    outcome: 'timeout',
    usage: charge,
    pendingCalls: 0,
  });
  expect(budget.finishAttempt).toHaveBeenCalledTimes(1);
  expect(budget.finishAttempt).toHaveBeenCalledWith(1, charge, true);
});
it('T5 denies an incomplete path even when every populated reservation fits', async () => {
  const operation = jest.fn().mockResolvedValue(success);
  const path = [ amount ];

  path.length++;
  const harness = createHarness({
    workflows: [ makeWorkflow(operation, path) ],
    createGate: gate,
  });
  const { runId } = await harness.submit(request);

  await harness.runUntilIdle(runId);
  expect(operation).not.toHaveBeenCalled();
  expect((await harness.getRunView(runId)).outcome).toBe('invalid_transition');
});

it.each(['model', 'tool'] as const)('T4 T5 stop during admission never sends or counts an unsent %s', async type => {
  const budget = gate();
  const reserve = {
    ...amount,
    type,
  };
  const sent = jest.fn();
  const workflow = makeWorkflow(async (_, signal, calls) => calls.invoke({
    reserve,
    execute: async (abort, report) => {
      sent();
      report(charge);
    },
    check: () => success,
  }), [ reserve ]);
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
  });
  const { runId } = await harness.submit(request);

  let stopping: Promise<string>;

  budget.beginAttempt.mockImplementation(async () => {
    queueMicrotask(() => queueMicrotask(() => {
      stopping = harness.stop(runId);
    }));

    return 1;
  });
  await harness.runUntilIdle(runId);
  await stopping;
  expect(sent).not.toHaveBeenCalled();
  expect(budget.finishAttempt).toHaveBeenCalledWith(1, expect.objectContaining({
    tokens: 0,
    costUsd: 0,
  }), false);
  expect(await harness.getRunView(runId)).toMatchObject({
    outcome: 'cancelled',
    pendingCalls: 0,
    modelCalls: 0,
    toolCalls: 0,
  });
});

it('T5 releases a reservation without a model call when stop precedes the admission reply', async () => {
  const budget = gate();
  const send = jest.fn();
  const workflow = makeWorkflow(async (_, signal, calls) => calls.invoke({
    reserve: amount,
    execute: send,
    check: () => success,
  }), [ amount ]);
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
  });
  const { runId } = await harness.submit(request);

  budget.beginAttempt.mockImplementation(async () => {
    await harness.stop(runId);

    return 1;
  });
  await harness.runUntilIdle(runId);
  expect(send).not.toHaveBeenCalled();
  expect(budget.finishAttempt).toHaveBeenCalledWith(1, expect.objectContaining({ costUsd: 0 }), false);
  expect((await harness.getRunView(runId)).modelCalls).toBe(0);
});

it.each(['before', 'after'])('T4 T5 settles a detached call reporting %s its handler fails', async timing => {
  const budget = gate();
  let deliver: Report;
  let announce: () => void;
  const started = new Promise<void>(resolve => {
    announce = resolve;
  });
  const workflow = makeWorkflow(async (_, signal, calls) => {
    const pending = calls.invoke({
      reserve: amount,
      execute: async (abort, report) => {
        deliver = report;
        if (timing === 'before') {
          report(charge);
        }
        announce();

        return new Promise<never>(() => undefined);
      },
      check: () => success,
    });
    const [ result ] = await Promise.all([pending, started.then(() => {
      throw new Error('local failure');
    })]);

    return result;
  }, [ amount ]);
  const harness = createHarness({
    workflows: [ workflow ],
    createGate: () => budget,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('failed');
  if (timing === 'after') {
    expect((await harness.getRunView(runId)).spendingBlocked).toBe('unknown_usage');
    deliver(charge);
  }
  expect(await harness.getRunView(runId)).toMatchObject({
    usage: charge,
    pendingCalls: 0,
  });
  expect(budget.finishAttempt).toHaveBeenCalledTimes(1);
  expect(budget.finishAttempt).toHaveBeenCalledWith(1, charge, false);
});
it('T1 preserves workflow methods declared on a class prototype', async () => {
  /** Methods on the prototype are part of the registration contract. */
  class Example implements WorkflowDefinition {
    public readonly name = 'example';
    public readonly required = [ 'op' ];
    public readonly steps = makeWorkflow(async () => success).steps;

    /** Read the workflow name through the instance. */
    public next(): ReturnType<WorkflowDefinition['next']> {
      return {
        kind: 'complete',
        outcome: this.name,
      };
    }
  }

  const harness = createHarness({
    workflows: [ new Example() ],
    createGate: gate,
  });
  const { runId } = await harness.submit(request);

  expect(await harness.runUntilIdle(runId)).toBe('completed');
  expect((await harness.getRunView(runId)).outcome).toBe('example');
});
