import { beforeEach, expect, it, vi } from 'vitest';
import { CheckStatus } from 'shared';
const mocks = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), find: vi.fn(), query: vi.fn().mockResolvedValue([]), finish: vi.fn() }));
vi.mock('database', () => ({ prisma: {
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run({
    $queryRaw: mocks.query, check: { create: mocks.create, findUnique: mocks.find, update: vi.fn() },
    monitor: { update: mocks.update, findUniqueOrThrow: vi.fn().mockResolvedValue({ lastAppliedScheduledAt: null, active: true }) }, pendingCheck: { updateMany: mocks.finish },
  }),
} }));
vi.mock('../../apps/worker/src/processor/incidentDetect', () => ({ detectIncident: vi.fn().mockResolvedValue(null) }));
import { detectIncident } from '../../apps/worker/src/processor/incidentDetect';
import { persistResult } from '../../apps/worker/src/processor/resultPersist';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(detectIncident).mockResolvedValue(null);
  mocks.query.mockResolvedValueOnce([{ lastAppliedScheduledAt: null, active: true }]).mockResolvedValue([]);
  mocks.find.mockResolvedValue(null);
  mocks.update.mockResolvedValue({ consecutiveFailures: 0 });
});
const result = { executionId: 'legacy:execution', monitorId: 'monitor', checkStatus: CheckStatus.UP, statusCode: 200, responseTime: 10, error: null, failureReason: null };

it('uses the saved observation timestamp for the monitor', async () => {
  const checkedAt = new Date('2026-12-16T00:00:00Z');
  mocks.create.mockResolvedValue({ ...result, id: "check", status: CheckStatus.UP, checkedAt });
  await persistResult(result);
  expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ executionId: 'legacy:execution' }) });
  expect(mocks.update).toHaveBeenCalledWith({
    where: { id: 'monitor' },
    data: { status: CheckStatus.UP, lastCheckedAt: checkedAt, latestResponseTime: 10, consecutiveFailures: 0 },
  });
});

it('does not advance the timestamp when saving the check fails', async () => {
  mocks.create.mockRejectedValue(new Error('Database unavailable'));
  await expect(persistResult(result)).rejects.toThrow('Database unavailable');
  expect(mocks.update).not.toHaveBeenCalled();
});
