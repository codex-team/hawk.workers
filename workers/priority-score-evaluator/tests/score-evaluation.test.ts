import { Collection, Db, MongoClient, ObjectID } from 'mongodb';
import { BASELINE_EVALUATOR_ID, EvaluationError, Evaluator, SCORE_EVALUATIONS_COLLECTION, ScoreEvaluation } from '../../../lib/score-evaluation';
import { Worker } from '../../../lib/worker';
import { ValidationError } from '../../../lib/workerErrors';
import migration from '../../../migrations/20261213212641-add-score-evaluation-indexes.js';
import PriorityScoreEvaluatorWorker from '../src';
import { ScoreEvaluationTask } from '../types/score-evaluation-task';

/** Exposes the consumer handler so tests can await delivery without RabbitMQ. */
class TestScoreEvaluatorWorker extends PriorityScoreEvaluatorWorker {
  /**
   * Handle one decoded queue delivery.
   *
   * @param task - Input to the consumer
   * @returns {Promise<void>} Completion of processing
   * @throws If the request is invalid or processing fails
   */
  public handle(task: unknown): Promise<void> {
    return super.handle(task);
  }
}

const groupId = new ObjectID();
const task: ScoreEvaluationTask = {
  groupId: groupId.toHexString(),
  projectId: new ObjectID().toHexString(),
  runAt: 0,
  evaluatorId: BASELINE_EVALUATOR_ID,
};
const scheduledPrimary: ScoreEvaluationTask = {
  ...task,
  runAt: 100,
  evaluatorId: 'primary',
};
const scheduledShadow: ScoreEvaluationTask = {
  ...scheduledPrimary,
  evaluatorId: 'shadow',
};
const previousPriority = {
  score: 0.4,
  runAt: 0,
};
const scheduledEvaluators = {
  primary: () => 0.7,
  shadow: () => 0.9,
};
let client: MongoClient;
let db: Db;
let uri: URL;
let groups: Collection;
let evaluations: Collection<ScoreEvaluation>;
let worker: TestScoreEvaluatorWorker | undefined;

/**
 * Start a worker against the test database.
 *
 * @param registry - Evaluators to register instead of the default baseline
 * @returns {Promise<void>} Completion of worker startup
 * @throws If the worker cannot start
 */
async function startWorker(registry?: Record<string, Evaluator>): Promise<void> {
  worker = new TestScoreEvaluatorWorker(registry);
  worker.muteLogger(true);
  await worker.start();
}

/**
 * Save evaluator assignments before delivering a task.
 *
 * @param primary - Request for the primary evaluator
 * @param shadowEvaluatorIds - Comparison evaluators for the run
 * @returns {Promise<void>} Completion of storage
 * @throws If the document cannot be saved
 */
async function prepare(primary: ScoreEvaluationTask = scheduledPrimary, shadowEvaluatorIds: string[] = []): Promise<void> {
  await evaluations.insertOne({
    _id: new ObjectID(),
    projectId: primary.projectId,
    groupId,
    runAt: primary.runAt,
    createdAt: new Date(),
    primaryEvaluatorId: primary.evaluatorId,
    shadowEvaluatorIds,
    results: [],
  });
}

beforeAll(async () => {
  uri = new URL(process.env.MONGO_URL ?? '');
  uri.pathname = `/score-evaluation-${new ObjectID().toHexString()}`;
  client = await MongoClient.connect(uri.toString(), {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });
  db = client.db();
  await migration.up(db);
  groups = db.collection(`events:${task.projectId}`);
  evaluations = db.collection(SCORE_EVALUATIONS_COLLECTION);
});

afterAll(async () => {
  await db?.dropDatabase();
  await client?.close();
});

beforeEach(async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MONGO_EVENTS_DATABASE_URI: uri.toString(),
  });
  await groups.insertOne({ _id: groupId });
});

afterEach(async () => {
  try {
    await worker?.finish();
    await groups?.deleteMany({});
    await evaluations?.deleteMany({});
  } finally {
    worker = undefined;
    jest.restoreAllMocks();
  }
});

it('should set the initial score', async () => {
  await startWorker();
  await prepare(task);
  await worker.handle(task);

  expect(await evaluations.findOne({ groupId })).toMatchObject({
    projectId: task.projectId,
    runAt: 0,
    primaryEvaluatorId: BASELINE_EVALUATOR_ID,
    shadowEvaluatorIds: [],
    results: [ {
      evaluatorId: BASELINE_EVALUATOR_ID,
      score: 0,
    } ],
  });
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual({
    score: 0,
    runAt: 0,
  });
});

it.each<[string, number]>([
  ['save and apply a primary score', 0.4],
  ['advance the run for an unchanged score', 0.7],
])('should %s', async (_title, previousScore) => {
  const priority = {
    ...previousPriority,
    score: previousScore,
  };

  await startWorker(scheduledEvaluators);
  await prepare(scheduledPrimary, [ 'shadow' ]);
  await groups.updateOne({ _id: groupId }, { $set: { priority } });

  await worker.handle(scheduledPrimary);

  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'primary',
    score: 0.7,
  } ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual({
    score: 0.7,
    runAt: scheduledPrimary.runAt,
  });
});

it('should save a shadow score without changing priority', async () => {
  await startWorker(scheduledEvaluators);
  await prepare(scheduledPrimary, [ 'shadow' ]);
  await groups.updateOne({ _id: groupId }, { $set: { priority: previousPriority } });

  await worker.handle(scheduledShadow);

  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'shadow',
    score: 0.9,
  } ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual(previousPriority);
});

