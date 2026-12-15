import type { Logger } from 'winston';
import { EvaluationResult, Evaluator, runEvaluator } from './evaluators';
import { ScoreEvaluation, ScoreEvaluationStore } from './store';

/** Compute and store impact scores for event groups. */
export class ScoreEvaluationService {
  /** Scoring functions by the evaluator IDs stored in evaluation documents. */
  private readonly registry: ReadonlyMap<string, Evaluator>;
  /**
   * Configure evaluation with an open store and the available scoring functions.
   *
   * @param store - Evaluation storage backed by a connection owned by the caller
   * @param evaluators - Scoring functions keyed by persistent evaluator ID
   * @param logger - Logger for evaluator failures and reused results
   */
  constructor(
    private readonly store: ScoreEvaluationStore,
    evaluators: Readonly<Record<string, Evaluator>>,
    private readonly logger: Logger
  ) {
    this.registry = new Map(Object.entries(evaluators));
  }

  /**
   * Run one assigned evaluator for the group and save its score or failure code.
   * If the evaluation already contains its result, return it without calling the evaluator.
   *
   * @param evaluation - Stored evaluator IDs and results
   * @param evaluatorId - ID of the primary or a shadow evaluator to run
   * @returns {Promise<EvaluationResult>} The first result stored for this evaluator
   * @throws If the evaluator is not assigned, is unfinished and unregistered, or storage fails
   */
  public async evaluate(evaluation: ScoreEvaluation, evaluatorId: string): Promise<EvaluationResult> {
    if (evaluatorId !== evaluation.primaryEvaluatorId && !evaluation.shadowEvaluatorIds.includes(evaluatorId)) {
      throw new Error('Evaluator is not assigned to this score evaluation');
    }

    const { projectId, groupId, runAt } = evaluation;
    const recorded = evaluation.results.find(result => result.evaluatorId === evaluatorId);

    if (recorded) {
      this.logger.info(`Reusing score evaluation result: projectId=${projectId} groupId=${groupId.toHexString()} runAt=${runAt} evaluatorId=${evaluatorId}`);

      return recorded;
    }

    const evaluator = this.registry.get(evaluatorId);

    if (!evaluator) {
      throw new Error('An unfinished evaluation references an unregistered evaluator');
    }

    const key = {
      projectId,
      groupId,
      runAt,
    };
    const result = await runEvaluator(evaluatorId, evaluator, key);

    if (result.failure) {
      this.logger.warn(result.failure);
    }

    return this.store.recordResult(evaluation._id, result);
  }
}
