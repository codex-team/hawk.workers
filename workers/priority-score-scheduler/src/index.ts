import { Collection, ObjectID } from 'mongodb';
import { DatabaseController } from '../../../lib/db/controller';
import { BASELINE_EVALUATOR_ID, ScoreEvaluation, ScoreEvaluationStore } from '../../../lib/score-evaluation';
import { positiveIntEnv } from '../../../lib/utils/positiveIntEnv';
import { Worker } from '../../../lib/worker';
import { ValidationError } from '../../../lib/workerErrors';
import { workerType as scoreEvaluatorQueue } from '../../priority-score-evaluator/package.json';
import type { ScoreEvaluationTask } from '../../priority-score-evaluator/types/score-evaluation-task';
import { workerType } from '../package.json';

/** Default number of groups to read and publish per batch. */
const DEFAULT_BATCH_SIZE = 50;

/** Delivery priority for scheduled group scores. */
const GROUP_SCORE_TASK_PRIORITY = 2;

/** Delivery priority for scheduled comparisons. */
const COMPARISON_TASK_PRIORITY = 1;

/** Run ID and evaluator IDs for new evaluation documents. */
type ScheduledRunParams = Pick<ScoreEvaluation, 'runAt' | 'primaryEvaluatorId' | 'shadowEvaluatorIds'>;

/** An ID projected from an Accounts project or event group. */
interface DocumentId {
  _id: ObjectID;
}

/**
 * Read the run ID and resolve any omitted evaluator IDs from configuration.
 *
 * @param task - Decoded cron task
 * @returns {ScheduledRunParams} Run ID and evaluator IDs for new evaluations
 * @throws If the run ID or evaluator IDs are invalid
 */
function resolveScheduledRunParams(task: unknown): ScheduledRunParams {
  const { runAt, primaryEvaluatorId, shadowEvaluatorIds } = (task ?? {}) as Partial<ScheduledRunParams>;

  if (typeof runAt !== 'number' || !Number.isSafeInteger(runAt) || runAt <= 0) {
    throw new ValidationError('Score schedule task requires a positive integer runAt');
  }

  const scheduledShadows = process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS?.trim();
  const primary = primaryEvaluatorId === undefined
    ? process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR?.trim() || BASELINE_EVALUATOR_ID
    : primaryEvaluatorId;
  let shadows = shadowEvaluatorIds;

  if (shadows === undefined) {
    shadows = scheduledShadows ? scheduledShadows.split(',') : [];
  }

  if (typeof primary !== 'string' || primary.trim() === '') {
    throw new ValidationError('Score schedule task requires a non-empty primary evaluator ID');
  }
  if (!Array.isArray(shadows) || shadows.some(id => typeof id !== 'string' || id.trim() === '')) {
    throw new ValidationError('Score schedule task requires an array of non-empty shadow evaluator IDs');
  }

  const runParams = {
    runAt,
    primaryEvaluatorId: primary.trim(),
    shadowEvaluatorIds: shadows.map(id => id.trim()),
  };

  if (new Set([runParams.primaryEvaluatorId, ...runParams.shadowEvaluatorIds]).size !== 1 + runParams.shadowEvaluatorIds.length) {
    throw new ValidationError('Score schedule task requires distinct evaluator IDs');
  }

  return runParams;
}

/**
 * Read a bounded page of IDs in ascending order.
 *
 * @param collection - One project's event groups
 * @param after - Last ID seen, or undefined for the first page
 * @param limit - Maximum IDs in this page
 * @returns {Promise<DocumentId[]>} IDs after the previous page
 * @throws If the collection cannot be read
 */
function readPage(collection: Collection<DocumentId>, after: ObjectID | undefined, limit: number): Promise<DocumentId[]> {
  return collection.find(after ? { _id: { $gt: after } } : {}, {
    projection: { _id: 1 },
    sort: { _id: 1 },
    limit,
  }).toArray();
}

/** Schedules primary and shadow evaluations for existing event groups. */
export default class PriorityScoreSchedulerWorker extends Worker {
  /** Queue that receives scheduled runs. */
  public readonly type = workerType;

  /** Owns the connection used to read projects. */
  private readonly accountsDb = new DatabaseController(process.env.MONGO_ACCOUNTS_DATABASE_URI);

  /** Owns the connection used to read groups and save evaluations. */
  private readonly eventsDb = new DatabaseController(process.env.MONGO_EVENTS_DATABASE_URI);

