import { isDeepStrictEqual } from 'util';
import { Accounting, Block, Charge, NANOS, Reserve, ZERO } from '../../../application/ports/calls';

type RecordOfCall = { reserve: Reserve; actual?: Charge; sent?: boolean };

const add = (a: number, b: number): number => (Math.round(a * NANOS) + Math.round(b * NANOS)) / NANOS;
const sum = (a: number | null, b: number | null): number | null => a === null || b === null ? null : a + b;

/** Keep charges separate from the version used to accept a step result. */
export class RunAccounting {
  private readonly records = new Map<number, RecordOfCall>();
  private blocked: Block | null = null;

  /** @param cause - Reason to deny further spending. */
  public block(cause: Block): void {
    this.blocked = cause;
  }

  /**
   * @param id - Gate attempt.
   * @param reserve - Maximum admitted charge.
   */
  public reserve(id: number, reserve: Reserve): void {
    if (this.records.has(id)) {
      throw new Error('Duplicate reservation');
    }
    this.records.set(id, { reserve: { ...reserve } });
  }

  /**
   * @param id - Gate attempt.
   * @param actual - Final usage, also accepted after cancellation.
   * @param sent - Whether the operation reached the provider.
   */
  public settle(id: number, actual: Charge, sent: boolean): void {
    const record = this.records.get(id);

    if (!record || (record.actual && (record.sent !== sent || !isDeepStrictEqual(record.actual, { ...actual })))) {
      this.block('audit_error');
      throw new Error('Conflicting charge');
    }
    record.sent = sent;
    record.actual = { ...actual };
  }

  /** Project outstanding reservations separately from confirmed usage. */
  public view(): Accounting {
    const usage = { ...ZERO };
    const reserved = {
      tokens: 0,
      costUsd: 0,
    };
    let pendingCalls = 0;
    let modelCalls = 0;
    let toolCalls = 0;

    for (const { reserve, actual, sent } of this.records.values()) {
      if (sent === false) {
        continue;
      }
      if (reserve.type === 'model') {
        modelCalls++;
      } else {
        toolCalls++;
      }
      if (!actual) {
        pendingCalls++;
        reserved.tokens += reserve.tokens;
        reserved.costUsd = add(reserved.costUsd, reserve.costUsd);
        continue;
      }
      usage.tokens += actual.tokens;
      usage.inputTokens = sum(usage.inputTokens, actual.inputTokens);
      usage.outputTokens = sum(usage.outputTokens, actual.outputTokens);
      usage.costUsd = add(usage.costUsd, actual.costUsd);
    }

    return {
      usage,
      reserved,
      pendingCalls,
      modelCalls,
      toolCalls,
      spendingBlocked: this.blocked,
    };
  }
}
