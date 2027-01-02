import { isDeepStrictEqual } from 'util';
import type { Acceptance, Failure, Snapshot } from '../domain/run/run';
import { Call, Calls, Charge, Gate, Reserve, RunFailure, checked, nanos, validAmount, ZERO } from './ports/calls';
import type { RunStore } from './ports/run-store';

const validCharge = (value: Charge): boolean => {
  const { tokens, inputTokens, outputTokens } = value;

  return validAmount(value) && [inputTokens, outputTokens].every(
    part => part === null || (Number.isSafeInteger(part) && part >= 0 && part <= tokens)
  ) && (inputTokens === null || outputTokens === null || inputTokens + outputTokens === tokens);
};

/** Scope one capability to the active operation, even if its handler keeps a reference. */
export class AttemptCalls implements Calls {
  private failure?: Failure;
  private accepted?: Acceptance;
  private readonly requires: Reserve[];
  private used = false;
  private expired = false;
  private expiredWithoutUsage = false;
  private sent = false;
  private actual?: Charge;
  private callId?: number;
  private closing?: Promise<void>;
  private closed = false;

  /**
   * @param store - Session store.
   * @param gate - Budget boundary for this run.
   * @param snapshot - Claimed operation.
   * @param requires - Mandatory path including this call.
   * @param signal - Operation lifetime.
   * @param stopping - Synchronous guard during the asynchronous stop transition.
   * @param notify - Publish accounting changes after the operation expired.
   */
  constructor(
    private readonly store: RunStore,
    private readonly gate: Gate,
    private readonly snapshot: Snapshot,
    requires: Reserve[],
    private readonly signal: globalThis.AbortSignal,
    private readonly stopping: () => boolean = () => false,
    private readonly notify?: (runId: string) => Promise<void>
  ) {
    this.requires = globalThis.structuredClone(requires);
  }

  /** @param call - Reserve, execute and validate as one accounted action. */
  public async invoke<T>(call: Call<T>): Promise<Acceptance> {
    const { runId } = this.snapshot;
    const reserve = { ...call.reserve };
    const limit = this.requires[0];

    if (this.used) {
      this.fail('invalid_result');
    }
    this.used = true;
    const account = await this.store.accounting(runId);

    if (account.spendingBlocked || account.pendingCalls) {
      this.fail('unknown_execution');
    }
    if (!limit || !validAmount(reserve) ||
      reserve.type !== limit.type || reserve.tokens > limit.tokens || nanos(reserve.costUsd) > nanos(limit.costUsd)) {
      this.fail('invalid_result');
    }

    if (!this.current(await this.store.read(runId))) {
      this.fail('timeout');
    }
    try {
      if (reserve.type === 'tool') {
        await this.gate.authorize();
        if (!this.current(await this.store.read(runId))) {
          this.fail('timeout');
        }
      }
      this.callId = await this.gate.beginAttempt({ ...reserve });
    } catch (error) {
      if (error instanceof RunFailure) {
        this.fail(error.outcome);
      }
      this.auditError();
    }

    await this.store.recordReserve(runId, this.callId, reserve);
    if (!this.current(await this.store.read(runId))) {
      this.actual = ZERO;
      await this.close(false);
      this.fail('timeout');
    }

    let result: Acceptance;
    let executionFailure: Failure;
    let checking = false;

    this.sent = true;
    try {
      const value = await call.execute(this.signal, actual => this.report(actual));

      checking = true;
      result = checked(call.check(value));
    } catch (error) {
      executionFailure = checking ? 'invalid_result' : 'step_error';
      if (error instanceof RunFailure) {
        executionFailure = error.outcome;
      }
    }

    if (!this.actual) {
      await this.expire();
      this.fail('unknown_execution');
    }

    const exceeded = nanos(this.actual.costUsd) > nanos(reserve.costUsd) || this.actual.tokens > reserve.tokens;

    await this.close(!exceeded && result?.kind === 'valid');
    if (exceeded) {
      this.fail('budget_exhausted');
    }
    if (executionFailure || this.failure) {
      this.fail(this.failure || executionFailure);
    }
    this.accepted = globalThis.structuredClone(result);

    return result;
  }

  /** End the operation without waiting on unresponsive model or audit promises. */
  public async expire(): Promise<void> {
    if (this.expired || this.closed) {
      return;
    }
    this.expired = true;
    if (this.sent && !this.actual) {
      this.expiredWithoutUsage = true;
      await this.store.blockSpending(this.snapshot.runId, 'unknown_usage');
    }
    if (this.actual && !this.closing) {
      this.close(false).catch(() => undefined);
    } else if (this.closing && !this.closed) {
      await this.store.blockSpending(this.snapshot.runId, 'audit_error');
    }
  }

  /** @param result - The handler must return the checked result of the required invocation. */
  public async validate(result: Acceptance): Promise<void> {
    if (this.failure) {
      this.fail(this.failure);
    }
    if (this.requires.length && (!this.closed || !isDeepStrictEqual(this.accepted, globalThis.structuredClone(result)))) {
      await this.expire();
      this.fail('invalid_result');
    }
  }

  /** @param latest - Last saved snapshot. Check and dispatch in the same turn. */
  private current(latest: Snapshot): boolean {
    return !this.signal.aborted && !this.stopping() && !this.expired &&
      Date.now() < this.snapshot.active.deadline && latest.status === 'running' &&
      latest.version === this.snapshot.version && !!latest.active && latest.active.id === this.snapshot.active?.id;
  }

  /** @param actual - Final usage reported by the provider. */
  private report(actual: Charge): void {
    if (!validCharge(actual) || (this.actual && !isDeepStrictEqual(this.actual, { ...actual }))) {
      this.auditError();
    }
    this.actual = { ...actual };
    if (this.expired) {
      this.close(false).catch(() => undefined);
    }
  }

  /** @param success - True only for a valid result within the reservation. */
  private close(success: boolean): Promise<void> {
    if (!this.closing) {
      this.closing = this.settle(success);
    }

    return this.closing;
  }

  /** @param success - Outcome reported to the gate, independently of workflow progress. */
  private async settle(success: boolean): Promise<void> {
    try {
      await this.store.settleOnce(this.snapshot.runId, this.callId, this.actual, this.sent);
      if (this.expiredWithoutUsage) {
        this.notify?.(this.snapshot.runId).catch(() => undefined);
      }
      await this.gate.finishAttempt(this.callId, { ...this.actual }, success);
      this.closed = true;
    } catch (error) {
      if (error instanceof RunFailure && error.outcome === 'budget_exhausted') {
        this.closed = true;
        this.fail(error.outcome);
      }
      this.auditError();
    }
  }

  /** Keep the gate closed if auditing cannot be confirmed. */
  private auditError(): never {
    const notify = this.expired ? this.notify : undefined;

    this.store.blockSpending(this.snapshot.runId, 'audit_error')
      .then(() => notify?.(this.snapshot.runId))
      .catch(() => undefined);
    this.fail('step_error');
  }

  /** @param outcome - Terminal code retained even when a handler catches the error. */
  private fail(outcome: Failure): never {
    this.failure = outcome;
    throw new RunFailure(outcome);
  }
}
