import type { Active, Artifact, Attempt, Failure, Input, Snapshot, Status, Submission } from '../domain/run/run';
import { InMemoryRunStore } from '../infrastructure/persistence/in-memory/run-store';
import { AttemptCalls } from './calls';
import { execute, Result } from './execute';
import { Gate, validAmount } from './ports/calls';
import type { RunStore, Ticket } from './ports/run-store';
import { progress, RunView } from './progress';
import { Decision, registry, WorkflowDefinition } from './workflows/registry';

const MAX_OPERATIONS = 16;

interface Dependencies {
  workflows: WorkflowDefinition[];
  createGate(runId: string): Gate;
  onProgress?(view: RunView): void;
  store?: RunStore;
  graceMs?: number;
}

export interface Harness {
  submit(request: Submission): Promise<Ticket>;
  getRunView(runId: string): Promise<RunView>;
  runUntilIdle(runId: string): Promise<Status>;
  stop(runId: string): Promise<Status>;
  resume(runId: string, requestId: string, input: Input): Promise<Status>;
}

const terminal = (state: Snapshot, outcome: string, status: Status = 'failed'): Snapshot => ({
  ...state,
  status,
  outcome,
  active: undefined,
  request: undefined,
});

const finish = (run: Snapshot, result: Result): Snapshot => {
  const { active, taskId, runId, revision } = run;
  const value = 'value' in result ? result.value : undefined;
  const artifacts: Artifact[] = value && value.kind === 'valid'
    ? value.artifacts.map(({ kind, data }, index) => ({
      kind,
      data,
      taskId,
      runId,
      revision,
      stepId: active.id,
      id: active.id + '.' + index,
    }))
    : [];
  const attempt: Attempt = {
    ...active,
    kind: 'attempt',
    refs: artifacts.map(item => item.id),
    event: value && value.kind === 'valid' ? value.event : value?.kind || 'error',
    reason: value && value.kind !== 'valid' ? value.reason : undefined,
  };

  run.history.push(attempt);
  run.artifacts.push(...artifacts);
  run.active = undefined;
  if (run.status === 'stopping') {
    return terminal(run, 'cancelled', 'stopped');
  }
  if ('error' in result) {
    return terminal(run, result.error);
  }
  if (result.value.kind === 'invalid' || result.value.kind === 'permanent_error') {
    return terminal(run, result.value.kind === 'invalid' ? 'invalid_result' : 'step_error');
  }

  return {
    ...run,
    status: 'queued',
  };
};

const decide = (workflow: WorkflowDefinition, state: Snapshot): Decision => {
  try {
    const decision = globalThis.structuredClone(workflow.next(globalThis.structuredClone(state)));
    const nonempty = (value: string): boolean => typeof value === 'string' && !!value.trim();

    switch (decision.kind) {
      case 'run':
        if (nonempty(decision.step) && nonempty(decision.operation) && Array.isArray(decision.requires) &&
          Array.from(decision.requires).every(item => validAmount(item) && (item.type === 'model' || item.type === 'tool'))) {
          return decision;
        }
        break;
      case 'wait':
        if (nonempty(decision.request)) {
          return decision;
        }
        break;
      case 'complete':
      case 'fail':
        if (nonempty(decision.outcome)) {
          return decision;
        }
    }

    return {
      kind: 'fail',
      outcome: 'invalid_transition',
    };
  } catch {
    return {
      kind: 'fail',
      outcome: 'invalid_transition',
    };
  }
};

