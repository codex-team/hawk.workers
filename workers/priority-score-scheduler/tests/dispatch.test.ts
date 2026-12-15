import { Collection, Db, MongoClient, ObjectID } from 'mongodb';
import { BASELINE_EVALUATOR_ID, SCORE_EVALUATIONS_COLLECTION, ScoreEvaluation } from '../../../lib/score-evaluation';
import { Worker } from '../../../lib/worker';
import { ValidationError } from '../../../lib/workerErrors';
import migration from '../../../migrations/20261213212641-add-score-evaluation-indexes.js';
import { ScoreEvaluationTask } from '../../priority-score-evaluator/types/score-evaluation-task';
import PriorityScoreSchedulerWorker from '../src';

type PublishArgs = Parameters<PriorityScoreSchedulerWorker['addTaskAndConfirm']>;

/** Exposes the consumer handler and records its calls to the confirm publisher. */
class TestScoreScheduler extends PriorityScoreSchedulerWorker {
  /** Confirm publisher used by the scheduler. */
  public readonly addTaskAndConfirm = jest.fn<Promise<void>, PublishArgs>().mockResolvedValue(undefined);

  /**
   * Handle one decoded queue delivery.
   *
   * @param task - Input to the consumer
   * @returns {Promise<void>} Completion of dispatch
   * @throws If delivery validation or dispatch fails
   */
  public handle(task: unknown): Promise<void> {
    return super.handle(task);
  }
}

const runAt = 1735689600;
const projectId = ObjectID.createFromTime(1);
const otherProjectId = ObjectID.createFromTime(2);
const quietGroup = ObjectID.createFromTime(10);
const secondGroup = ObjectID.createFromTime(20);
const thirdGroup = ObjectID.createFromTime(30);
let client: MongoClient;
let accounts: Db;
let events: Db;
let evaluations: Collection<ScoreEvaluation>;
let worker: TestScoreScheduler;

/**
 * Build the expected primary and optional shadow publications for a group.
 *
 * @param project - ID of the owning project
 * @param group - ID of the event group
 * @param primaryEvaluatorId - Evaluator responsible for its score
 * @param shadowEvaluatorIds - Evaluators selected for comparison
 * @returns {PublishArgs[]} Expected publications with their routing keys and priorities
 */
function publications(project: ObjectID, group: ObjectID, primaryEvaluatorId: string = BASELINE_EVALUATOR_ID, shadowEvaluatorIds: string[] = []): PublishArgs[] {
  const task: ScoreEvaluationTask = {
    projectId: project.toHexString(),
    groupId: group.toHexString(),
    runAt,
    evaluatorId: primaryEvaluatorId,
  };

  return [
    ['score-evaluation', task, { priority: 2 } ],
    ...shadowEvaluatorIds.map((evaluatorId): PublishArgs => ['score-evaluation', {
      ...task,
      evaluatorId,
    }, { priority: 1 } ]),
  ];
}

/**
 * Interrupt the first group page read for the fixture project.
 *
 * @param read - Failing page read, with any side effects before rejection
 */
function interruptGroupRead(read: () => Promise<never>): void {
  const groupCollection = `events:${projectId}`;
  const db = worker['eventsDb'].getConnection();
  const collection = db.collection.bind(db);
  const groups = collection(groupCollection);
  const page = groups.find();

  jest.spyOn(page, 'toArray').mockImplementationOnce(read);
  jest.spyOn(groups, 'find').mockReturnValueOnce(page);
  jest.spyOn(db, 'collection').mockImplementation((name, ...args) => name === groupCollection ? groups : collection(name, ...args));
}

beforeAll(async () => {
  client = await MongoClient.connect(process.env.MONGO_URL ?? '', {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });
  const prefix = `score-scheduler-${new ObjectID().toHexString()}`;

  accounts = client.db(`${prefix}-accounts`);
  events = client.db(`${prefix}-events`);
  evaluations = events.collection(SCORE_EVALUATIONS_COLLECTION);
});

afterAll(async () => {
  try {
    await Promise.all([accounts?.dropDatabase(), events?.dropDatabase()]);
  } finally {
    await client?.close();
  }
});

