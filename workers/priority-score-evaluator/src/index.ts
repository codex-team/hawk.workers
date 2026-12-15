import type { Options } from 'amqplib';
import { ObjectID } from 'mongodb';
import { DatabaseController } from '../../../lib/db/controller';
import {
  BASELINE_EVALUATOR_ID,
  baselineEvaluator,
  Evaluator,
  ScoreEvaluationService,
  ScoreEvaluationStore
} from '../../../lib/score-evaluation';
import { Worker } from '../../../lib/worker';
import { ValidationError } from '../../../lib/workerErrors';
import { workerType } from '../package.json';
import type { ScoreEvaluationTask } from '../types/score-evaluation-task';

/** Hexadecimal representation of a MongoDB ObjectID in a task. */
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/**
 * Validate the scoring task's transport fields.
 *
 * @param delivery - Input decoded from the queue
 * @returns {ScoreEvaluationTask} The validated task
 * @throws If the input does not match a supported task
 */
function readTask(delivery: unknown): ScoreEvaluationTask {
  const task = (delivery ?? {}) as ScoreEvaluationTask;
  const { projectId, groupId, runAt, evaluatorId } = task;

  if (![projectId, groupId].every(id => typeof id === 'string' && OBJECT_ID_HEX.test(id))) {
    throw new ValidationError('Expected valid project and group IDs');
  }

  if (!Number.isSafeInteger(runAt) || runAt < 0) {
    throw new ValidationError('Expected a non-negative integer runAt');
  }

  if (typeof evaluatorId !== 'string' || !evaluatorId.trim()) {
    throw new ValidationError('Expected an evaluator ID');
  }

  return task;
}

/** Runs individual evaluators and stores their group scores. */
export default class PriorityScoreEvaluatorWorker extends Worker {
  /** Queue that receives score evaluation tasks. */
  public readonly type = workerType;

  /** Durable classic queue supporting message priorities. */
  protected readonly queueOptions: Options.AssertQueue = {
    durable: true,
    maxPriority: 3,
    arguments: { 'x-queue-type': 'classic' },
  };

  /** Owns the connection used for group and evaluation storage. */
  private readonly eventsDb = new DatabaseController(process.env.MONGO_EVENTS_DATABASE_URI);

  /** Reads evaluation documents prepared by the producers. */
  private evaluations!: ScoreEvaluationStore;

  /** Runs evaluators and records their results. */
  private evaluationService!: ScoreEvaluationService;

  /**
   * Configure the worker's scoring functions.
   *
   * @param registry - Evaluators keyed by ID; defaults to the constant baseline
   */
  constructor(private readonly registry: Readonly<Record<string, Evaluator>> = { [BASELINE_EVALUATOR_ID]: baselineEvaluator }) {
    super();
  }

  /**
   * Open the events database before consuming scoring requests.
   *
   * @returns {Promise<void>} Completion of consumer startup
   * @throws If the database or queue cannot be opened
   */
  public async start(): Promise<void> {
    const db = await this.eventsDb.connect();

    this.evaluations = new ScoreEvaluationStore(db);
    this.evaluationService = new ScoreEvaluationService(this.evaluations, this.registry, this.logger);

    try {
      await super.start();
    } catch (error) {
      await this.eventsDb.close();
      throw error;
    }
  }

  /**
   * Drain scoring requests and close the events database.
   *
   * @returns {Promise<void>} Completion of shutdown
   * @throws If consumer shutdown or database closure fails
   */
  public async finish(): Promise<void> {
    try {
      await super.finish();
    } finally {
      await this.eventsDb.close();
    }
  }

  /**
   * Dispatch an evaluation request for an existing group.
   *
   * @param delivery - Unvalidated scoring request decoded from the queue
   * @returns {Promise<void>} Completion of the requested scoring step
   * @throws If validation or storage fails
   */
  protected async handle(delivery: unknown): Promise<void> {
    const { projectId, groupId, runAt, evaluatorId } = readTask(delivery);
    const groups = this.eventsDb.getConnection().collection(`events:${projectId}`);
    const key = {
      projectId,
      groupId: new ObjectID(groupId),
      runAt,
    };

    const context = `projectId=${projectId} groupId=${groupId} runAt=${runAt} evaluatorId=${evaluatorId}`;

    if (!await groups.findOne({ _id: key.groupId }, { projection: { _id: 1 } })) {
      this.logger.warn(`Skipping score evaluation: group not found; ${context}`);

      return;
    }

    const evaluation = await this.evaluations.find(key);

    if (!evaluation) {
      this.logger.warn(`Skipping score evaluation: evaluation not found; ${context}`);

      return;
    }

    const result = await this.evaluationService.evaluate(evaluation, evaluatorId);
    const score = result.score ?? (runAt === 0 ? 0 : undefined);

    if (result.evaluatorId !== evaluation.primaryEvaluatorId || score === undefined) {
      return;
    }

    await groups.updateOne({
      _id: key.groupId,
      $or: [
        { 'priority.runAt': { $exists: false } },
        { 'priority.runAt': { $lt: runAt } },
      ],
    }, {
      $set: {
        priority: {
          score,
          runAt,
        },
      },
    });
  }
}
