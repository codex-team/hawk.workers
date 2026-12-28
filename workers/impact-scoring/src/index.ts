import type { Options } from 'amqplib';
import type { Collection } from 'mongodb';
import { ObjectID } from 'mongodb';
import type { GroupedEventDBScheme } from '@hawk.so/types';
import { DatabaseController } from '../../../lib/db/controller';
import { MS_IN_SEC } from '../../../lib/utils/consts';
import { positiveIntEnv } from '../../../lib/utils/positiveIntEnv';
import TimeMs from '../../../lib/utils/time';
import { Worker } from '../../../lib/worker';
import { DatabaseReadWriteError, ValidationError } from '../../../lib/workerErrors';
import { workerType } from '../package.json';
import type { ImpactScoreTask, ImpactScoringTick } from '../types/impact-score-task';
import { NEW_EVENT_RUN_AT } from '../types/impact-score-task';
import { IMPACT_SCORING_RECORDS_COLLECTION, saveScore } from './score-record';
import type { ScoreKey, ScoreOutcome, ScoreRecord } from './score-record';

/** Highest message priority the scoring queue accepts. */
const MAX_TASK_PRIORITY = 2;

/** Scheduled event requests take precedence over waiting cron ticks. */
const SCHEDULED_TASK_PRIORITY = 1;

/** Events read per batch during a scanning tick. */
const DEFAULT_SCAN_BATCH_SIZE = 50;

/** Projects scanned concurrently during a scanning tick. */
const DEFAULT_PROJECT_CONCURRENCY = 4;

/** Events must have received an occurrence within this many hours by default. */
const DEFAULT_ACTIVE_HOURS = 5;

/** A successful baseline distinguishes a scored event from a failed calculation. */
const BASELINE_SCORE = 0.1;

/** Computes an impact score for the stored event. */
type ComputeScore = (event: GroupedEventDBScheme) => number | Promise<number>;

/** Fields of a daily events row used to find groups with recent occurrences. */
interface DailyEvent {
  _id: ObjectID;
  groupHash: string;
  lastRepetitionTime?: number;
}

/** Scores events on request from the queue. */
export default class ImpactScoringWorker extends Worker {
  /** Queue for scanning ticks and single-event requests. */
  public readonly type = workerType;

  /** Arguments of the queue, matching its declaration in hawk.registry. */
  protected readonly queueOptions: Options.AssertQueue = {
    durable: true,
    maxPriority: MAX_TASK_PRIORITY,
    arguments: { 'x-queue-type': 'classic' },
  };

  private readonly accountsDb = new DatabaseController(process.env.MONGO_ACCOUNTS_DATABASE_URI);

  private readonly eventsDb = new DatabaseController(process.env.MONGO_EVENTS_DATABASE_URI);

  /**
   * Set the calculation used for events.
   *
   * @param computeScore - Function that computes an event's score
   */
  constructor(private readonly computeScore: ComputeScore = () => BASELINE_SCORE) {
    super();
  }

  /**
   * Open the databases before consuming tasks.
   *
   * @returns {Promise<void>} Completion of consumer startup
   * @throws If either database or RabbitMQ is unavailable
   */
  public async start(): Promise<void> {
    try {
      await this.accountsDb.connect();
      await this.eventsDb.connect();
      await super.start();
    } catch (error) {
      await Promise.allSettled([this.accountsDb.close(), this.eventsDb.close()]);
      throw error;
    }
  }

  /**
   * Drain deliveries and close the database connections.
   *
   * @returns {Promise<void>} Completion of worker shutdown
   * @throws If stopping the worker or closing its connections fails
   */
  public async finish(): Promise<void> {
    try {
      await super.finish();
    } finally {
      await Promise.all([this.accountsDb.close(), this.eventsDb.close()]);
    }
  }

