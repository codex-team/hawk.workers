import type { Acceptance, Failure, Snapshot } from '../domain/run/run';
import { AttemptCalls } from './calls';
import { checked, RunFailure } from './ports/calls';
import type { StepHandler } from './workflows/registry';

export type Result = { value: Acceptance } | { error: Failure };

const run = async (handler: StepHandler, snapshot: Snapshot, signal: globalThis.AbortSignal, calls: AttemptCalls): Promise<Result> => {
  try {
    const value = checked(await handler.run(globalThis.structuredClone(snapshot), signal, calls));

    await calls.validate(value);

    return { value };
  } catch (error) {
    await calls.expire();

    return { error: error instanceof RunFailure ? error.outcome : 'step_error' };
  }
};

/**
 * Bound the handler lifetime while retaining the path for late usage reports.
 *
 * @param handler - Registered operation.
 * @param snapshot - Claimed run version.
 * @param controller - Session cancellation handle.
 * @param calls - Budget capability for this attempt.
 * @param graceMs - Maximum time to wait for cancellation.
 */
export const execute = async (
  handler: StepHandler, snapshot: Snapshot, controller: AbortController, calls: AttemptCalls, graceMs: number
): Promise<Result> => {
  const { signal } = controller;

  if (signal.aborted || Date.now() >= snapshot.active.deadline) {
    return { error: 'timeout' };
  }

  const timeout = setTimeout(() => controller.abort(), Math.max(0, snapshot.active.deadline - Date.now()));
  let grace: NodeJS.Timeout;
  const aborted = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  const pending = run(handler, snapshot, signal, calls);

  try {
    const result = await Promise.race([pending, aborted]);

    if (result && !signal.aborted && Date.now() < snapshot.active.deadline) {
      return result;
    }

    controller.abort();
    await Promise.race([pending, new Promise<void>(resolve => {
      grace = setTimeout(resolve, graceMs);
    })]);
    await calls.expire();

    return { error: 'timeout' };
  } finally {
    clearTimeout(timeout);
    clearTimeout(grace);
  }
};
