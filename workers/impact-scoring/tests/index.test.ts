import '../../../env-test';
import { MongoClient, ObjectID } from 'mongodb';
import type { Collection } from 'mongodb';
import { MS_IN_SEC } from '../../../lib/utils/consts';
import { Worker } from '../../../lib/worker';
import ImpactScoringWorker from '../src';
import type { ImpactScoreTask } from '../types/impact-score-task';
import type { ScoreRecord } from '../src/score-record';
import migration from '../../../migrations/20261213212641-add-impact-scoring-indexes.js';

describe('ImpactScoringWorker', () => {
  const project = new ObjectID();
  const projectId = project.toHexString();
  const worker = new ImpactScoringWorker();
  let accounts: MongoClient;
  let events: MongoClient;
  let eventsCollection: Collection;
  let dailyEventsCollection: Collection;
  let records: Collection<ScoreRecord>;
  let publish: jest.SpyInstance;

  beforeAll(async () => {
    jest.spyOn(Worker.prototype, 'start').mockResolvedValue(undefined);
    jest.spyOn(Worker.prototype, 'finish').mockResolvedValue(undefined);
    accounts = await MongoClient.connect(process.env.MONGO_ACCOUNTS_DATABASE_URI, { useUnifiedTopology: true });
    events = await MongoClient.connect(process.env.MONGO_EVENTS_DATABASE_URI, { useUnifiedTopology: true });
    eventsCollection = events.db().collection(`events:${projectId}`);
    dailyEventsCollection = events.db().collection(`dailyEvents:${projectId}`);
    records = events.db().collection('eventsScoring');

    await migration.up(events.db());
    await accounts.db().collection('projects').insertOne({ _id: project });
    await worker.start();
  });

  beforeEach(async () => {
    await eventsCollection.deleteMany({});
    await dailyEventsCollection.deleteMany({});
    await records.deleteMany({ projectId });
    publish = jest.spyOn(worker, 'addTask').mockResolvedValue(true);
  });

  afterEach(() => {
    publish.mockRestore();
  });

  afterAll(async () => {
    await worker.finish();
    jest.restoreAllMocks();
    await accounts?.close();
    await events?.close();
  });

  test('should queue scoring of events with a recent occurrence on a scanning tick', async () => {
    const now = Math.floor(Date.now() / MS_IN_SEC);
    const active = new ObjectID();

    await eventsCollection.insertMany([
      { _id: active, groupHash: 'active' },
      { _id: new ObjectID(), groupHash: 'inactive', updatedAt: new Date() },
      { _id: new ObjectID(), groupHash: 'unseen' },
    ]);

    await dailyEventsCollection.insertMany([
      { groupHash: 'active', lastRepetitionTime: now - 3600 },
      { groupHash: 'inactive', lastRepetitionTime: now - 6 * 3600 },
    ]);

    await worker.handle({ type: 'scan-events' });

    expect(publish).toHaveBeenCalledTimes(1);

    const [queue, payload, options] = publish.mock.calls[0];
    const task = payload as ImpactScoreTask;

    expect(queue).toBe(worker.type);
    expect(task).toEqual({
      type: 'score-event',
      projectId,
      eventId: active.toHexString(),
      runAt: expect.any(Number),
    });
    expect(task.runAt).toBeGreaterThan(0);
    expect(options).toEqual({ priority: 1 });
    expect(await eventsCollection.countDocuments({ impactScore: { $exists: true } })).toBe(0);
    expect(await records.countDocuments({ projectId })).toBe(0);

    await worker.handle(task);

    expect(await eventsCollection.findOne({ _id: active })).toMatchObject({
      impactScore: {
        score: 0.1,
        runAt: task.runAt,
      },
    });

    const skipped = await eventsCollection.find({ _id: { $ne: active } }, { projection: { impactScore: 1 } }).toArray();

    expect(skipped).toHaveLength(2);
    expect(skipped.every(event => event.impactScore === undefined)).toBe(true);
    expect(await records.countDocuments({ projectId })).toBe(1);
  });

  test('should queue scoring of every event with a recent occurrence across scan batches', async () => {
    const groupCount = 55;
    const documents = Array.from({ length: groupCount }, (_, index) => ({
      _id: new ObjectID(),
      groupHash: `group-${index}`,
    }));

    await eventsCollection.insertMany(documents);
    await dailyEventsCollection.insertMany(documents.map(({ groupHash }) => ({
      groupHash,
      lastRepetitionTime: Math.floor(Date.now() / MS_IN_SEC),
    })));

    await worker.handle({ type: 'scan-events' });

    const tasks = publish.mock.calls.map(([, payload]) => payload as ImpactScoreTask);

    expect(publish).toHaveBeenCalledTimes(groupCount);
    expect(publish.mock.calls.every(([queue, , options]) => queue === worker.type && options?.priority === 1)).toBe(true);
    expect(tasks.map(({ eventId }) => eventId).sort()).toEqual(documents.map(({ _id }) => _id.toHexString()).sort());
    expect(tasks.every(task => task.type === 'score-event' && task.projectId === projectId)).toBe(true);
    expect(new Set(tasks.map(task => task.runAt)).size).toBe(1);
    expect(tasks[0].runAt).toBeGreaterThan(0);
    expect(await records.countDocuments({ projectId })).toBe(0);

    for (const task of tasks) {
      await worker.handle(task);
    }

    expect(await records.countDocuments({ projectId })).toBe(groupCount);
    expect(await eventsCollection.countDocuments({ 'impactScore.runAt': tasks[0].runAt })).toBe(groupCount);
  });

  test('should record and apply the baseline score once per run', async () => {
    const eventId = new ObjectID();
    const task: ImpactScoreTask = {
      type: 'score-event',
      projectId,
      eventId: eventId.toHexString(),
      runAt: 0,
    };

    await eventsCollection.insertOne({ _id: eventId });
    await worker.handle(task);
    await worker.handle(task);

    expect(await eventsCollection.findOne({ _id: eventId })).toMatchObject({ impactScore: { score: 0.1, runAt: 0 } });

    const results = await records.find({ projectId, eventId }).toArray();

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ runAt: 0, outcome: { score: 0.1 } });
  });

  test('should record a late score without replacing a newer impact score', async () => {
    const eventId = new ObjectID();
    const impactScore = { score: 0.6, runAt: 2 };

    await eventsCollection.insertOne({ _id: eventId, impactScore });
    await worker.handle({
      type: 'score-event',
      projectId,
      eventId: eventId.toHexString(),
      runAt: 1,
    });

    expect(await eventsCollection.findOne({ _id: eventId })).toMatchObject({ impactScore });
    expect(await records.findOne({ projectId, eventId, runAt: 1 })).toMatchObject({ outcome: { score: 0.1 } });
  });
});
