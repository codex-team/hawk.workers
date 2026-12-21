import type { Channel } from 'amqplib';
import { ObjectID } from 'mongodb';
import type { FilterQuery } from 'mongodb';
import type { GroupedEventDBScheme } from '@hawk.so/types';
import { DatabaseController } from '../../../lib/db/controller';
import { MS_IN_SEC } from '../../../lib/utils/consts';
import { positiveIntEnv } from '../../../lib/utils/positiveIntEnv';
import TimeMs from '../../../lib/utils/time';
import { Worker } from '../../../lib/worker';
import { DatabaseReadWriteError, ValidationError } from '../../../lib/workerErrors';
import { workerType } from '../package.json';
import type { ImpactScoreTask, ImpactScoringTick } from '../types/impact-score-task';
import { IMPACT_SCORING_RECORDS_COLLECTION, saveScore } from './score-record';
import type { ScoreKey, ScoreOutcome, ScoreRecord } from './score-record';

/** Highest message priority the scoring queue accepts. */
const MAX_TASK_PRIORITY = 2;

/** Events read and scored per batch during a scanning tick. */
const DEFAULT_SCAN_BATCH_SIZE = 50;

/** Projects scanned concurrently during a scanning tick. */
const DEFAULT_PROJECT_CONCURRENCY = 4;

/** Events must have received an occurrence within this many hours by default. */
const DEFAULT_ACTIVE_HOURS = 5;

/** A successful baseline distinguishes a scored event from a failed calculation. */
const BASELINE_SCORE = 0.1;

/** Representation of an ID in a queue message. */
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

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
   * Score requested events or scan active ones.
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
   * Declare the priority queue and route cron ticks to it.
   *
   * @param channel - Registry consumer channel
   * @returns {Promise<void>} Completion of topology declaration
   * @throws If RabbitMQ rejects the declaration or binding
   */
  protected async declareQueue(channel: Channel): Promise<void> {
    await channel.assertQueue(this.type, {
      durable: true,
      maxPriority: MAX_TASK_PRIORITY,
      arguments: { 'x-queue-type': 'classic' },
    });
    await channel.assertExchange('cron-tasks', 'direct', { durable: true });
    await channel.bindQueue(this.type, 'cron-tasks', this.type);
  }

  /**
   * Validate a single-event request's transport fields.
   *
   * @param task - Request decoded from the queue
   * @returns {ScoreKey} Event and run identity for scoring
   * @throws If the request does not name a project, event and run
   */
  private readEventTask(task: ImpactScoreTask): ScoreKey {
    if (![task.projectId, task.eventId].every(id => typeof id === 'string' && OBJECT_ID_HEX.test(id))) {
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
   * Score events that received an occurrence in the active window.
   *
   * @returns {Promise<void>} Completion of the scan
   * @throws If a project or event read or a score write fails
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
   * Score one project's events with a recent occurrence in batches.
   *
   * @param projectId - Project to scan
   * @param runAt - Start of the scanning run in milliseconds
   * @param activeSince - Oldest occurrence time that still counts as active, in seconds
   * @returns {Promise<void>} Completion of the project's scan
   * @throws If an event read or a score write fails
   */
  private async scanProject(projectId: string, runAt: number, activeSince: number): Promise<void> {
    const batchSize = positiveIntEnv(process.env.IMPACT_SCORING_SCAN_BATCH_SIZE, DEFAULT_SCAN_BATCH_SIZE);
    const db = this.eventsDb.getConnection();
    const dailyEvents = db.collection<DailyEvent>(`dailyEvents:${projectId}`);
    const events = db.collection<GroupedEventDBScheme>(`events:${projectId}`);
    const filter: FilterQuery<DailyEvent> = {
      lastRepetitionTime: { $gte: activeSince },
    };

    while (true) {
      const batch = await this.readWrite(() => dailyEvents.find(filter, {
        projection: { groupHash: 1 },
        sort: { _id: 1 },
        limit: batchSize,
      }).toArray());

      if (batch.length === 0) {
        return;
      }

      /**
       * A group appears twice only when the window crosses midnight,
       * which repeated scoring within one run makes idempotent.
       * Load the whole documents once per batch: scoring reads their payload,
       * and one query per batch replaces a query per event.
       */
      const documents = await this.readWrite(() => events.find({
        groupHash: { $in: [...new Set(batch.map(({ groupHash }) => groupHash))] },
      }).toArray());

      if (documents.length > 0) {
        await this.storeBatch(projectId, runAt, documents);
      }

      if (batch.length < batchSize) {
        return;
      }

      filter._id = { $gt: batch[batch.length - 1]._id };
    }
  }

  /**
   * Record and apply the scores of one scanned batch with bulk writes.
   *
   * @param projectId - Project that owns the events
   * @param runAt - Start of the scanning run in milliseconds
   * @param documents - Event documents loaded for this batch
   * @returns {Promise<void>} Completion of the batch's writes
   * @throws If either bulk write fails
   */
  private async storeBatch(projectId: string, runAt: number, documents: GroupedEventDBScheme[]): Promise<void> {
    const db = this.eventsDb.getConnection();
    const events = db.collection<GroupedEventDBScheme>(`events:${projectId}`);
    const records = db.collection<ScoreRecord>(IMPACT_SCORING_RECORDS_COLLECTION);
    const outcomes = await Promise.all(documents.map(event => this.calculateScore(event)));

    outcomes.forEach((outcome, index) => {
      if (outcome.failure) {
        this.logger.warn(`Impact scoring failed for event ${documents[index]._id.toHexString()}: ${outcome.failure}`);
      }
    });

    await this.readWrite(() => records.bulkWrite(documents.map((event, index) => ({
      updateOne: {
        filter: {
          projectId,
          eventId: event._id,
          runAt,
        },
        update: {
          $setOnInsert: {
            createdAt: new Date(),
            outcome: outcomes[index],
          },
        },
        upsert: true,
      },
    })), { ordered: false }));

    const updates = documents
      .map((event, index) => ({ event, score: outcomes[index].score }))
      .filter(({ score }) => score !== undefined)
      .map(({ event, score }) => ({
        updateOne: {
          filter: {
            _id: event._id,
            $or: [
              { 'impactScore.runAt': { $exists: false } },
              { 'impactScore.runAt': { $lt: runAt } },
            ],
          },
          update: {
            $set: {
              impactScore: {
                score,
                runAt,
              },
            },
          },
        },
      }));

    if (updates.length > 0) {
      await this.readWrite(() => events.bulkWrite(updates, { ordered: false }));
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
    const score = outcome.score ?? (key.runAt === 0 ? 0 : undefined);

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
