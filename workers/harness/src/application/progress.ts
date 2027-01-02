import type { Active, Attempt, Snapshot } from '../domain/run/run';
import type { Accounting } from './ports/calls';

export type RunView = Pick<Snapshot, 'runId' | 'taskId' | 'workflow' | 'version' | 'status' | 'outcome' | 'request'> &
  Accounting & { active?: Active; last?: Omit<Attempt, 'reason'> };

/**
 * @param run - Private run snapshot.
 * @param account - Reserved and confirmed totals.
 */
export const progress = (run: Snapshot, account: Accounting): RunView => {
  const { runId, taskId, workflow, version, status, active, outcome, request } = run;
  const last = globalThis.structuredClone(run.history.filter((item): item is Attempt => item.kind === 'attempt').pop());

  if (last) {
    delete last.reason;
  }

  return globalThis.structuredClone({
    runId,
    taskId,
    workflow,
    version,
    status,
    active,
    outcome,
    last,
    request: request && {
      id: request.id,
      message: 'Additional context required',
    },
    ...account,
  });
};
