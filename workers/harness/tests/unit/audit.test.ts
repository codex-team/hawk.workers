import { MemoryAuditSink } from './fixture';

it('keeps an independent copy of audit event details', async () => {
  const audit = new MemoryAuditSink();
  const details = { tool: 'read_file' };

  await audit.append({
    type: 'authorization',
    runId: 'run',
    at: 'now',
    allowed: true,
    reason: 'allowed',
    details,
  });
  details.tool = 'shell';
  expect(audit.events[0].details).toEqual({ tool: 'read_file' });
});
