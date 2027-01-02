import { deserialize, serialize } from 'v8';
import type { Acceptance, Failure } from '../../domain/run/run';

export type Reserve = { tokens: number; costUsd: number; type: 'model' | 'tool' };
export type Charge = { tokens: number; costUsd: number; inputTokens: number | null; outputTokens: number | null };
export type Block = 'unknown_usage' | 'audit_error';
export type Accounting = {
  usage: Charge;
  reserved: Pick<Reserve, 'tokens' | 'costUsd'>;
  modelCalls: number;
  toolCalls: number;
  pendingCalls: number;
  spendingBlocked: Block | null;
};

export interface Gate {
  fits(path: readonly Reserve[]): boolean;
  authorize(): Promise<void>;
  beginAttempt(amount: Reserve): Promise<number>;
  finishAttempt(id: number, actual: Charge, success: boolean): Promise<void>;
}

export type Report = (actual: Charge) => void;
export interface Call<T> {
  reserve: Reserve;
  execute(signal: globalThis.AbortSignal, report: Report): Promise<T>;
  check(value: T): Acceptance;
}

export interface Calls {
  invoke<T>(call: Call<T>): Promise<Acceptance>;
}

/** A known failure code can cross the boundary without logging provider messages. */
export class RunFailure extends Error {
  /** @param outcome - Safe terminal code. */
  constructor(public readonly outcome: Failure) {
    super(outcome);
  }
}

export const ZERO: Charge = {
  tokens: 0,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
};
export const NANOS = 1_000_000_000;

export const nanos = (usd: number): number => Math.round(usd * NANOS);

export const checked = (result: Acceptance): Acceptance => {
  let copy: Acceptance;

  try {
    /** Copy the bytes of shared views. A raw SharedArrayBuffer cannot cross this boundary. */
    copy = deserialize(serialize(result));
  } catch {
    throw new RunFailure('invalid_result');
  }
  const valid = copy?.kind === 'valid'
    ? typeof copy.event === 'string' && copy.event.trim() && Array.isArray(copy.artifacts) &&
    Array.from(copy.artifacts).every(item => typeof item?.kind === 'string' && item.kind.trim() && 'data' in item)
    : ['invalid', 'permanent_error', 'transient_error'].includes(copy?.kind) && typeof copy.reason === 'string';

  if (!valid) {
    throw new RunFailure('invalid_result');
  }

  return copy;
};

export const validAmount = (value: Pick<Reserve, 'tokens' | 'costUsd'>): boolean => {
  if (!Number.isFinite(value?.costUsd)) {
    return false;
  }
  const units = nanos(value.costUsd);

  return Number.isSafeInteger(value.tokens) && value.tokens >= 0 && value.costUsd >= 0 &&
    Number.isSafeInteger(units) && Math.abs(units / NANOS - value.costUsd) <= Number.EPSILON * value.costUsd;
};
