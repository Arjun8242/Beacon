import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ claim: vi.fn(), reconcile: vi.fn(), drain: vi.fn() }));
vi.mock('database', () => ({ prisma: { $queryRaw: mocks.claim } }));
vi.mock('../apps/scheduler/src/config/env', () => ({ env: { SCHEDULER_INTERVAL_MS: 1250 } }));
vi.mock('../apps/scheduler/src/reconciliation', () => ({ reconcileChecks: mocks.reconcile }));
vi.mock('../apps/scheduler/src/outboxDrainer', () => ({ drainStaleOutbox: mocks.drain }));

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.claim.mockResolvedValue([]);
  mocks.drain.mockResolvedValue(0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await import('../apps/scheduler/src/scheduler');
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('ticks at the configured interval and drains one batch per tick', async () => {
  await vi.advanceTimersByTimeAsync(1249);
  expect(mocks.reconcile).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1250);
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
  expect(mocks.drain).toHaveBeenCalledTimes(2);
});

it('waits for a running tick and resumes on a later interval', async () => {
  let finish!: () => void;
  mocks.reconcile.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(3750);
  expect(mocks.reconcile).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(1250);
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
  expect(mocks.drain).toHaveBeenCalledTimes(2);
});

it('resumes after a failed tick', async () => {
  mocks.reconcile.mockRejectedValueOnce(new Error('Database unavailable'));
  await vi.advanceTimersByTimeAsync(2500);
  expect(mocks.reconcile).toHaveBeenCalledTimes(2);
  expect(mocks.drain).toHaveBeenCalledTimes(1);
  expect(mocks.claim).toHaveBeenCalledTimes(1);
});
