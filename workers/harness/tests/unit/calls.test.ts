import { AttemptCalls } from '../../src/application/calls';
import { Gate, Reserve, RunFailure } from '../../src/application/ports/calls';
import { InMemoryRunStore } from '../../src/infrastructure/persistence/in-memory/run-store';

const reserve: Reserve = {
  type: 'model',
  tokens: 10,
  costUsd: 1,
};
const actual = {
  inputTokens: 2,
  outputTokens: 1,
  tokens: 3,
  costUsd: 0.1,
};
const ok = {
  kind: 'valid' as const,
  event: 'rejected',
  artifacts: [],
};

const setup = async (amount = reserve): Promise<{
  calls: AttemptCalls; gate: jest.Mocked<Gate>; store: InMemoryRunStore; runId: string; make(): AttemptCalls;
}> => {
  const store = new InMemoryRunStore();
  const { runId } = await store.createOnce({
    workflow: 'test',
    key: 'id',
    revision: 'v1',
    input: {
      id: 'issue',
      data: { project: 'demo' },
    },
  });
  const active = {
    id: 'a',
    step: 'test',
    operation: 'test',
    attempt: 1,
    deadline: Date.now() + 1000,
  };

  await store.save({
    ...await store.read(runId),
    status: 'running',
    active,
  });
  const gate: jest.Mocked<Gate> = {
    fits: jest.fn().mockReturnValue(true),
    authorize: jest.fn().mockResolvedValue(undefined),
    beginAttempt: jest.fn().mockResolvedValue(1),
    finishAttempt: jest.fn().mockResolvedValue(undefined),
  };
  const snapshot = await store.read(runId);
  const make = (): AttemptCalls => new AttemptCalls(store, gate, snapshot, [ amount ], new AbortController().signal);

  return {
    gate,
    calls: make(),
    make,
    store,
    runId,
  };
};

it('T5 checks the answer before closing and bills duplicate reports once', async () => {
  const { gate, calls, store, runId } = await setup();

  await calls.invoke({
    reserve,
    execute: async (_, report) => {
      report(actual);
      report(actual);

      return 'value';
    },
    check: () => {
      expect(gate.finishAttempt).not.toHaveBeenCalled();

      return ok;
    },
  });
  expect(gate.finishAttempt).toHaveBeenCalledWith(1, actual, true);
  expect(gate.finishAttempt).toHaveBeenCalledTimes(1);
  await store.settleOnce(runId, 1, actual);
  expect((await store.accounting(runId)).usage).toEqual(actual);
  await expect(store.settleOnce(runId, 1, {
    ...actual,
    costUsd: 0.2,
  })).rejects.toThrow();
  expect((await store.accounting(runId)).spendingBlocked).toBe('audit_error');
});

it('T5 closes invalid checks and agent exceptions as failures with actual usage', async () => {
  for (const throws of [true, false]) {
    const { gate, calls } = await setup();

    await expect(calls.invoke({
      reserve,
      execute: async (_, report) => {
        report(actual);
        if (throws) {
          throw new RunFailure('invalid_result');
        }
      },
      check: () => {
        throw new Error('invalid');
      },
    })).rejects.toThrow('invalid_result');
    expect(gate.finishAttempt).toHaveBeenCalledWith(1, actual, false);
  }
});

it('T5 denies tools, admission and excessive reservations before execution', async () => {
  const execute = jest.fn();
  const tool: Reserve = {
    ...reserve,
    type: 'tool',
  };
  const { calls, gate } = await setup(tool);

  gate.authorize.mockRejectedValue(new RunFailure('access_denied'));
  await expect(calls.invoke({
    reserve: tool,
    execute,
    check: () => ok,
  })).rejects.toThrow('access_denied');
  expect(gate.beginAttempt).not.toHaveBeenCalled();
  const denied = await setup();

  denied.gate.beginAttempt.mockRejectedValue(new RunFailure('budget_exhausted'));
  await expect(denied.calls.invoke({
    reserve,
    execute,
    check: () => ok,
  })).rejects.toThrow('budget_exhausted');
  expect(denied.gate.finishAttempt).not.toHaveBeenCalled();
  await expect((await setup()).calls.invoke({
    reserve: {
      ...reserve,
      costUsd: 2,
    },
    execute,
    check: () => ok,
  })).rejects.toThrow('invalid_result');
  expect(execute).not.toHaveBeenCalled();
});

it('T5 unknown usage blocks another handler and preserves the reservation', async () => {
  const { calls, gate, make, store, runId } = await setup();
  const call = {
    reserve,
    execute: jest.fn().mockResolvedValue(null),
    check: () => ok,
  };

  await expect(calls.invoke(call)).rejects.toThrow('unknown_execution');
  await expect(make().invoke(call)).rejects.toThrow('unknown_execution');
  expect(call.execute).toHaveBeenCalledTimes(1);
  expect(await store.accounting(runId)).toMatchObject({
    pendingCalls: 1,
    reserved: { costUsd: 1 },
    spendingBlocked: 'unknown_usage',
  });
  expect(gate.finishAttempt).not.toHaveBeenCalled();
});

it('T5 prevents repeated calls and accounts overages or audit failures without retry', async () => {
  for (const costUsd of [0.1, 1.1]) {
    const { calls, store, runId, gate } = await setup();

    if (costUsd < 1) {
      gate.finishAttempt.mockRejectedValue(new Error('audit'));
    }
    await expect(calls.invoke({
      reserve,
      execute: async (_, report) => report({
        ...actual,
        costUsd,
        inputTokens: null,
      }),
      check: () => ok,
    })).rejects.toThrow(costUsd < 1 ? 'step_error' : 'budget_exhausted');
    await expect(calls.invoke({
      reserve,
      execute: jest.fn(),
      check: () => ok,
    })).rejects.toThrow();
    expect(gate.finishAttempt).toHaveBeenCalledTimes(1);
    expect((await store.accounting(runId)).usage).toMatchObject({
      costUsd,
      inputTokens: null,
      tokens: 3,
    });
    expect(gate.beginAttempt).toHaveBeenCalledTimes(1);
  }
});
it('T5 accepts token pricing rounding at nanodollar precision', async () => {
  const { calls, store, runId } = await setup();
  const costUsd = 3 / 1e6 + 40 * 15 / 1e6;

  await expect(calls.invoke({
    reserve,
    execute: async (_, report) => report({
      ...actual,
      costUsd,
    }),
    check: () => ok,
  })).resolves.toEqual(ok);
  expect((await store.accounting(runId)).usage.costUsd).toBe(0.000603);
});

it('T5 invalid check output counts as failed and still settles', async () => {
  const { calls, gate } = await setup();

  await expect(calls.invoke({
    reserve,
    execute: async (_, report) => report(actual),
    check: jest.fn().mockReturnValue(undefined),
  })).rejects.toThrow('invalid_result');
  expect(gate.finishAttempt).toHaveBeenCalledWith(1, actual, false);
});
