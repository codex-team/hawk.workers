import { Collection, Db, ObjectID } from 'mongodb';
import { EvaluationKey, EvaluationResult, EvaluatorIds } from './evaluators';

/** Collection of group evaluations for all projects in the events database. */
export const SCORE_EVALUATIONS_COLLECTION = 'scoreEvaluations';

/** MongoDB reports this code when another delivery wins the insert race. */
const DUPLICATE_KEY = 11000;

/** A group's evaluation for one run, with evaluator IDs and recorded results. */
export interface ScoreEvaluation extends EvaluationKey, EvaluatorIds {
  _id: ObjectID;
  /** Time the evaluation was created, used to calculate expiry. */
  createdAt: Date;
  /** One score or failure code per completed evaluator. */
  results: EvaluationResult[];
}

/**
 * Store one document per group and run, with append-only evaluator results.
 */
export class ScoreEvaluationStore {
  private readonly collection: Collection<ScoreEvaluation>;

  /**
   * Connect the store to the shared evaluations collection.
   *
   * @param db - Events database
   */
  constructor(db: Db) {
    this.collection = db.collection<ScoreEvaluation>(SCORE_EVALUATIONS_COLLECTION);
  }

  /**
   * Find the evaluation for a group and run.
   *
   * @param key - Group and run identity
   * @returns {Promise<ScoreEvaluation | null>} The stored evaluation, or null if absent
   */
  public find(key: EvaluationKey): Promise<ScoreEvaluation | null> {
    return this.collection.findOne(key);
  }

  /**
   * Return the evaluation for a group and run, or create it if absent.
   * The first insert fixes the evaluator IDs for that run and group.
   *
   * @param key - Group and run identity
   * @param getEvaluatorIds - Provide the evaluator IDs for a new document
   * @returns {Promise<ScoreEvaluation>} The evaluation with its evaluator IDs and results
   * @throws If obtaining the evaluator IDs or accessing the database fails
   */
  public async getOrCreate(key: EvaluationKey, getEvaluatorIds: () => EvaluatorIds): Promise<ScoreEvaluation> {
    const existing = await this.find(key);

    if (existing) {
      return existing;
    }

    const evaluatorIds = getEvaluatorIds();

    try {
      const { value } = await this.collection.findOneAndUpdate(key, {
        $setOnInsert: {
          createdAt: new Date(),
          ...evaluatorIds,
          results: [],
        },
      }, {
        upsert: true,
        returnDocument: 'after',
      });

      return value;
    } catch (error) {
      if (error.code === DUPLICATE_KEY) {
        const winner = await this.find(key);

        if (winner) {
          return winner;
        }
      }

      throw error;
    }
  }

  /**
   * Save an evaluator's score or failure code. The first write wins.
   *
   * @param id - Evaluation document ID
   * @param result - Score or failure code to save
   * @returns {Promise<EvaluationResult>} The stored result for this evaluator
   * @throws If the evaluation no longer exists or database access fails
   */
  public async recordResult(id: ObjectID, result: EvaluationResult): Promise<EvaluationResult> {
    const update = await this.collection.updateOne({
      _id: id,
      'results.evaluatorId': { $ne: result.evaluatorId },
    }, {
      $push: { results: result },
    });

    if (update.modifiedCount === 1) {
      return result;
    }

    const existing = await this.collection.findOne({ _id: id });
    const recorded = existing?.results.find(entry => entry.evaluatorId === result.evaluatorId);

    if (!recorded) {
      throw new Error('Score evaluation no longer exists');
    }

    return recorded;
  }
}