  /** Stores evaluator IDs before dispatch. */
  private evaluations!: ScoreEvaluationStore;

  /**
   * Open both databases before consuming scheduled runs.
   *
   * @returns {Promise<void>} Completion of consumer startup
   * @throws If a database connection or worker startup fails
   */
  public async start(): Promise<void> {
    try {
      await this.accountsDb.connect();
      this.evaluations = new ScoreEvaluationStore(await this.eventsDb.connect());
      await super.start();
    } catch (error) {
      await Promise.allSettled([this.accountsDb.close(), this.eventsDb.close()]);
      throw error;
    }
  }

  /**
   * Drain scheduled deliveries and close both database connections.
   *
   * @returns {Promise<void>} Completion of worker shutdown
   * @throws If the consumer or either database connection cannot close
   */
  public async finish(): Promise<void> {
    try {
      await super.finish();
    } finally {
      await Promise.all([this.accountsDb.close(), this.eventsDb.close()]);
    }
  }

  /**
   * Save evaluations and publish requests for all groups in projects that are still present.
   *
   * @param task - Run ID and optional evaluator overrides
   * @returns {Promise<void>} Completion of dispatch for the delivery
   * @throws If the task is invalid or storage or publication fails
   */
  protected async handle(task: unknown): Promise<void> {
    const runParams = resolveScheduledRunParams(task);
    const batchSize = positiveIntEnv(process.env.SCORE_RUN_BATCH_SIZE, DEFAULT_BATCH_SIZE);
    const projects = this.accountsDb.getConnection().collection<DocumentId>('projects');
    const events = this.eventsDb.getConnection();
    const cursor = projects.find({}, {
      projection: { _id: 1 },
      sort: { _id: 1 },
      batchSize,
    });

    for await (const { _id } of cursor) {
      const groups = events.collection<DocumentId>(`events:${_id.toHexString()}`);

      await this.dispatchProject(projects, _id, groups, runParams, batchSize);
    }
  }

  /**
   * Dispatch groups in batches while their project exists in Accounts.
   *
   * @param projects - Accounts projects collection
   * @param project - ID of the project being scheduled
   * @param groups - Event group collection for the project
   * @param runParams - Run ID and evaluator IDs for new evaluations
   * @param batchSize - Maximum groups read, saved and dispatched per batch
   * @returns {Promise<void>} Completion of the project's dispatch
   * @throws If storage or publication fails
   */
  private async dispatchProject(
    projects: Collection<DocumentId>,
    project: ObjectID,
    groups: Collection<DocumentId>,
    runParams: ScheduledRunParams,
    batchSize: number
  ): Promise<void> {
    const projectId = project.toHexString();
    const { runAt, ...evaluatorIds } = runParams;
    let afterGroup: ObjectID | undefined;

    while (await projects.findOne({ _id: project }, { projection: { _id: 1 } })) {
      const batch = await readPage(groups, afterGroup, batchSize).catch(async error => {
        if (await projects.findOne({ _id: project }, { projection: { _id: 1 } })) {
          throw error;
        }

        return [];
      });

      const evaluations = await Promise.all(batch.map(({ _id }) => this.evaluations.getOrCreate({
        projectId,
        groupId: _id,
        runAt,
      }, () => evaluatorIds)));

      // Settle all sends in this batch before moving the scan forward or reporting failure.
      const confirmations = await Promise.allSettled(evaluations.flatMap(({ groupId, primaryEvaluatorId, shadowEvaluatorIds }) => {
        const primary: ScoreEvaluationTask = {
          projectId,
          groupId: groupId.toHexString(),
          runAt,
          evaluatorId: primaryEvaluatorId,
        };

        return [
          this.addTaskAndConfirm(scoreEvaluatorQueue, primary, { priority: GROUP_SCORE_TASK_PRIORITY }),
          ...shadowEvaluatorIds.map(evaluatorId => this.addTaskAndConfirm(scoreEvaluatorQueue, {
            ...primary,
            evaluatorId,
          }, { priority: COMPARISON_TASK_PRIORITY })),
        ];
      }));
      const failure = confirmations.find(result => result.status === 'rejected');

      if (failure?.status === 'rejected') {
        throw failure.reason;
      }
      if (batch.length < batchSize) {
        return;
      }

      afterGroup = batch[batch.length - 1]._id;
    }
  }
}