  /**
   * Score a requested event or queue scoring of active ones.
   *
   * @param event - Task decoded from the queue
   * @returns {Promise<void>} Completion of scoring
   * @throws If the task is invalid or a database operation fails
   */
  public async handle(event: unknown): Promise<void> {
    const task = event as ImpactScoreTask | ImpactScoringTick;

    switch (task?.type) {
      case 'scan-events':
        return this.scoreActiveEvents();
      case 'score-event':
        return this.scoreEvent(this.readEventTask(task));
      default:
        throw new ValidationError('Expected a scanning tick or an event impact score request');
    }
  }

  /**
   * Validate a single-event request's transport fields.
   *
   * @param task - Request decoded from the queue
   * @returns {ScoreKey} Event and run identity for scoring
   * @throws If the request does not name a project, event and run
   */
  private readEventTask(task: ImpactScoreTask): ScoreKey {
    if (![task.projectId, task.eventId].every(id => typeof id === 'string' && ObjectID.isValid(id))) {
      throw new ValidationError('Expected valid project and event IDs');
    }

    if (!Number.isSafeInteger(task.runAt) || task.runAt < 0) {
      throw new ValidationError('Expected a non-negative integer runAt');
    }

    return {
      projectId: task.projectId,
      eventId: new ObjectID(task.eventId),
      runAt: task.runAt,
    };
  }

