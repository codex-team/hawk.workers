import { InMemoryRunStore } from '../../src/infrastructure/persistence/in-memory/run-store';

const request = {
  key: 'first',
  workflow: 'test',
  revision: 'v1',
  input: {
    id: 'issue',
    data: {
      project: 'demo',
      text: 'initial',
    },
  },
};

it('T1 returns the same IDs for reordered fields and rejects conflicting requests', async () => {
  const store = new InMemoryRunStore();
  const ticket = await store.createOnce(request);

  expect(await store.createOnce({
    ...request,
    input: {
      id: 'issue',
      data: {
        text: 'initial',
        project: 'demo',
      },
    },
  })).toEqual(ticket);
  for (const change of [ { revision: 'v2' }, { workflow: 'other' }, {
    input: {
      ...request.input,
      id: 'other',
    },
  } ]) {
    await expect(store.createOnce({
      ...request,
      ...change,
    })).rejects.toThrow('conflict');
  }
});

it('T1 isolates inputs, snapshots, stores and stale saves', async () => {
  const store = new InMemoryRunStore();
  const copy = globalThis.structuredClone(request);
  const { runId } = await store.createOnce(copy);
  const stale = await store.read(runId);

  copy.input.data.text = 'changed';
  stale.input.data.text = 'changed';
  expect((await store.read(runId)).input.data.text).toBe('initial');
  expect(await store.save(await store.read(runId))).toBe(true);
  expect(await store.save(stale)).toBe(false);
  await expect(new InMemoryRunStore().read(runId)).rejects.toThrow('Unknown run');
});

it('T6 rejects empty or missing references before allocating a run', async () => {
  const store = new InMemoryRunStore();
  const ticket = await store.createOnce(request);

  for (const refs of [undefined, [], [ 'missing' ] ]) {
    await expect(store.createOnce({
      ...request,
      key: 'second',
      taskId: ticket.taskId,
      refs,
    })).rejects.toThrow();
  }
  expect((await store.createOnce({
    ...request,
    key: 'second',
  })).runId).toBe('R2');
});
