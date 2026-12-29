import { createHarness } from '../src/application/orchestrator';
import type { RunView } from '../src/application/progress';
import { fixImplementation } from '../src/application/workflows/fix-implementation/workflow';
import { fixPlanning } from '../src/application/workflows/fix-planning/workflow';
import { InMemoryRunStore } from '../src/infrastructure/persistence/in-memory/run-store';
import { object, text } from '../src/application/workflows/shared';
import { makeDemo, request, selection } from './fixtures';

const FIRST_ARGUMENT = 2;
const USD_DECIMALS = 2;

const print = (view: RunView): void => {
  const { taskId, runId, workflow, active, status, last, outcome, usage, reserved, pendingCalls } = view;
  const prefix = [taskId, runId, workflow].join(' ');

  if (active) {
    console.log(prefix, active.operation, 'attempt', active.attempt);
  } else if (status === 'queued' && last) {
    console.log(prefix, last.operation, last.event, ...last.refs);
  } else if (outcome || status === 'waiting') {
    console.log(prefix, status, outcome ?? view.request.message, usage.tokens, 'tokens', usage.costUsd, 'USD',
      'reserved', reserved.tokens, 'tokens', reserved.costUsd, 'USD', pendingCalls ? 'incomplete' : 'settled');
  }
};

const main = async (): Promise<void> => {
  const [name, ...flags] = process.argv.slice(FIRST_ARGUMENT);

  if (name !== 'missing-stack' || flags.length > 1 || (flags.length && flags[0] !== '--implement')) {
    throw new Error('Expected missing-stack [--implement]');
  }
  console.log('Offline demo. Scripted issue, source, agents, checks and budget. No actual charges.');
  const { services, createGate } = makeDemo();
  const store = new InMemoryRunStore();
  const harness = createHarness({
    store,
    workflows: [fixPlanning(services), fixImplementation(services)],
    createGate,
    onProgress: print,
  });
  const { runId } = await harness.submit(request);

  await harness.runUntilIdle(runId);
  const view = await harness.getRunView(runId);

  if (view.outcome === 'plan_ready') {
    const [ planId ] = view.last.refs;
    const plan = (await store.read(runId)).artifacts.find(item => item.id === planId)?.data;
    const implementation = object(plan) && plan.implementation;
    const changes = object(implementation) && implementation.changes;
    const first = Array.isArray(changes) && changes[0];

    if (!object(first) || !text(first.file) || !Array.isArray(first.steps) || !text(first.steps[0])) {
      throw new Error('Missing saved plan');
    }
    console.log('Plan', planId, first.file, first.steps[0]);
    if (flags.includes('--implement')) {
      const second = await harness.submit(selection(view.taskId, planId));

      await harness.runUntilIdle(second.runId);
      const final = await harness.getRunView(second.runId);

      console.log(view.taskId, 'total', view.usage.tokens + final.usage.tokens, 'tokens',
        (view.usage.costUsd + final.usage.costUsd).toFixed(USD_DECIMALS), 'USD');
      if (final.outcome !== 'verified') {
        process.exitCode = 1;
      }
    }
  } else {
    process.exitCode = 1;
  }
};

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