beforeEach(async () => {
  const uri = new URL(process.env.MONGO_URL ?? '');

  uri.pathname = `/${accounts.databaseName}`;
  const accountsUri = uri.toString();

  uri.pathname = `/${events.databaseName}`;
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MONGO_ACCOUNTS_DATABASE_URI: accountsUri,
    MONGO_EVENTS_DATABASE_URI: uri.toString(),
    SCORE_RUN_BATCH_SIZE: '2',
  });
  delete process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR;
  delete process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS;
  await accounts.collection('projects').insertOne({ _id: projectId });
  await migration.up(events);
  worker = new TestScoreScheduler();
  worker.muteLogger(true);
  await worker.start();
});

afterEach(async () => {
  try {
    await worker?.finish();
    await Promise.all([accounts?.dropDatabase(), events?.dropDatabase()]);
  } finally {
    jest.restoreAllMocks();
  }
});

it('should schedule all groups across batches', async () => {
  process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR = 'scheduled';
  const shadowEvaluatorIds = ['first-shadow', 'second-shadow'];

  process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS = shadowEvaluatorIds.join(',');
  await accounts.collection('projects').insertOne({ _id: otherProjectId });
  await events.collection(`events:${projectId}`).insertMany([
    { _id: thirdGroup },
    {
      _id: quietGroup,
      timestamp: runAt - 86400,
    },
    { _id: secondGroup },
  ]);
  await events.collection(`events:${otherProjectId}`).insertOne({ _id: secondGroup });
  worker.addTaskAndConfirm.mockImplementation(async (_queue, message) => {
    const task = message as ScoreEvaluationTask;
    const saved = await evaluations.findOne({
      projectId: task.projectId,
      groupId: new ObjectID(task.groupId),
      runAt: task.runAt,
    });

    expect(saved).toMatchObject({
      primaryEvaluatorId: 'scheduled',
      shadowEvaluatorIds,
      results: [],
    });
  });

  await worker.handle({ runAt });

  expect(worker.addTaskAndConfirm.mock.calls).toEqual([
    ...publications(projectId, quietGroup, 'scheduled', shadowEvaluatorIds),
    ...publications(projectId, secondGroup, 'scheduled', shadowEvaluatorIds),
    ...publications(projectId, thirdGroup, 'scheduled', shadowEvaluatorIds),
    ...publications(otherProjectId, secondGroup, 'scheduled', shadowEvaluatorIds),
  ]);
});

it.each<[string, string[]]>([
  ['override the scheduled evaluators', [ 'override-shadow' ] ],
  ['allow a primary-only run', [] ],
])('should %s', async (_title, shadows) => {
  process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR = 'scheduled';
  process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS = 'comparison';
  await events.collection(`events:${projectId}`).insertOne({ _id: quietGroup });

  await worker.handle({
    runAt,
    primaryEvaluatorId: 'override-primary',
    shadowEvaluatorIds: shadows,
  });

  expect(worker.addTaskAndConfirm.mock.calls).toEqual(publications(projectId, quietGroup, 'override-primary', shadows));
});

it.each<[string, Record<string, unknown>, string | undefined]>([
  ['missing runAt', {}, undefined],
  ['an empty explicit primary ID', {
    runAt,
    primaryEvaluatorId: '',
  }, undefined],
  ['a blank shadow evaluator ID in the configuration', { runAt }, 'foo,,bar'],
  ['the same primary and shadow ID', {
    runAt,
    primaryEvaluatorId: 'primary',
    shadowEvaluatorIds: [ 'primary' ],
  }, undefined],
])('should reject a scheduled run with %s', async (_title, task, configuredShadows) => {
  if (configuredShadows !== undefined) {
    process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS = configuredShadows;
  }
  await events.collection(`events:${projectId}`).insertOne({ _id: quietGroup });

  await expect(worker.handle(task)).rejects.toThrow(ValidationError);
  expect(await evaluations.countDocuments()).toBe(0);
  expect(worker.addTaskAndConfirm).not.toHaveBeenCalled();
});

