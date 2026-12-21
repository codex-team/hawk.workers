const path = require('path');
const amqp = require('amqplib');
const { sleep } = require('./utils');
const { Worker } = require('./worker');
const { EventWorker } = require('./event-worker');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

/**
 * Test worker type
 */
const WORKER_TYPE = 'test';

/**
 * Temp variable for storing either worker consumed at least one message or not
 */
let consumed = false;

/**
 * Worker class for testing
 */
class TestWorker extends Worker {
  /**
   * Create new test worker
   */
  constructor() {
    super();
    this.type = WORKER_TYPE;
  }

  /**
   * Message handle function
   *
   * @param {object} msg Message object from consume method
   * @param {Buffer} msg.content Message content
   */
  async handle(msg) {
    if (msg) {
      // Show jest that we consumed a message
      consumed = true;

      await sleep(500);
    }
  }
}

describe('Worker', () => {
  let conn;
  let channel;

  let worker = new Worker();
  const eventWorker = new EventWorker();

  /**
   * Add messages to queue before tests
   */
  beforeAll(async () => {
    conn = await amqp.connect(process.env.REGISTRY_URL);
    channel = await conn.createChannel();

    await channel.assertQueue(WORKER_TYPE);

    for (let i = 0; i < 50; i++) {
      channel.sendToQueue(WORKER_TYPE, Buffer.from('{"test": "testMessage"}'));
    }

    await channel.close();
    await conn.close();
  });

  test('creates instance', async () => {
    await expect(() => {
      worker = new TestWorker();
      // worker.initMetrics();
    }).not.toThrowError();
  });

  test('starts work', async () => {
    await expect(worker.start()).resolves.not.toThrowError();
    expect(worker.registryConnected).toBe(true);
  });

  test('handle messages', async () => {
    await worker.handle(123);

    expect(consumed).toBe(true);
  });

  test('addTask passes publish options to sendToQueue', async () => {
    const sendToQueueSpy = jest.spyOn(worker.channelWithRegistry, 'sendToQueue');

    await worker.addTask('test-queue', { test: 'payload' }, { priority: 2 });

    expect(sendToQueueSpy).toHaveBeenCalledWith('test-queue', expect.any(Buffer), { priority: 2 });
    sendToQueueSpy.mockRestore();
  });

  test('EventWorker should not handle bad event data', async () => {
    const handleEvent = async () => {
      await eventWorker.handle({});
    };

    await expect(handleEvent).rejects.toThrowError();
  });

  test('finish work', async () => {
    await worker.finish();
    expect(worker.registryConnected).toBe(false);
  });
});
