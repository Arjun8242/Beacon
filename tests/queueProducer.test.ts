import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';

const { add, addBulk } = vi.hoisted(() => ({ add: vi.fn(), addBulk: vi.fn() }));
vi.mock('../../packages/queue/src/redis', () => ({ redisConnection: {} }));
vi.mock('bullmq', () => ({ Queue: class {
  add = add;
  addBulk = addBulk;
} }));
import { addCheckJob, addCheckJobsBulk } from '../../packages/queue/src/producer';

it('uses the execution id as the BullMQ job id', async () => {
  const checkId = randomUUID();
  const payload = { checkId, monitorId: 'monitor-1', url: 'https://example.com' };
  await addCheckJob(payload);
  expect(add).toHaveBeenCalledWith('check', payload, { jobId: checkId });
  await addCheckJobsBulk([payload]);
  expect(addBulk).toHaveBeenCalledWith([{ name: 'check', data: payload, opts: { jobId: checkId } }]);
});