it('should close both database connections when the RabbitMQ consumer fails to start', async () => {
  const failingWorker = new TestScoreScheduler();
  const failure = new Error('test broker startup failure');

  failingWorker.muteLogger(true);
  jest.spyOn(Worker.prototype, 'start').mockImplementationOnce(async () => {
    expect(failingWorker['accountsDb'].getConnection()?.databaseName).toBe(accounts.databaseName);
    expect(failingWorker['eventsDb'].getConnection()?.databaseName).toBe(events.databaseName);
    throw failure;
  });

  try {
    await expect(failingWorker.start()).rejects.toBe(failure);
    expect(failingWorker['accountsDb'].getConnection()).toBeNull();
    expect(failingWorker['eventsDb'].getConnection()).toBeNull();
  } finally {
    await failingWorker.finish();
  }
});

it('should stop dispatch for a deleted project', async () => {
  await accounts.collection('projects').insertOne({ _id: otherProjectId });
  await events.collection(`events:${projectId}`).insertMany([
    { _id: quietGroup },
    { _id: secondGroup },
    { _id: thirdGroup },
  ]);
  await events.collection(`events:${otherProjectId}`).insertOne({ _id: quietGroup });
  worker.addTaskAndConfirm.mockImplementationOnce(async () => {
    await accounts.collection('projects').deleteOne({ _id: projectId });
  });

  await worker.handle({ runAt });

  expect(worker.addTaskAndConfirm.mock.calls).toEqual([
    ...publications(projectId, quietGroup),
    ...publications(projectId, secondGroup),
    ...publications(otherProjectId, quietGroup),
  ]);
});

it('should report a group read failure for an existing project', async () => {
  const failure = new Error('test group page read failure');

  await events.collection(`events:${projectId}`).insertOne({ _id: quietGroup });
  interruptGroupRead(() => Promise.reject(failure));

  await expect(worker.handle({ runAt })).rejects.toBe(failure);
  expect(await evaluations.countDocuments()).toBe(0);
  expect(worker.addTaskAndConfirm).not.toHaveBeenCalled();
});

it('should continue if deletion interrupts a group read', async () => {
  const projects = accounts.collection('projects');

  await projects.insertOne({ _id: otherProjectId });
  await events.collection(`events:${projectId}`).insertOne({ _id: quietGroup });
  await events.collection(`events:${otherProjectId}`).insertOne({ _id: secondGroup });
  interruptGroupRead(async () => {
    await projects.deleteOne({ _id: projectId });
    throw new Error('Group read interrupted by project deletion');
  });

  await worker.handle({ runAt });

  expect(worker.addTaskAndConfirm.mock.calls).toEqual(publications(otherProjectId, secondGroup));
  expect(await evaluations.find({ runAt }).toArray()).toEqual([ expect.objectContaining({
    projectId: otherProjectId.toHexString(),
    groupId: secondGroup,
  }) ]);
});

it('should reuse saved evaluators after a failed dispatch', async () => {
  await events.collection(`events:${projectId}`).insertMany([
    { _id: quietGroup },
    { _id: secondGroup },
    { _id: thirdGroup },
  ]);
  const failure = new Error('test broker confirm failure');
  const shadowEvaluatorIds = [ 'shadow' ];
  const task = { runAt };
  const firstBatch = [
    ...publications(projectId, quietGroup, 'primary', shadowEvaluatorIds),
    ...publications(projectId, secondGroup, 'primary', shadowEvaluatorIds),
  ];

  process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR = 'primary';
  process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS = 'shadow';

  worker.addTaskAndConfirm.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);

  await expect(worker.handle(task)).rejects.toBe(failure);
  expect(worker.addTaskAndConfirm.mock.calls).toEqual(firstBatch);
  worker.addTaskAndConfirm.mockClear();
  process.env.SCORE_SCHEDULED_PRIMARY_EVALUATOR = 'replacement';
  delete process.env.SCORE_SCHEDULED_SHADOW_EVALUATORS;

  await worker.handle(task);

  expect(worker.addTaskAndConfirm.mock.calls).toEqual([
    ...firstBatch,
    ...publications(projectId, thirdGroup, 'replacement'),
  ]);
  expect(await evaluations.countDocuments({ runAt })).toBe(3);
});
