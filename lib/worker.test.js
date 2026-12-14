const path = require('path');
const amqp = require('amqplib');
const { EventEmitter } = require('events');
const { setImmediate: nextTurn } = require('timers/promises');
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

  describe('addTaskAndConfirm', () => {
    const createConfirmChannel = (writable = true) => {
      const publisherChannel = new EventEmitter();
      const sendToQueue = jest.fn().mockReturnValue(writable);
      const confirmed = new Set();

      const confirm = (index, error = null) => {
        confirmed.add(index);
        sendToQueue.mock.calls[index][3](error, undefined);
      };

      // amqplib fails outstanding callbacks when it closes a confirm channel.
      publisherChannel.on('close', () => {
        sendToQueue.mock.calls.forEach(([, , , callback], index) => {
          if (callback && !confirmed.has(index)) {
            confirm(index, new Error('channel closed'));
          }
        });
      });

      const returnMessage = (index) => {
        const [routingKey, , { mandatory, messageId } ] = sendToQueue.mock.calls[index];

        if (mandatory) {
          publisherChannel.emit('return', {
            fields: { routingKey },
            properties: { messageId },
          });
        }
      };

      return Object.assign(publisherChannel, {
        sendToQueue,
        confirm,
        returnMessage,
        close: async () => {
          publisherChannel.emit('close');
        },
      });
    };

    const observeSettlement = (task) => {
      const settled = jest.fn();

      task.then(settled, settled);

      return settled;
    };

    let publisherWorker;
    let connection;
    let consumer;
    const connect = amqp.connect;
    const route = 'target-worker';
    const payload = { task: 'example' };

    beforeEach(async () => {
      consumer = Object.assign(new EventEmitter(), {
        assertQueue: jest.fn().mockResolvedValue({}),
        prefetch: jest.fn().mockResolvedValue({}),
        consume: jest.fn().mockResolvedValue({ consumerTag: 'test-consumer' }),
      });
      connection = Object.assign(new EventEmitter(), {
        createChannel: jest.fn().mockResolvedValue(consumer),
        createConfirmChannel: jest.fn(),
      });
      connect.mockClear().mockResolvedValueOnce(connection);
      publisherWorker = new TestWorker();
      await publisherWorker.start();
    });

    test('should wait for broker confirmation even after the send buffer drains', async () => {
      const publisherChannel = createConfirmChannel(false);

      connection.createConfirmChannel.mockResolvedValue(publisherChannel);

      const published = publisherWorker.addTaskAndConfirm(route, payload, { priority: 5 });
      const settled = observeSettlement(published);

      await nextTurn();

      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(1);
      const [queue, content, options] = publisherChannel.sendToQueue.mock.calls[0];

      expect(queue).toBe(route);
      expect(JSON.parse(content.toString())).toEqual(payload);
      expect(options).toMatchObject({
        mandatory: true,
        persistent: true,
        priority: 5,
      });
      expect(settled).not.toHaveBeenCalled();

      publisherChannel.emit('drain');
      await nextTurn();
      expect(settled).not.toHaveBeenCalled();

      publisherChannel.confirm(0);
      await expect(published).resolves.toBeUndefined();
    });

    test('should report a missing queue without failing a concurrent send to another queue', async () => {
      const publisherChannel = createConfirmChannel();
      const missingQueue = 'missing-queue';

      connection.createConfirmChannel.mockResolvedValue(publisherChannel);

      const routed = publisherWorker.addTaskAndConfirm(route, payload);
      const returned = publisherWorker.addTaskAndConfirm(missingQueue, payload);
      const routedSettled = observeSettlement(routed);
      const returnedSettled = observeSettlement(returned);

      await nextTurn();

      expect(connect).toHaveBeenCalledTimes(1);
      expect(connection.createConfirmChannel).toHaveBeenCalledTimes(1);
      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(2);
      expect(routedSettled).not.toHaveBeenCalled();
      expect(returnedSettled).not.toHaveBeenCalled();

      // The returned publication can still get a positive broker confirm.
      publisherChannel.returnMessage(1);
      publisherChannel.confirm(0);
      await expect(routed).resolves.toBeUndefined();

      publisherChannel.confirm(1);
      await expect(returned).rejects.toThrow(missingQueue);
    });

    test('should report a channel setup error and let the next send succeed', async () => {
      const publisherChannel = createConfirmChannel();

      connection.createConfirmChannel.mockRejectedValueOnce(new Error('open failed')).mockResolvedValueOnce(publisherChannel);
      await expect(publisherWorker.addTaskAndConfirm(route, payload)).rejects.toThrow('open failed');

      const retry = publisherWorker.addTaskAndConfirm(route, payload);

      await nextTurn();
      publisherChannel.confirm(0);
      await expect(retry).resolves.toBeUndefined();
      expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
    });

    test('should report an explicit broker refusal without resending the task', async () => {
      const publisherChannel = createConfirmChannel();

      connection.createConfirmChannel.mockResolvedValue(publisherChannel);

      const published = publisherWorker.addTaskAndConfirm(route, payload);

      observeSettlement(published);
      await nextTurn();
      publisherChannel.confirm(0, new Error('message nacked'));

      await expect(published).rejects.toThrow();
      await nextTurn();
      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(1);
      expect(connection.createConfirmChannel).toHaveBeenCalledTimes(1);
    });

    test('should fail unconfirmed sends when their channel closes and open a new channel for the next send', async () => {
      const publisherChannel = createConfirmChannel();
      const replacement = createConfirmChannel();

      connection.createConfirmChannel.mockResolvedValueOnce(publisherChannel).mockResolvedValueOnce(replacement);

      const pending = [publisherWorker.addTaskAndConfirm(route, payload), publisherWorker.addTaskAndConfirm(route, payload)];

      pending.forEach(observeSettlement);
      await nextTurn();
      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(2);
      publisherChannel.emit('close');
      await Promise.all(pending.map(task => expect(task).rejects.toThrow()));

      const retry = publisherWorker.addTaskAndConfirm(route, payload);
      const settled = observeSettlement(retry);

      await nextTurn();
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
      expect(replacement.sendToQueue).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();

      replacement.confirm(0);
      await expect(retry).resolves.toBeUndefined();
    });

    test('should report a send failure when the connection closes before confirmation', async () => {
      const publisherChannel = createConfirmChannel();

      connection.createConfirmChannel.mockResolvedValue(publisherChannel);

      const published = publisherWorker.addTaskAndConfirm(route, payload);

      observeSettlement(published);
      await nextTurn();
      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(1);

      // A broker-forced connection close closes its channels before emitting connection close.
      consumer.emit('close');
      publisherChannel.emit('close');
      connection.emit('close', new Error('Connection forced'));

      await expect(published).rejects.toThrow();
    });

    test('should open a new publishing channel after a send throws', async () => {
      const publisherChannel = createConfirmChannel();
      const replacement = createConfirmChannel();

      // amqplib 0.8.0 queues the callback before the write that can throw.
      publisherChannel.sendToQueue.mockImplementationOnce(() => {
        throw new Error('send failed');
      });
      connection.createConfirmChannel.mockResolvedValueOnce(publisherChannel).mockResolvedValueOnce(replacement);

      const first = publisherWorker.addTaskAndConfirm(route, payload);
      const waiting = publisherWorker.addTaskAndConfirm(route, { task: 'another task' });

      await Promise.all([
        expect(first).rejects.toThrow('send failed'),
        expect(waiting).rejects.toThrow('send failed'),
      ]);

      const next = publisherWorker.addTaskAndConfirm(route, payload);
      const settled = observeSettlement(next);

      await nextTurn();
      expect(publisherChannel.sendToQueue).toHaveBeenCalledTimes(1);
      expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
      expect(replacement.sendToQueue).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();

      replacement.confirm(0);
      await expect(next).resolves.toBeUndefined();
    });
  });
});