  /**
   * Queue impact scoring for events that received an occurrence in the active window.
   *
   * @returns {Promise<void>} Completion of the scan
   * @throws If a project or event read or a queue publication fails
   */
  private async scoreActiveEvents(): Promise<void> {
    const runAt = Date.now();
    const activeHours = positiveIntEnv(process.env.IMPACT_SCORING_ACTIVE_HOURS, DEFAULT_ACTIVE_HOURS);
    const activeSince = Math.floor((runAt - activeHours * TimeMs.HOUR) / MS_IN_SEC);
    const projectIds = await this.readProjectIds();
    const concurrency = Math.max(1, Math.min(
      positiveIntEnv(process.env.IMPACT_SCORING_PROJECT_CONCURRENCY, DEFAULT_PROJECT_CONCURRENCY),
      projectIds.length
    ));
    let nextProject = 0;

    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (nextProject < projectIds.length) {
        await this.scanProject(projectIds[nextProject++], runAt, activeSince);
      }
    }));
  }

  /**
   * Read the IDs of all projects in Accounts.
   *
   * @returns {Promise<string[]>} Project IDs in arbitrary order
   * @throws If the projects collection cannot be read
   */
  private async readProjectIds(): Promise<string[]> {
    const projects = this.accountsDb.getConnection().collection<{ _id: ObjectID }>('projects');
    const documents = await this.readWrite(() => projects.find({}, { projection: { _id: 1 } }).toArray());

    return documents.map(({ _id }) => _id.toHexString());
  }

  /**
   * Queue impact scoring for one project's events with a recent occurrence in batches.
   *
   * @param projectId - Project to scan
   * @param runAt - Start of the scanning run in milliseconds
   * @param activeSince - Oldest occurrence time that still counts as active, in seconds
   * @returns {Promise<void>} Completion of the project's scan
   * @throws If an event read or a queue publication fails
   */
  private async scanProject(projectId: string, runAt: number, activeSince: number): Promise<void> {
    const batchSize = positiveIntEnv(process.env.IMPACT_SCORING_SCAN_BATCH_SIZE, DEFAULT_SCAN_BATCH_SIZE);
    const db = this.eventsDb.getConnection();
    const dailyEvents = db.collection<DailyEvent>(`dailyEvents:${projectId}`);
    const events = db.collection<GroupedEventDBScheme>(`events:${projectId}`);
    /**
     * Rows come in the order of the lastRepetitionTime index. A sort by another
     * field would make the planner walk the _id index and read every row of the
     * project while filtering, instead of the rows with a recent occurrence only
     */
    const rows = dailyEvents.find({ lastRepetitionTime: { $gte: activeSince } }, {
      projection: { groupHash: 1 },
      batchSize,
    });
    let batch: DailyEvent[] = [];
    let row = await this.readWrite(() => rows.next());

    while (row) {
      batch.push(row);

      if (batch.length === batchSize) {
        await this.queueBatch(projectId, runAt, events, batch);
        batch = [];
      }

      row = await this.readWrite(() => rows.next());
    }

    if (batch.length > 0) {
      await this.queueBatch(projectId, runAt, events, batch);
    }
  }

  /**
   * Queue scoring for the events of one batch of daily events rows.
   *
   * @param projectId - Project that owns the events
   * @param runAt - Start of the scanning run in milliseconds
   * @param events - Events of the project
   * @param batch - Daily events rows read together
   * @returns {Promise<void>} Completion of the batch's publications
   * @throws If the event read or a publication fails
   */
  private async queueBatch(projectId: string, runAt: number, events: Collection<GroupedEventDBScheme>, batch: DailyEvent[]): Promise<void> {
    /**
     * A group appears twice only when the window crosses midnight,
     * and the stored score makes a repeated request within one run idempotent
     */
    const found = await this.readWrite(() => events.find({
      groupHash: { $in: [...new Set(batch.map(({ groupHash }) => groupHash))] },
    }, { projection: { _id: 1 } }).toArray());

    for (const { _id } of found) {
      const task: ImpactScoreTask = {
        type: 'score-event',
        projectId,
        eventId: _id.toHexString(),
        runAt,
      };

      await this.addTask(this.type, task, { priority: SCHEDULED_TASK_PRIORITY });
    }
  }

  /**
   * Record an event's score and apply it if it is newer than the stored one.
   *
   * @param key - Event and run to score
   * @returns {Promise<void>} Completion of scoring and impact score update
   * @throws If a database read or write fails
   */
  private async scoreEvent(key: ScoreKey): Promise<void> {
    const db = this.eventsDb.getConnection();
    const events = db.collection<GroupedEventDBScheme>(`events:${key.projectId}`);
    const event = await this.readWrite(() => events.findOne({ _id: key.eventId }));

    /**
     * The event may have been removed while its task was waiting in the queue
     */
    if (!event) {
      return;
    }

    const records = db.collection<ScoreRecord>(IMPACT_SCORING_RECORDS_COLLECTION);
    const stored = await this.readWrite(() => records.findOne(key));
    let outcome = stored?.outcome;

    if (!outcome) {
      const calculated = await this.calculateScore(event);

      outcome = await this.readWrite(() => saveScore(records, key, calculated));
    }

    if (outcome.failure) {
      this.logger.warn(`Impact scoring failed for event ${key.eventId.toHexString()}: ${outcome.failure}`);
    }

    /**
     * A newly saved event (runAt 0) still gets a zero fallback score,
     * so a failed initial calculation never leaves it without one
     */
    const score = outcome.score ?? (key.runAt === NEW_EVENT_RUN_AT ? 0 : undefined);

    if (score !== undefined) {
      await this.readWrite(() => events.updateOne({
        _id: key.eventId,
        $or: [
          { 'impactScore.runAt': { $exists: false } },
          { 'impactScore.runAt': { $lt: key.runAt } },
        ],
      }, {
        $set: {
          impactScore: {
            score,
            runAt: key.runAt,
          },
        },
      }));
    }
  }

  /**
   * Calculate a score and convert invalid results or failures to safe codes.
   *
   * @param event - Event document to score
   * @returns {Promise<ScoreOutcome>} A score in [0, 1] or a failure code
   */
  private async calculateScore(event: GroupedEventDBScheme): Promise<ScoreOutcome> {
    try {
      const score = await this.computeScore(event);

      return Number.isFinite(score) && score >= 0 && score <= 1
        ? { score }
        : { failure: 'INVALID_SCORE' };
    } catch {
      return { failure: 'SCORING_ERROR' };
    }
  }

  /**
   * Run a database operation and map driver failures to the worker's database error.
   *
   * @param operation - Database call to run
   * @returns {Promise<T>} The operation's result
   * @throws {DatabaseReadWriteError} If the driver reports an error
   */
  private async readWrite<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw new DatabaseReadWriteError(error);
    }
  }
}
