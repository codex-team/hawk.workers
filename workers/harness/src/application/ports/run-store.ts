import type { Snapshot, Submission } from '../../domain/run/run';

import type { Accounting, Block, Charge, Reserve } from './calls';

export type Ticket = Pick<Snapshot, 'runId' | 'taskId'>;

/** One instance owns a session. A save compares the current version before committing. */
export interface RunStore {
  createOnce(request: Submission): Promise<Ticket>;
  read(runId: string): Promise<Snapshot>;
  save(next: Snapshot): Promise<boolean>;
  recordReserve(runId: string, callId: number, reserve: Reserve): Promise<void>;
  settleOnce(runId: string, callId: number, actual: Charge, sent?: boolean): Promise<void>;
  blockSpending(runId: string, cause: Block): Promise<void>;
  accounting(runId: string): Promise<Accounting>;
}
