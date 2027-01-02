import { extra, makeDemo, ready, request, samplePlan, selection } from '../../scripts/fixtures';
import { createHarness, Harness } from '../../src/application/orchestrator';
import { RunView } from '../../src/application/progress';
import { fixPlanning } from '../../src/application/workflows/fix-planning/workflow';
import { loadPlan } from '../../src/application/workflows/fix-implementation/load-plan';
import { fixImplementation } from '../../src/application/workflows/fix-implementation/workflow';
import { action, complete, event, handler, solutionOf } from '../../src/application/workflows/shared';
import { WorkflowDefinition } from '../../src/application/workflows/registry';
import type { PlanReply } from '../../src/application/workflows/services';
import { InMemoryRunStore } from '../../src/infrastructure/persistence/in-memory/run-store';

const select: WorkflowDefinition = {
  name: 'select',
  required: [ 'load-plan' ],
  steps: { 'load-plan': loadPlan },
  next: state => state.history.length ? complete('selection_valid') : action('load-plan'),
};

const start = async (demo = makeDemo(), onProgress: (view: RunView) => void = undefined): Promise<{
  harness: Harness; store: InMemoryRunStore; runId: string; taskId: string; view: RunView; seen: string[];
}> => {
  const store = new InMemoryRunStore();
  const harness = createHarness({
    workflows: [fixPlanning(demo.services), select],
    createGate: demo.createGate,
    store,
    onProgress,
  });
  const { taskId, runId } = await harness.submit(request);

  await harness.runUntilIdle(runId);
  const view = await harness.getRunView(runId);

  return {
    harness,
    taskId,
    runId,
    store,
    view,
    seen: demo.seen,
  };
};

it('T2 prints only committed progress, isolates observers and retains the entire plan', async () => {
  for (const asyncFailure of [false, true]) {
    const events: string[] = [];
    const { store, view, runId, seen } = await start(makeDemo(), progress => {
      if (progress.active) {
        events.push(progress.active.operation);
      }
      if (asyncFailure) {
        return Promise.reject(new Error('offline'));
      }
      throw new Error('offline');
    });
    const run = await store.read(runId);

    expect(events).toEqual(['load-issue', 'inspect-source', 'diagnose', 'plan']);
    expect(seen).toEqual(['read', 'source', 'plan']);
    expect(view).toMatchObject({
      outcome: 'plan_ready',
      usage: {
        tokens: 532,
        costUsd: 0.65,
      },
    });
    expect(run.artifacts.find(item => item.kind === 'plan').data).toEqual(samplePlan);
    expect(JSON.stringify(view)).not.toMatch(/backtrace|missing-stack|offline/);
  }
});

it('T2 distinguishes missing diagnosis, missing material, blocked, denied and stale evidence', async () => {
  const missing = makeDemo();
  const stale = makeDemo();
  const noExtra = makeDemo({ plans: [ { status: 'needs_context' } ] });

  missing.services.source = async revision => ({
    id: 's',
    text: 'line',
    revision,
    diagnosis: '',
  });
  stale.services.source = async () => ({
    id: 's',
    text: 'line',
    revision: 'old',
    diagnosis: 'cause',
  });
  noExtra.services.extra = undefined;
  for (const [demo, outcome, count] of [
    [missing, 'context_missing', 0], [stale, 'invalid_result', 0], [noExtra, 'context_missing', 1],
    [makeDemo({ plans: [ { status: 'blocked' } ] }), 'blocked', 1],
    [makeDemo({ reads: [ 'denied' ] }), 'access_denied', 0],
  ] as const) {
    const { view } = await start(demo);

    expect(view.outcome).toBe(outcome);
    expect(view.modelCalls).toBe(count);
  }
});

it('T2 retries only one transient read, never a permanent failure', async () => {
  for (const [demo, expected, reads] of [
    [makeDemo({ reads: ['transient_error', 'issue'] }), 'plan_ready', 2],
    [makeDemo({ reads: ['transient_error', 'transient_error'] }), 'step_error', 2],
    [makeDemo({ reads: [ 'permanent_error' ] }), 'step_error', 1],
  ] as const) {
    const { view, seen } = await start(demo);

    expect(view.outcome).toBe(expected);
    expect(seen.filter(name => name === 'read')).toHaveLength(reads);
  }
});