/** @param dependencies - Definitions and adapters owned by this session. */
export const createHarness = (dependencies: Dependencies): Harness => {
  const { workflows, createGate, onProgress, store = new InMemoryRunStore(), graceMs = 1000 } = dependencies;
  const definitions = registry(workflows);
  const gates = new Map<string, Gate>();
  const stopping = new Map<string, Promise<Status>>();
  const controllers = new Map<string, AbortController>();

  const getRunView = async (id: string): Promise<RunView> => progress(await store.read(id), await store.accounting(id));
  const notify = async (id: string): Promise<void> => {
    if (onProgress) {
      try {
        const view = await getRunView(id);

        Promise.resolve(onProgress(view)).catch(() => undefined);
      } catch {
        /** An observer cannot invalidate committed work. */
      }
    }
  };
  const save = async (state: Snapshot): Promise<boolean> => {
    if (!(await store.save(state))) {
      return false;
    }
    await notify(state.runId);

    return true;
  };

  const submit = async (request: Submission): Promise<Ticket> => {
    if (!definitions.has(request.workflow)) {
      throw new Error('Unknown workflow');
    }
    const ticket = await store.createOnce(globalThis.structuredClone(request));

    if (!gates.has(ticket.runId)) {
      gates.set(ticket.runId, createGate(ticket.runId));
      await notify(ticket.runId);
    }

    return ticket;
  };

  const saveStop = async (id: string): Promise<Status> => {
    for (;;) {
      const current = await store.read(id);

      if (current.status === 'running') {
        if (await store.save({
          ...current,
          status: 'stopping',
        })) {
          controllers.get(current.active.id)?.abort();
          await notify(id);

          return 'stopping';
        }
      } else if (current.status === 'waiting' || current.status === 'queued') {
        if (await save(terminal(current, 'cancelled', 'stopped'))) {
          return 'stopped';
        }
      } else {
        return current.status;
      }
    }
  };

  /**
   * Deny new calls as soon as stop is requested, even while the store is still saving.
   *
   * @param id - Run whose active attempt is being cancelled.
   */
  const stop = (id: string): Promise<Status> => {
    const existing = stopping.get(id);

    if (existing) {
      return existing;
    }
    const pending = saveStop(id).finally(() => stopping.delete(id));

    stopping.set(id, pending);

    return pending;
  };

  const record = async (owner: Snapshot, result: Result): Promise<void> => {
    const { runId } = owner;

    for (;;) {
      if (stopping.has(runId)) {
        await stopping.get(runId);
      }
      const current = await store.read(runId);

      if (current.active?.id !== owner.active.id) {
        return;
      }
      if (current.status === 'stopping') {
        result = { error: 'timeout' };
      } else if (current.status !== 'running' || current.version !== owner.version) {
        return;
      }
      if ('error' in result && (await store.accounting(runId)).spendingBlocked === 'unknown_usage') {
        result = { error: 'unknown_execution' };
      }
      if (await save(finish(current, result))) {
        return;
      }
    }
  };

  const runOperation = async (
    state: Snapshot, decision: Extract<Decision, { kind: 'run' }>, workflow: WorkflowDefinition
  ): Promise<void> => {
    const { operation, step, requires } = decision;
    const { runId, version } = state;
    const gate = gates.get(runId);
    const handler = workflow.steps[operation];
    const attempts = state.history.filter(item => item.kind === 'attempt');
    const refuse = (code: Failure): Promise<boolean> => save(terminal(state, code));

    if (!Object.prototype.hasOwnProperty.call(workflow.steps, operation)) {
      await refuse('invalid_transition');

      return;
    }
    if (attempts.length >= MAX_OPERATIONS) {
      await refuse('limit_reached');

      return;
    }
    if (requires.length) {
      const account = await store.accounting(runId);

      if (account.spendingBlocked || account.pendingCalls) {
        await refuse(account.spendingBlocked === 'audit_error' ? 'step_error' : 'unknown_execution');

        return;
      }
      let allowed: boolean;

      try {
        allowed = gate.fits(globalThis.structuredClone(requires));
      } catch {
        await refuse('step_error');

        return;
      }
      if (!allowed) {
        await refuse('budget_exhausted');

        return;
      }
    }
    const active: Active = {
      id: runId + '.' + version,
      step,
      operation,
      deadline: Date.now() + handler.timeoutMs,
      attempt: attempts.filter(item => item.kind === 'attempt' && item.operation === operation).length + 1,
    };

    if (!(await store.save({
      ...state,
      status: 'running',
      active,
    }))) {
      return;
    }

    const owner: Snapshot = {
      ...state,
      status: 'running',
      active,
      version: version + 1,
    };
    const controller = new AbortController();

    controllers.set(active.id, controller);
    try {
      await notify(runId);
      const current = await store.read(runId);

      if (stopping.has(runId) || current.status !== 'running' || current.version !== owner.version || current.active?.id !== active.id) {
        await record(owner, { error: 'timeout' });

        return;
      }
      const calls = new AttemptCalls(store, gate, owner, requires, controller.signal, () => stopping.has(runId), notify);
      const result = await execute(handler, owner, controller, calls, graceMs);

      await record(owner, result);
    } finally {
      controllers.delete(active.id);
    }
  };

  const runUntilIdle = async (runId: string): Promise<Status> => {
    for (;;) {
      const state = await store.read(runId);

      if (state.status !== 'queued') {
        return state.status;
      }
      const workflow = definitions.get(state.workflow);
      const decision = decide(workflow, state);

      switch (decision?.kind) {
        case 'run':
          await runOperation(state, decision, workflow);
          break;
        case 'wait':
          await save({
            ...state,
            status: 'waiting',
            request: {
              id: runId + ':' + state.version,
              message: decision.request,
            },
          });
          break;
        case 'complete':
          await save(terminal(state, decision.outcome, 'completed'));
          break;
        case 'fail':
          await save(terminal(state, decision.outcome));
          break;
        default:
          await save(terminal(state, 'invalid_transition'));
      }
    }
  };

  const resume = async (runId: string, requestId: string, input: Input): Promise<Status> => {
    const answer = globalThis.structuredClone(input);
    const state = await store.read(runId);
    const workflow = definitions.get(state.workflow);

    if (state.status !== 'waiting' || state.request?.id !== requestId ||
      !workflow.canResume?.(globalThis.structuredClone(state), globalThis.structuredClone(answer))) {
      throw new Error('Invalid continuation');
    }
    state.history.push({
      kind: 'resume',
      requestId,
      input: answer,
    });
    if (!(await save({
      ...state,
      status: 'queued',
      request: undefined,
    }))) {
      throw new Error('Stale continuation');
    }

    return runUntilIdle(runId);
  };

  return {
    submit,
    getRunView,
    runUntilIdle,
    stop,
    resume,
  };
};