it.each<[string, Partial<ScoreEvaluationTask>]>([
  ['an invalid group ID', { groupId: 'invalid' } ],
  ['missing runAt', { runAt: undefined } ],
  ['a missing evaluator ID', { evaluatorId: undefined } ],
])('should reject a score request with %s', async (_title, overrides) => {
  await startWorker(scheduledEvaluators);
  await prepare();
  await groups.updateOne({ _id: groupId }, { $set: { priority: previousPriority } });

  await expect(worker.handle({
    ...scheduledPrimary,
    ...overrides,
  })).rejects.toThrow(ValidationError);
  expect(await evaluations.find().toArray()).toEqual([ expect.objectContaining({
    groupId,
    results: [],
  }) ]);
  expect(await groups.findOne({ _id: groupId })).toEqual({
    _id: groupId,
    priority: previousPriority,
  });
});

it('should close the events connection when the RabbitMQ consumer fails to start', async () => {
  const evaluator = new TestScoreEvaluatorWorker();
  const failure = new Error('test broker startup failure');

  worker = evaluator;
  evaluator.muteLogger(true);
  jest.spyOn(Worker.prototype, 'start').mockImplementationOnce(async () => {
    expect(evaluator['eventsDb'].getConnection()?.databaseName).toBe(db.databaseName);
    throw failure;
  });

  await expect(evaluator.start()).rejects.toBe(failure);
  expect(evaluator['eventsDb'].getConnection()).toBeNull();
});

it('should skip a missing evaluation', async () => {
  const baseline = jest.fn(() => 0);

  await startWorker({ [BASELINE_EVALUATOR_ID]: baseline });
  await worker.handle(task);

  expect(baseline).not.toHaveBeenCalled();
  expect(await evaluations.countDocuments()).toBe(0);
  expect(await groups.findOne({ _id: groupId })).toEqual({ _id: groupId });
});

it('should skip a deleted group', async () => {
  await groups.deleteOne({ _id: groupId });
  const baseline = jest.fn().mockReturnValue(0);

  await startWorker({ [BASELINE_EVALUATOR_ID]: baseline });
  await prepare(task);
  await worker.handle(task);

  expect(baseline).not.toHaveBeenCalled();
  expect((await evaluations.findOne({ groupId }))?.results).toEqual([]);
  expect(await groups.countDocuments()).toBe(0);
});

it.each<[string, Evaluator]>([
  ['INVALID_SCORE', () => 1.1],
  ['EVALUATOR_ERROR', () => {
    throw new Error('test evaluator failed');
  }],
])('should use zero after creation %s', async (failure, evaluate) => {
  const creation = {
    ...task,
    evaluatorId: 'custom',
  };

  await startWorker({ custom: evaluate });
  await prepare(creation);
  await worker.handle(creation);

  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'custom',
    failure,
  } ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual({
    score: 0,
    runAt: 0,
  });
});

it('should keep newer priority after a late score', async () => {
  const primary = jest.fn().mockReturnValue(0.7);
  const priority = {
    score: 0.9,
    runAt: scheduledPrimary.runAt + 1,
  };

  await groups.updateOne({ _id: groupId }, { $set: { priority } });
  await startWorker({ primary });
  await prepare();
  await worker.handle(scheduledPrimary);

  expect(primary).toHaveBeenCalledTimes(1);
  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'primary',
    score: 0.7,
  } ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual(priority);
});

it('should keep priority when scheduled scoring fails', async () => {
  const primary = jest.fn(() => {
    throw new EvaluationError('UNAVAILABLE');
  });

  await groups.updateOne({ _id: groupId }, { $set: { priority: previousPriority } });
  await startWorker({ primary });
  await prepare();
  await worker.handle(scheduledPrimary);

  expect(primary).toHaveBeenCalledTimes(1);
  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'primary',
    failure: 'UNAVAILABLE',
  } ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual(previousPriority);
});

it('should keep newer priority on creation replay', async () => {
  const custom = jest.fn().mockReturnValue(0.7);
  const creation = {
    ...task,
    evaluatorId: 'custom',
  };

  await startWorker({ custom });
  await prepare(creation);
  await worker.handle(creation);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual({
    score: 0.7,
    runAt: 0,
  });
  const priority = {
    score: 0.9,
    runAt: 100,
  };

  await groups.updateOne({ _id: groupId }, { $set: { priority } });
  await worker.handle(creation);

  expect(custom).toHaveBeenCalledTimes(1);
  expect(await evaluations.find({ groupId }).toArray()).toEqual([ expect.objectContaining({
    primaryEvaluatorId: 'custom',
    results: [ {
      evaluatorId: 'custom',
      score: 0.7,
    } ],
  }) ]);
  expect((await groups.findOne({ _id: groupId }))?.priority).toEqual(priority);
});

it('should not recreate a group deleted during scoring', async () => {
  const primary = jest.fn(async () => {
    await groups.deleteOne({ _id: groupId });

    return 0.7;
  });

  await startWorker({ primary });
  await prepare();
  await worker.handle(scheduledPrimary);

  expect(primary).toHaveBeenCalledTimes(1);
  expect(await groups.findOne({ _id: groupId })).toBeNull();
  expect((await evaluations.findOne({ groupId }))?.results).toEqual([ {
    evaluatorId: 'primary',
    score: 0.7,
  } ]);
});
