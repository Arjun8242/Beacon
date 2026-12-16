import { beforeEach, expect, it, vi } from 'vitest';
import { CheckStatus } from 'shared';
const mocks = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn() }));
vi.mock('database', () => ({ prisma: {
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({
    check: { create: mocks.create }, monitor: { update: mocks.update },
  }),
} }));
import { persistResult } from '../../apps/worker/src/processor/resultPersist';

beforeEach(() => vi.resetAllMocks());
const result = { executionId: 'execution', monitorId: 'monitor', checkStatus: CheckStatus.UP, statusCode: 200, responseTime: 10, error: null, failureReason: null };

it('uses the saved observation timestamp for the monitor', async () => {
  const checkedAt = new Date('2026-12-16T00:00:00Z');
  mocks.create.mockResolvedValue({ checkedAt });
  await persistResult(result);
  expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ executionId: 'execution' }) });
  expect(mocks.update).toHaveBeenCalledWith({
    where: { id: 'monitor' },
    data: { status: CheckStatus.UP, lastCheckedAt: checkedAt, latestResponseTime: 10 },
  });
});

it('does not advance the timestamp when saving the check fails', async () => {
  mocks.create.mockRejectedValue(new Error('Database unavailable'));
  await expect(persistResult(result)).rejects.toThrow('Database unavailable');
  expect(mocks.update).not.toHaveBeenCalled();
});
