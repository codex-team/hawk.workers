import { ObjectID } from 'mongodb';

/** Identifies a group in the project's events collection. */
export interface EvaluationTarget {
  projectId: string;
  groupId: ObjectID;
}

/** Identifies one evaluation by project, group and run. */
export interface EvaluationKey extends EvaluationTarget {
  /** Non-negative run ID supplied by the caller. */
  runAt: number;
}

/** IDs of the primary and shadow evaluators for one evaluation. */
export interface EvaluatorIds {
  /** ID of the evaluator selected to supply the group's priority. */
  primaryEvaluatorId: string;
  /** IDs of the evaluators used only for comparison. */
  shadowEvaluatorIds: string[];
}

/** Compute a group's impact score as a finite number in [0, 1]. */
export type Evaluator = (key: EvaluationKey) => number | Promise<number>;

/** Failure codes safe to store and log. */
export type EvaluationFailure = 'TIMEOUT' | 'UNAVAILABLE' | 'INVALID_SCORE' | 'EVALUATOR_ERROR';

/** One evaluator produces either a valid score or a failure, never both. */
export type EvaluationResult = { evaluatorId: string } & (
  { score: number; failure?: never } | { failure: EvaluationFailure; score?: never }
);

/** Marks an evaluation error with a failure code that can be stored. */
export class EvaluationError extends Error {
  /**
   * Identify an execution failure without exposing the underlying exception.
   *
   * @param code - Safe failure code for the caller and evaluation document
   */
  constructor(public readonly code: 'TIMEOUT' | 'UNAVAILABLE') {
    super(code);
  }
}

/** Persistent ID of the baseline evaluator. */
export const BASELINE_EVALUATOR_ID = 'baseline';

/**
 * Give every group the same baseline score.
 *
 * @returns {number} Zero for every group
 */
export function baselineEvaluator(): number {
  return 0;
}

/**
 * Check whether an evaluator returned a valid impact score.
 *
 * @param value - Untrusted result from an evaluator
 * @returns {boolean} Whether the value is a finite score in [0, 1]
 */
export function isValidScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Run the evaluator and validate its score. Map invalid scores and exceptions to failure codes.
 *
 * @param evaluatorId - Registered evaluator ID
 * @param evaluator - Scoring function for the registered ID
 * @param key - Group and run to score
 * @returns {Promise<EvaluationResult>} A validated score or a failure code
 */
export async function runEvaluator(evaluatorId: string, evaluator: Evaluator, key: EvaluationKey): Promise<EvaluationResult> {
  try {
    const score = await evaluator(key);

    return isValidScore(score)
      ? {
        evaluatorId,
        score,
      }
      : {
        evaluatorId,
        failure: 'INVALID_SCORE',
      };
  } catch (error) {
    return {
      evaluatorId,
      failure: error instanceof EvaluationError && (error.code === 'TIMEOUT' || error.code === 'UNAVAILABLE')
        ? error.code
        : 'EVALUATOR_ERROR',
    };
  }
}
