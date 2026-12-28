import { extra, makeDemo, request, selection } from '../../scripts/fixtures';
import type { RunView } from '../../src/application/progress';
import { createHarness, Harness } from '../../src/application/orchestrator';
import { fixPlanning } from '../../src/application/workflows/fix-planning/workflow';
import { fixImplementation } from '../../src/application/workflows/fix-implementation/workflow';
import { InMemoryRunStore } from '../../src/infrastructure/persistence/in-memory/run-store';

const start = async (demo = makeDemo()): Promise<{
  harness: Harness; store: InMemoryRunStore; runId: string; view: RunView; seen: string[];
}> => {
  const { services, createGate, seen } = demo;
  const store = new InMemoryRunStore();
  const harness = createHarness({
    workflows: [fixPlanning(services), fixImplementation(services)],
    store,
    createGate,
  });
  const first = await harness.submit(request);

  await harness.runUntilIdle(first.runId);
  const plan = await harness.getRunView(first.runId);

  seen.length = 0;
  const { runId } = await harness.submit(selection(first.taskId, plan.last.refs[0]));

  await harness.runUntilIdle(runId);

  return {
    harness,
    runId,
    store,
    seen,
    view: await harness.getRunView(runId),
  };
};

const patches = ['first', 'second'];

it('T7 approves one precise patch and saves a local report', async () => {
  const { view, seen, store, runId } = await start();

  expect(view).toMatchObject({
    status: 'completed',
    outcome: 'verified',
    modelCalls: 2,
    toolCalls: 1,
  });
  expect(seen).toEqual(['implement', 'checks', 'review']);
  const [patch, checks, review, report] = (await store.read(runId)).artifacts;

  expect(report.data).toEqual({
    patchId: patch.id,
    checkId: checks.id,
    reviewId: review.id,
  });
});

it('T7 retries only checks on environment failure, once per patch', async () => {
  const retry = await start(makeDemo({
    patches,
    checks: ['environment_error', 'failed', 'environment_error', 'passed'],
  }));

  expect(retry.view.outcome).toBe('verified');
  expect(retry.seen).toEqual(['implement', 'checks', 'checks', 'rewrite', 'checks', 'checks', 'review']);
  const failed = await start(makeDemo({ checks: ['environment_error', 'environment_error'] }));

  expect(failed.view.outcome).toBe('step_error');
  expect(failed.seen).toEqual(['implement', 'checks', 'checks']);
});

it('T7 reuses passed checks for one review with new context and never loops', async () => {
  for (const verdict of ['approved', 'needs_context'] as const) {
    const { harness, runId, seen, view } = await start(makeDemo({ reviews: ['needs_context', verdict] }));

    expect(view.status).toBe('waiting');
    await harness.resume(runId, view.request.id, extra);
    expect((await harness.getRunView(runId)).outcome).toBe(verdict === 'approved' ? 'verified' : 'context_missing');
    expect(seen).toEqual(['implement', 'checks', 'review', 'review+context']);
  }
});

it('T7 rejects failing checks without asking the verifier and rejects unchanged content', async () => {
  const failed = await start(makeDemo({
    patches,
    checks: ['failed', 'failed'],
  }));

  expect(failed.seen).toEqual(['implement', 'checks', 'rewrite', 'checks']);
  expect(failed.view.outcome).toBe('rejected');
  const same = await start(makeDemo({
    patches: ['same', 'same'],
    reviews: [ 'rejected' ],
  }));

  expect(same.seen).toEqual(['implement', 'checks', 'review', 'rewrite']);
  expect(same.view.outcome).toBe('rejected');
});

it('T7 keeps both versions and stops after the second rejection', async () => {
  const { view, store, runId } = await start(makeDemo({
    patches,
    checks: ['passed', 'passed'],
    reviews: ['rejected', 'rejected'],
  }));
  const items = (await store.read(runId)).artifacts;

  expect(view.outcome).toBe('rejected');
  expect(new Set(items.map(item => item.id)).size).toBe(6);
  for (const index of [0, 3]) {
    expect(items[index + 1].data).toMatchObject({ patchId: items[index].id });
    expect(items[index + 2].data).toMatchObject({
      patchId: items[index].id,
      checkId: items[index + 1].id,
    });
  }
});

it.each([5, 6])('T5 T7 forecasts the entire rewrite with %i of 8 attempts already used', async used => {
  const { seen, view } = await start(makeDemo({
    patches,
    checks: ['passed', 'passed'],
    reviews: ['rejected', 'approved'],
    available: 8 - used + 3,
  }));

  expect(seen.slice(3)).toEqual(used === 5 ? ['rewrite', 'checks', 'review'] : []);
  expect(view.outcome).toBe(used === 5 ? 'verified' : 'budget_exhausted');
});

it('T7 refuses an unaffordable initial patch, a denied check or an unaffordable environment retry', async () => {
  const short = await start(makeDemo({ available: 2 }));

  expect(short.view.outcome).toBe('budget_exhausted');
  expect(short.seen).toEqual([]);
  const denied = await start(makeDemo({ denyChecks: true }));

  expect(denied.view.outcome).toBe('access_denied');
  expect(denied.seen).toEqual([ 'implement' ]);
  const retry = await start(makeDemo({
    checks: [ 'environment_error' ],
    available: 3,
  }));

  expect(retry.view.outcome).toBe('budget_exhausted');
  expect(retry.seen).toEqual(['implement', 'checks']);
});

it('T7 rejects an inconsistent approval, a stale patch or a stale check ID', async () => {
  for (const change of [ { issues: [ 'unresolved' ] }, { patchId: 'stale' }, { checkId: 'old' } ]) {
    const demo = makeDemo();
    const review = demo.services.review;

    demo.services.review = async (input, signal, report) => {
      const originalId = input.patch.id;

      input.patch.id = 'stale';

      return {
        ...await review(input, signal, report),
        patchId: originalId,
        ...change,
      };
    };
    expect((await start(demo)).view.outcome).toBe('invalid_result');
  }
  const demo = makeDemo();
  const checks = demo.services.checks;

  demo.services.checks = async (...args) => ({
    ...await checks(...args),
    revision: 'old',
  });
  const stale = await start(demo);

  expect(stale.view.outcome).toBe('invalid_result');
  expect(stale.seen).toEqual(['implement', 'checks']);
});
it('T7 refuses to spend another review on the patch text as extra context', async () => {
  const demo = makeDemo({ reviews: ['needs_context', 'approved'] });

  demo.services.extra = {
    id: 'same',
    data: { text: 'guard stack lookup' },
  };
  const { view, seen } = await start(demo);

  expect(view.outcome).toBe('context_missing');
  expect(seen).toEqual(['implement', 'checks', 'review']);
});

it('T3 T7 keeps the original reviewer request if its source changes', async () => {
  const demo = makeDemo({ reviews: ['needs_context', 'approved'] });

  demo.services.extra = globalThis.structuredClone(extra);
  const { harness, runId, view } = await start(demo);

  demo.services.extra.data.text = 'unrelated';
  await expect(harness.resume(runId, view.request.id, demo.services.extra)).rejects.toThrow();
  expect(await harness.resume(runId, view.request.id, extra)).toBe('completed');
});