it.each([
  {
    ids: [ 'source' ],
    expected: 'plan_ready',
  },
  {
    ids: ['source', 'example'],
    expected: 'plan_ready',
  },
  {
    ids: [ 'example' ],
    expected: 'plan_ready',
  },
  {
    ids: [ 'foreign' ],
    expected: 'invalid_result',
  },
])('T3 validates resumed evidence $ids against the exact material provided', async ({ ids, expected }) => {
  const { harness, runId, view, seen, store } = await start(makeDemo({
    plans: [ { status: 'needs_context' }, {
      status: 'ready',
      plan: {
        ...samplePlan,
        evidenceIds: ids,
      },
    } ],
  }));
  const id = view.request.id;

  await expect(harness.resume(runId, 'old', extra)).rejects.toThrow();
  await expect(harness.resume(runId, id, request.input)).rejects.toThrow();
  const replies = await Promise.allSettled([harness.resume(runId, id, extra), harness.resume(runId, id, extra)]);

  expect(replies.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const run = await store.read(runId);

  expect(run.outcome).toBe(expected);
  expect(run.history.filter(entry => entry.kind === 'resume')).toHaveLength(1);
  expect(run.history).toHaveLength(6);
  expect(run.input).toEqual(request.input);
  expect(seen).toEqual(['read', 'source', 'plan', 'plan+context']);
});

it('T3 records resume once even at the budget boundary and limits requests for context', async () => {
  for (const available of [1, 2]) {
    const { harness, view, store, runId } = await start(makeDemo({
      plans: [ { status: 'needs_context' }, { status: 'needs_context' } ],
      available,
    }));

    await harness.resume(runId, view.request.id, extra);
    const final = await harness.getRunView(runId);

    expect(final.outcome).toBe(available === 1 ? 'budget_exhausted' : 'context_missing');
    expect(final.modelCalls).toBe(available);
    expect((await store.read(runId)).history.filter(item => item.kind === 'resume')).toHaveLength(1);
  }
});

const firstRequest = {
  status: 'needs_context' as const,
  requests: ['private event sample', 'private stack trace'],
};
const secondRequest = {
  status: 'needs_context' as const,
  requests: [ 'private template source' ],
};

it.each([
  {
    next: ready,
    outcome: 'plan_ready',
    lists: [ firstRequest.requests ],
  },
  {
    next: secondRequest,
    outcome: 'context_missing',
    lists: [firstRequest.requests, secondRequest.requests],
  },
])('T3 keeps context requests private across resume through $outcome', async ({ next, outcome, lists }) => {
  const updates: RunView[] = [];
  const demo = makeDemo({ plans: [firstRequest, next] });
  const { harness, view, runId, store } = await start(demo, update => updates.push(update));
  const waiting = await store.read(runId);

  expect(view).toMatchObject({
    status: 'waiting',
    last: {
      operation: 'plan',
      event: 'needs_context',
    },
  });
  expect(waiting.artifacts.find(item => item.kind === 'context-request')).toMatchObject({
    id: view.last.refs[0],
    stepId: view.last.id,
    data: { requests: firstRequest.requests },
  });
  await harness.resume(runId, view.request.id, extra);
  const final = await harness.getRunView(runId);

  expect(final).toMatchObject({
    status: 'completed',
    outcome,
    modelCalls: 2,
    pendingCalls: 0,
  });
  await expect(harness.resume(runId, view.request.id, extra)).rejects.toThrow();
  expect(await harness.getRunView(runId)).toEqual(final);
  const run = await store.read(runId);

  expect(run.artifacts.filter(item => item.kind === 'context-request').map(item => item.data))
    .toEqual(lists.map(requests => ({ requests })));
  expect(updates.some(update => update.status === 'waiting')).toBe(true);
  const progress = JSON.stringify([view, ...updates, final]);

  for (const marker of lists.flat()) {
    expect(progress).not.toContain(marker);
  }
});

it('T6 accepts one matching plan in a second workflow and rejects stale, foreign or mismatched selections', async () => {
  const { harness, taskId, view, store } = await start();
  const [ planId ] = view.last.refs;
  const choice = {
    ...selection(taskId, planId),
    workflow: 'select',
  };
  const sparse = [ planId ];

  sparse.length += 1;
  for (const refs of [undefined, [], new Array<string>(1), sparse, [planId, planId] ]) {
    await expect(harness.submit({
      ...choice,
      refs,
    })).rejects.toThrow();
  }
  for (const [refs, error] of [ [ [ 42 ], 'Invalid artifact reference'], ['x', 'Invalid submission'] ] as const) {
    await expect(Reflect.apply(harness.submit, harness, [ {
      ...choice,
      refs,
    } ])).rejects.toThrow(error);
  }
  const another = {
    ...request,
    key: 'other',
  };

  await expect(harness.submit({
    ...another,
    refs: [],
  })).rejects.toThrow();
  const second = await harness.submit(choice);

  expect(second).toEqual({
    taskId: 'T1',
    runId: 'R2',
  });
  expect(await harness.submit(choice)).toEqual(second);
  await harness.runUntilIdle(second.runId);
  expect((await harness.getRunView(second.runId)).outcome).toBe('selection_valid');
  const other = await harness.submit(another);

  await expect(harness.submit({
    ...choice,
    key: 'wrong',
    taskId: other.taskId,
  })).rejects.toThrow();
  await expect(harness.submit({
    ...choice,
    key: 'stale',
    revision: 'v2',
  })).rejects.toThrow();
  const source = (await store.read(view.runId)).artifacts[0];

  for (const change of [ {
    refs: [ source.id ],
    key: 'source',
  }, {
    input: request.input,
    key: 'wrong-solution',
  } ]) {
    const { runId } = await harness.submit({
      ...choice,
      ...change,
    });

    await harness.runUntilIdle(runId);
    expect((await harness.getRunView(runId)).outcome).toBe('invalid_result');
  }
});

it('T6 allows only the recommended solution even when it comes second', async () => {
  const plan = globalThis.structuredClone(samplePlan);

  plan.solutions.unshift({
    ...plan.solutions[0],
    id: 'alternative',
  });
  const { harness, taskId, view } = await start(makeDemo({
    plans: [ {
      status: 'ready',
      plan,
    } ],
  }));

  expect(view.outcome).toBe('plan_ready');
  for (const solution of ['guard', 'alternative']) {
    const choice = selection(taskId, view.last.refs[0]);
    const { runId } = await harness.submit({
      ...choice,
      key: solution,
      workflow: 'select',
      input: {
        ...choice.input,
        data: { solution },
      },
    });

    await harness.runUntilIdle(runId);
    expect(await harness.getRunView(runId)).toMatchObject({
      outcome: solution === 'guard' ? 'selection_valid' : 'invalid_result',
      modelCalls: 0,
      toolCalls: 0,
      usage: { costUsd: 0 },
    });
  }
});

it('T6 rejects a plan from an unrelated workflow or interrupted producer', async () => {
  const other = {
    ...select,
    name: 'other',
    steps: { 'load-plan': handler(async () => event('ready', 'plan', samplePlan)) },
  };
  const demo = makeDemo();
  const harness = createHarness({
    workflows: [other, select, fixPlanning(demo.services)],
    createGate: demo.createGate,
    onProgress: view => {
      if (view.workflow === 'fix-planning' && view.last?.event === 'ready') {
        return harness.stop(view.runId);
      }
    },
  });
  const root = await harness.submit({
    ...request,
    workflow: 'other',
  });

  await harness.runUntilIdle(root.runId);
  const plan = (await harness.getRunView(root.runId)).last.refs[0];
  const second = await harness.submit({
    ...selection(root.taskId, plan),
    workflow: 'select',
  });

  await expect(harness.runUntilIdle(second.runId)).resolves.toBe('failed');
  const pending = await harness.submit({
    ...request,
    key: 'pending',
  });

  expect(await harness.runUntilIdle(pending.runId)).toBe('stopped');
  const cancelled = await harness.getRunView(pending.runId);

  await expect(harness.submit({
    ...selection(pending.taskId, cancelled.last.refs[0]),
    workflow: 'select',
    key: 'cancelled',
  })).rejects.toThrow();
});
it('T6 prevents replanning another issue under the existing task before any read', async () => {
  const { harness, view, taskId, seen } = await start(makeDemo({
    reads: ['issue', 'issue'],
    plans: [ {
      status: 'ready',
      plan: samplePlan,
    }, {
      status: 'ready',
      plan: samplePlan,
    } ],
  }));
  const next = await harness.submit({
    ...request,
    taskId,
    refs: view.last.refs,
    key: 'other',
    input: {
      id: 'another-issue',
      data: { project: 'another-project' },
    },
  });

  expect(await harness.runUntilIdle(next.runId)).toBe('failed');
  expect((await harness.getRunView(next.runId)).outcome).toBe('invalid_transition');
  expect(seen).toEqual(['read', 'source', 'plan']);
});

it('T3 binds the pending planner request to one extra fragment', async () => {
  const demo = makeDemo({
    plans: [ { status: 'needs_context' }, {
      status: 'ready',
      plan: samplePlan,
    } ],
  });
  const { harness, runId, view } = await start(demo);

  demo.services.extra = {
    id: 'replacement',
    data: { text: 'unrelated' },
  };
  await expect(harness.resume(runId, view.request.id, demo.services.extra)).rejects.toThrow();
  expect(await harness.resume(runId, view.request.id, extra)).toBe('completed');
});

it('T5 treats a missing price as unknown usage instead of charging zero', async () => {
  const demo = makeDemo();

  demo.services.plan = async (_, signal, report) => {
    report({
      tokens: 532,
      inputTokens: 400,
      outputTokens: 132,
      costUsd: null,
    });

    return {
      status: 'ready',
      plan: samplePlan,
    };
  };
  const { view } = await start(demo);

  expect(view).toMatchObject({
    status: 'failed',
    outcome: 'unknown_execution',
    spendingBlocked: 'unknown_usage',
    pendingCalls: 1,
    reserved: { costUsd: 1 },
  });
});

const expectInvalidReply = async (reply: PlanReply): Promise<void> => {
  const { view, store, runId } = await start(makeDemo({ plans: [ reply ] }));

  expect(view).toMatchObject({
    status: 'failed',
    outcome: 'invalid_result',
    modelCalls: 1,
    pendingCalls: 0,
    reserved: {
      tokens: 0,
      costUsd: 0,
    },
    usage: {
      tokens: 532,
      costUsd: 0.65,
    },
  });
  const kinds = (await store.read(runId)).artifacts.map(item => item.kind);

  expect(kinds).not.toContain('plan');
  expect(kinds).not.toContain('context-request');
};

it.each([
  ['empty', [] ],
  ['sparse', new Array<string>(1)],
  ['blank', [ ' ' ] ],
  ['undefined', undefined],
])('T3 rejects an explicitly supplied %s context request list', async (_, requests) => {
  const reply = {
    status: 'needs_context' as const,
    requests,
  };

  await expectInvalidReply(reply);
});

const expectInvalidPlan = (plan: unknown): Promise<void> => expectInvalidReply({
  status: 'ready',
  plan,
});

it.each(['evidenceIds', 'solutions', 'changes', 'steps', 'checks'])('T2 T6 rejects a sparse list of %s', async field => {
  const plan = globalThis.structuredClone(samplePlan);
  const { changes, checks } = plan.implementation;
  const lists = {
    evidenceIds: plan.evidenceIds,
    solutions: plan.solutions,
    changes,
    steps: changes[0].steps,
    checks,
  };

  lists[field].length += 1;
  await expectInvalidPlan(plan);
  if (field !== 'evidenceIds') {
    expect(solutionOf(plan)).toBeUndefined();
  }
});

const [ guard ] = samplePlan.solutions;
const alternative = {
  ...guard,
  id: 'alternative',
};
const ambiguousPlan = {
  ...samplePlan,
  solutions: [guard, {
    ...guard,
    summary: 'Remove the backtrace lookup',
  } ],
};

it.each([
  ['duplicate recommended', ambiguousPlan.solutions],
  ['duplicate alternative', [guard, alternative, alternative] ],
  ['blank', [guard, {
    ...guard,
    id: ' ',
  } ] ],
])('T2 rejects a plan with a %s solution ID', async (_, solutions) => {
  await expectInvalidPlan({
    ...samplePlan,
    solutions,
  });
});

it('T6 rejects an ambiguous stored plan before implementation', async () => {
  const demo = makeDemo();
  const producer: WorkflowDefinition = {
    name: 'fix-planning',
    required: [ 'plan' ],
    steps: { plan: handler(async () => event('ready', 'plan', ambiguousPlan)) },
    next: state => state.history.length ? complete('plan_ready') : action('plan'),
  };
  const harness = createHarness({
    workflows: [producer, fixImplementation(demo.services)],
    createGate: demo.createGate,
  });
  const first = await harness.submit(request);

  await harness.runUntilIdle(first.runId);
  const view = await harness.getRunView(first.runId);

  expect(view).toMatchObject({
    status: 'completed',
    outcome: 'plan_ready',
    last: { event: 'ready' },
  });
  const second = await harness.submit(selection(first.taskId, view.last.refs[0]));

  await harness.runUntilIdle(second.runId);
  expect(await harness.getRunView(second.runId)).toMatchObject({
    status: 'failed',
    outcome: 'invalid_result',
    last: { operation: 'load-plan' },
    modelCalls: 0,
    toolCalls: 0,
    usage: {
      tokens: 0,
      costUsd: 0,
    },
  });
  expect(demo.seen).not.toContain('implement');
});

it('T2 rejects a recommendation outside the proposed solutions', async () => {
  await expectInvalidPlan({
    ...samplePlan,
    recommendedSolutionId: 'unknown',
  });
});

it('T2 rejects the old flat implementation format', async () => {
  await expectInvalidPlan({
    ...samplePlan,
    implementation: {
      solutionId: 'guard',
      steps: [ 'old step' ],
    },
  });
});

const { changes: validChanges, checks: validChecks } = samplePlan.implementation;

it.each([
  ['missing changes', undefined, validChecks],
  ['missing checks', validChanges, undefined],
  ['empty changes', [], validChecks],
  ['empty checks', validChanges, [] ],
  ['null change', [ null ], validChecks],
  ['null check', validChanges, [ null ] ],
  ['blank second file', [validChanges[0], {
    ...validChanges[1],
    file: ' ',
  } ], validChecks],
  ['empty steps', [ {
    ...validChanges[0],
    steps: [],
  } ], validChecks],
  ['blank step', [ {
    ...validChanges[0],
    steps: ['ok', ' '],
  } ], validChecks],
  ['invalid description', validChanges, [ {
    ...validChecks[0],
    description: 1,
  } ] ],
  ['blank second result', validChanges, [validChecks[0], {
    ...validChecks[0],
    expectedResult: ' ',
  } ] ],
])('T2 T6 rejects a plan with %s', async (_, changes, checks) => {
  const plan = {
    ...samplePlan,
    implementation: {
      changes,
      checks,
    },
  };

  expect(solutionOf(plan)).toBeUndefined();
  await expectInvalidPlan(plan);
});

it('T2 keeps the planner blocker private and available in history', async () => {
  const blocked = {
    status: 'blocked' as const,
    reason: 'sensitive policy decision',
  };
  const { view, store, runId } = await start(makeDemo({ plans: [ blocked ] }));

  expect(view.outcome).toBe('blocked');
  expect(JSON.stringify(await store.read(runId))).toContain(blocked.reason);
  expect(JSON.stringify(view)).not.toContain(blocked.reason);
});

it('T1 isolates a registered handler from changes to a second definition', async () => {
  const first = fixPlanning(makeDemo().services);
  const demo = makeDemo();
  const second = fixPlanning(demo.services);
  const harness = createHarness({
    workflows: [ second ],
    createGate: demo.createGate,
  });
  const original = first.steps.diagnose.run;

  try {
    first.steps.diagnose.run = async () => event('missing');
    second.steps.plan.run = async () => event('blocked');
    const { runId } = await harness.submit(request);

    await harness.runUntilIdle(runId);
    expect((await harness.getRunView(runId)).outcome).toBe('plan_ready');
  } finally {
    first.steps.diagnose.run = original;
  }
});

it('T1 isolates mutable binary plan attachments from both producer and reader', async () => {
  const attachment = new Uint8Array(new SharedArrayBuffer(2));
  const plan = {
    ...samplePlan,
    attachment,
  };
  const demo = makeDemo({
    plans: [ {
      status: 'ready',
      plan,
    } ],
  });
  const { store, runId, view } = await start(demo);
  const readPlan = async (): Promise<unknown> => (await store.read(runId)).artifacts.find(item => item.kind === 'plan').data;

  expect(view.outcome).toBe('plan_ready');
  const copy = await readPlan();

  if (typeof copy !== 'object' || !copy || !('attachment' in copy) || !(copy.attachment instanceof Uint8Array)) {
    throw new Error('Missing binary data');
  }
  copy.attachment[0] = 3;
  attachment[1] = 2;
  expect(await readPlan()).toMatchObject({ attachment: new Uint8Array(2) });
});
