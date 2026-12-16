import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ claim: vi.fn(), acknowledge: vi.fn(), publish: vi.fn() }));
vi.mock('database', () => ({ prisma: { $queryRaw: mocks.claim, $executeRaw: mocks.acknowledge } }));
vi.mock('queue', () => ({ addCheckJobsBulk: mocks.publish }));
vi.mock('../apps/scheduler/src/config/env', () => ({ env: { OUTBOX_BATCH_SIZE: 100 } }));
import { drainStaleOutbox } from '../apps/scheduler/src/outboxDrainer';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.acknowledge.mockResolvedValue(1);
});

it('keeps a failed publication available for recovery', async () => {
  mocks.claim.mockResolvedValue([{ id: 'check', monitorId: 'monitor', url: 'https://example.com', ageMs: 1000 }]);
  mocks.publish.mockRejectedValueOnce(new Error('Redis unavailable'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await drainStaleOutbox()).toBe(0);
    expect(mocks.acknowledge).not.toHaveBeenCalled();
    mocks.publish.mockResolvedValueOnce(undefined);
    expect(await drainStaleOutbox()).toBe(1);
    expect(mocks.acknowledge).toHaveBeenCalledOnce();
  } finally { log.mockRestore(); }
});

it('prevents overlapping drains within one process', async () => {
  let finish!: (rows: never[]) => void;
  mocks.claim.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const first = drainStaleOutbox();
  expect(await drainStaleOutbox()).toBe(0);
  expect(mocks.claim).toHaveBeenCalledOnce();
  finish([]);
  await first;
});
